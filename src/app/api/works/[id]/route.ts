import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db/client";
import { ApiError, badRequest, conflict, notFound, withApi } from "@/server/api";
import { requireInternal, requireWriter } from "@/server/guards";
import { getWorkWithAccess } from "@/server/works";
import { canChangeWorkScope } from "@/server/workScope";
import { canManageClientAccess, canManageMyDay } from "@/lib/domain/permissions";
import { getStorageProvider } from "@/lib/storage";
import { enqueue } from "@/lib/storage/queue";
import { computeArchivePath, computeRenamePath, formatFolderName } from "@/lib/storage/paths";
import { storageRootName } from "@/lib/storage/root";
import { toPublicArchive, toPublicAttachment, toPublicWork } from "@/lib/http/publicWork";
import { emit } from "@/server/events";
import { enqueueProjectFolderMove, resolveFolderForWork } from "@/server/projectFolders";
import { labelScopeOf } from "@/lib/domain/labels/availability";
import { objectiveDescriptionSchema } from "@/lib/domain/objectives/validation";
import { rootTaskWithSubtasksInclude, toTaskDto } from "@/server/taskDto";

/** Página completa del trabajo: doc + tareas + adjuntos (Principio III). */
export const GET = withApi<{ params: Promise<{ id: string }> }>(async (_req, { params }) => {
  const session = await requireInternal();
  const { id } = await params;
  const { work, ctx, level } = await getWorkWithAccess(session.user.id, id, "read");

  const full = await prisma.work.findUnique({
    where: { id: work.id },
    include: {
      group: { select: { id: true, name: true } },
      stage: { select: { id: true, name: true, color: true } },
      projectFolder: { select: { id: true, name: true } },
      doc: true,
      attachments: { orderBy: { createdAt: "desc" } },
      tasks: {
        // 062-subtareas: las hijas viajan anidadas bajo su padre (subtasks), no
        // sueltas a nivel raíz del listado.
        // objetivos (crítica B1): sigue siendo la lista plana de TODAS las
        // raíces (generales y de objetivos), cada una con `objectiveId` y
        // `objective`. Las posiciones son por sección, así que `createdAt`
        // desempata entre secciones con la misma posición.
        where: { parentId: null },
        orderBy: [{ position: "asc" }, { createdAt: "asc" }],
        include: rootTaskWithSubtasksInclude,
      },
      // objetivos (crítica B1/B3): solo metadatos, en la MISMA consulta; las
      // tareas de cada objetivo son las raíces de `tasks` con su `objectiveId`
      // y el progreso lo deriva el cliente.
      objectives: {
        orderBy: [{ position: "asc" }, { createdAt: "asc" }],
        select: { id: true, title: true, description: true, position: true, sourceTemplateId: true },
      },
      archive: true,
      labels: { include: { value: { include: { key: true } } } },
    },
  });
  if (!full) return NextResponse.json(full);

  // FR-408/409: no exponemos el include crudo de Prisma, aplanamos al shape del contrato
  const { labels, tasks, objectives, attachments, archive, ...rest } = full;
  return NextResponse.json({
    ...toPublicWork(rest),
    attachments: attachments.map(toPublicAttachment),
    archive: archive ? toPublicArchive(archive) : null,
    // objetivos: una plantilla nunca tiene objetivos (invariante); `[]` por
    // defensa, así su editor no muestra secciones aunque un dato roto las tenga.
    objectives: full.isTemplate ? [] : objectives,
    access: level,
    // Feature 059: quién puede administrar el acceso de clientes externos a este
    // proyecto. Es más estricto que `access`: operar el proyecto no alcanza, hace
    // falta administrar su ámbito (ADMIN del grupo, dueño personal o super-admin).
    canManageClients: canManageClientAccess(ctx, { groupId: work.groupId, ownerId: work.ownerId }),
    // Mi día: quién pone/quita tareas de este proyecto en Mi día (admin del
    // ámbito). Las plantillas y los archivados no participan de Mi día.
    canManageMyDay:
      !full.isTemplate &&
      full.status === "ACTIVE" &&
      canManageMyDay(ctx, { workScope: { groupId: work.groupId, ownerId: work.ownerId }, homeSector: null }),
    // Cambiar el grupo del proyecto: admin del ámbito actual y solo si está activo.
    canChangeScope: full.status === "ACTIVE" && canChangeWorkScope(ctx, work),
    // Código de referencia legible de la carpeta del proyecto (feature 035)
    code: formatFolderName(full.folderSeq, full.name),
    labels: labels.map((l) => ({
      keyId: l.keyId,
      keyName: l.value.key.name,
      isPrimary: l.isPrimary,
      valueId: l.valueId,
      valueName: l.value.name,
      color: l.value.color,
      scope: labelScopeOf({ groupId: l.value.key.groupId, ownerId: l.value.key.ownerId }),
    })),
    tasks: await Promise.all(tasks.map((task) => toTaskDto(task, task.subtasks))),
  });
});

const patchSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    description: objectiveDescriptionSchema.nullable().optional(),
    dueDate: z
      .string()
      .refine((v) => !Number.isNaN(new Date(v).getTime()), { message: "Fecha inválida" })
      .nullable()
      .optional(),
    stageId: z.string().uuid().nullable().optional(),
    isTemplate: z.boolean().optional(),
    status: z.enum(["ACTIVE", "ARCHIVED"]).optional(),
    /** Feature 063: carpeta de proyectos (null = sin carpeta). */
    projectFolderId: z.string().uuid().nullable().optional(),
  })
  .refine(
    (v) =>
      v.name !== undefined ||
      v.description !== undefined ||
      v.dueDate !== undefined ||
      v.stageId !== undefined ||
      v.isTemplate !== undefined ||
      v.status !== undefined ||
      v.projectFolderId !== undefined,
    { message: "Nada para actualizar" },
  );

/** Renombrar/editar descripción conserva todos los vínculos (FR-015): apuntan al ID. */
export const PATCH = withApi<{ params: Promise<{ id: string }> }>(async (req, { params }) => {
  const session = await requireWriter();
  const { id } = await params;
  const { work } = await getWorkWithAccess(session.user.id, id, "operate");

  const body = patchSchema.parse(await req.json());
  if (body.name && body.name !== work.name) {
    const dup = await prisma.work.findFirst({
      where: { groupId: work.groupId, ownerId: work.ownerId, name: body.name, id: { not: id } },
    });
    if (dup) throw conflict(`Ya existe un proyecto llamado "${body.name}" en este ámbito`);
  }
  // objetivos: una plantilla nunca tiene objetivos (invariante). Convertir en
  // plantilla un proyecto que ya los tiene se rechaza en vez de dejarlos
  // colgados: cada objetivo se guarda como plantilla desde su propio menú.
  if (body.isTemplate === true && !work.isTemplate) {
    const objectives = await prisma.objective.count({ where: { workId: id } });
    if (objectives > 0) {
      throw new ApiError(
        409,
        "OBJECTIVES_PRESENT",
        "Este proyecto tiene objetivos: guardá cada objetivo como plantilla desde su menú",
      );
    }
  }

  // Feature 063: la carpeta tiene que ser del mismo ámbito que el proyecto.
  const folderChanged =
    body.projectFolderId !== undefined && body.projectFolderId !== work.projectFolderId;
  const folder = folderChanged
    ? await resolveFolderForWork(
        { groupId: work.groupId, ownerId: work.ownerId, isTemplate: body.isTemplate ?? work.isTemplate },
        body.projectFolderId ?? null,
      )
    : null;
  if (body.isTemplate === true && !folderChanged && work.projectFolderId) {
    throw badRequest("Sacá el proyecto de su carpeta antes de convertirlo en plantilla");
  }

  if (body.stageId && body.stageId !== work.stageId) {
    const stage = await prisma.projectStage.findUnique({
      where: { id: body.stageId },
      select: { groupId: true, ownerId: true },
    });
    // La etapa tiene que ser del ámbito del proyecto: su nombre se muestra acá.
    const fits =
      stage &&
      (work.groupId
        ? stage.groupId === work.groupId
        : stage.groupId === null && (stage.ownerId === work.ownerId || stage.ownerId === session.user.id));
    if (!fits) throw notFound("Etapa no encontrada");
  }

  const updated = await prisma.work.update({
    where: { id },
    data: {
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(body.description !== undefined ? { description: body.description || null } : {}),
      ...(body.dueDate !== undefined
        ? { dueDate: body.dueDate ? new Date(body.dueDate) : null }
        : {}),
      ...(body.stageId !== undefined ? { stageId: body.stageId } : {}),
      ...(body.isTemplate !== undefined ? { isTemplate: body.isTemplate } : {}),
      ...(body.status !== undefined ? { status: body.status } : {}),
      ...(folderChanged ? { projectFolderId: folder?.id ?? null } : {}),
    },
  });
  if (work.nextcloudFolderPath) {
    // Los jobs corren en orden: cada uno parte de la ruta que deja el anterior.
    let currentPath = work.nextcloudFolderPath;
    if (body.status && body.status !== work.status) {
      const direction = body.status === "ARCHIVED" ? "archive" : "unarchive";
      const toPath = computeArchivePath(currentPath, direction, storageRootName());
      await enqueue({
        kind: "MOVE_WORK_FOLDER",
        workId: id,
        fromPath: currentPath,
        toPath,
        direction,
      });
      currentPath = toPath;
    }
    if (body.name && body.name !== work.name) {
      const toPath = computeRenamePath(currentPath, work.folderSeq, body.name);
      await enqueue({
        kind: "RENAME_WORK_FOLDER",
        workId: id,
        fromPath: currentPath,
        toPath,
      });
    }
    if (folderChanged) await enqueueProjectFolderMove(work);
  }

  emit({ type: "work-changed", workId: id });
  return NextResponse.json(toPublicWork(updated));
});

const deleteSchema = z.object({ confirmName: z.string() });

/**
 * Eliminación definitiva (FR-032): borra la carpeta completa en la mini nube
 * y todos los datos del proyecto, con confirmación por nombre (acción destructiva).
 * Funciona tanto para proyectos activos como archivados.
 */
export const DELETE = withApi<{ params: Promise<{ id: string }> }>(async (req, { params }) => {
  const session = await requireWriter();
  const { id } = await params;
  const { work } = await getWorkWithAccess(session.user.id, id, "operate");

  const { confirmName } = deleteSchema.parse(await req.json());
  if (confirmName.trim() !== work.name) {
    throw conflict("El nombre no coincide; escribí el nombre exacto del proyecto para confirmar");
  }

  if (work.nextcloudFolderPath) {
    const storage = await getStorageProvider();
    if (storage) {
      await storage.deleteFolder(work.nextcloudFolderPath);
    }
  }
  await prisma.work.delete({ where: { id } });

  emit({ type: "work-changed", workId: id });
  return new NextResponse(null, { status: 204 });
});

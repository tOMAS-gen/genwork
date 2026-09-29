import { NextResponse } from "next/server";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/client";
import { withApi } from "@/server/api";
import { requireWriter } from "@/server/guards";
import { getUserContext } from "@/server/user-context";
import { access } from "@/lib/domain/permissions";
import { createWork } from "@/server/works";
import { toPublicWork } from "@/lib/http/publicWork";
import { objectiveDescriptionSchema, objectiveTitleSchema } from "@/lib/domain/objectives/validation";
import { countsTowardPending, isContainerTask } from "@/lib/domain/tasks/unfinishedCount";
import { ACTIVE_TEMPLATE_WORK, NOT_TEMPLATE_WORK } from "@/server/workFilters";

export const GET = withApi(async (req) => {
  const session = await requireWriter();
  const ctx = await getUserContext(session.user.id);
  const url = new URL(req.url);
  const status = url.searchParams.get("status") === "ARCHIVED" ? "ARCHIVED" : "ACTIVE";
  const filter = url.searchParams.get("filter");
  const groupId = z.string().uuid().optional().parse(url.searchParams.get("groupId") ?? undefined);
  // Feature 063: `?projectFolderId=<id>` o `none` (proyectos sin carpeta).
  const projectFolderId = z
    .union([z.literal("none"), z.string().uuid()])
    .optional()
    .parse(url.searchParams.get("projectFolderId") ?? undefined);
  const folderWhere: Prisma.WorkWhereInput = projectFolderId
    ? { projectFolderId: projectFolderId === "none" ? null : projectFolderId }
    : {};

  const where: Prisma.WorkWhereInput =
    filter === "templates"
      ? { ...ACTIVE_TEMPLATE_WORK, ...(groupId ? { groupId } : {}) }
      : { ...NOT_TEMPLATE_WORK, status, ...(groupId ? { groupId } : {}), ...folderWhere };

  const works = await prisma.work.findMany({
    where,
    include: {
      group: { select: { id: true, name: true, publicRead: true } },
      stage: { select: { id: true, name: true, color: true } },
      projectFolder: { select: { name: true } },
    },
    orderBy: { createdAt: "desc" },
  });

  const visible = works.filter(
    (w) =>
      access(ctx, {
        groupId: w.groupId,
        ownerId: w.ownerId,
        groupPublicRead: w.group?.publicRead ?? false,
      }) !== "none",
  );

  const workIds = visible.map((w) => w.id);

  // 062-subtareas: un padre con hijas es contenedor y no suma nada — ni a
  // total, ni a pending, ni a done —; sus hijas ya viajan como filas propias
  // en el mismo findMany (heredan el `workId` del padre), así que alcanza con
  // saltear al contenedor (ver src/lib/domain/tasks/unfinishedCount.ts).
  // Reemplaza el viejo `_count.tasks` (relation count crudo, sacado del
  // `include` de arriba porque ya no lo usa nadie) + `groupBy` de FINAL:
  // ninguno de los dos sabía distinguir un contenedor de una hoja.
  const taskRows = await prisma.task.findMany({
    where: { workId: { in: workIds } },
    select: { workId: true, status: { select: { type: true } }, _count: { select: { subtasks: true } } },
  });
  const totalByWorkId = new Map<string, number>();
  const doneByWorkId = new Map<string, number>();
  for (const t of taskRows) {
    if (!t.workId) continue;
    const subtaskCount = t._count.subtasks;
    if (isContainerTask({ subtaskCount })) continue; // contenedor: no suma (ver unfinishedCount.ts)
    totalByWorkId.set(t.workId, (totalByWorkId.get(t.workId) ?? 0) + 1);
    if (!countsTowardPending({ id: "", status: t.status, subtaskCount })) {
      doneByWorkId.set(t.workId, (doneByWorkId.get(t.workId) ?? 0) + 1);
    }
  }

  // sectores distintos con tareas por work (para mostrar chips de sector en el dashboard)
  const sectorGroups = await prisma.task.groupBy({
    by: ["workId", "sectorId"],
    where: { workId: { in: workIds }, sectorId: { not: null } },
  });
  const sectorIdsByWorkId = new Map<string, string[]>();
  for (const g of sectorGroups) {
    if (!g.sectorId) continue;
    const list = sectorIdsByWorkId.get(g.workId!) ?? [];
    list.push(g.sectorId);
    sectorIdsByWorkId.set(g.workId!, list);
  }

  const favorites = await prisma.userFavorite.findMany({
    where: { userId: session.user.id, workId: { in: workIds } },
    select: { workId: true },
  });
  const favoriteWorkIds = new Set(favorites.map((f) => f.workId));

  // FR-408/409: una sola query para todas las asignaciones, agrupadas por work (evita N+1)
  const workLabels = await prisma.workLabel.findMany({
    where: { workId: { in: workIds } },
    include: { value: { include: { key: true } } },
  });
  const labelsByWorkId = new Map<
    string,
    { keyId: string; keyName: string; isPrimary: boolean; valueId: string; valueName: string; color: string }[]
  >();
  for (const l of workLabels) {
    const list = labelsByWorkId.get(l.workId) ?? [];
    list.push({
      keyId: l.keyId,
      keyName: l.value.key.name,
      isPrimary: l.isPrimary,
      valueId: l.valueId,
      valueName: l.value.name,
      color: l.value.color,
    });
    labelsByWorkId.set(l.workId, list);
  }

  const result = visible.map(({ projectFolder, ...w }) => {
    const done = doneByWorkId.get(w.id) ?? 0;
    const total = totalByWorkId.get(w.id) ?? 0;
    return {
      ...toPublicWork(w),
      // 054-T002: grupo explícito en el payload (null en proyectos personales)
      groupId: w.groupId,
      groupName: w.group?.name ?? null,
      projectFolderName: projectFolder?.name ?? null,
      taskCounts: { done, total },
      // feature 054: pendingCount = tareas cuyo status NO es FINAL. Se deriva de
      // total - done porque `taskCounts.total` cubre todas las tareas del work
      // (isTemplate se excluye en el `where` inicial) y `done` cuenta las FINAL.
      // Redundancia intencional con taskCounts para dejar en el contrato un
      // único campo canónico para el consumo del drawer (CI-W-1..CI-W-2).
      pendingCount: Math.max(0, total - done),
      labels: labelsByWorkId.get(w.id) ?? [],
      sectorIds: sectorIdsByWorkId.get(w.id) ?? [],
      isFavorite: favoriteWorkIds.has(w.id),
    };
  });

  return NextResponse.json(result);
});

const createSchema = z.object({
  name: z.string().trim().min(1).max(120),
  description: objectiveDescriptionSchema.optional(),
  groupId: z.string().uuid().nullable().optional(),
  /** Plantilla a insertar como objetivo del proyecto nuevo ("Nuevo proyecto desde plantilla"). */
  cloneFromId: z.string().uuid().optional(),
  /** objetivos: título del objetivo insertado; por defecto, el nombre de la plantilla. */
  objectiveTitle: objectiveTitleSchema.optional(),
  isTemplate: z.boolean().optional(),
  /** Feature 063: carpeta de proyectos del mismo ámbito. */
  projectFolderId: z.string().uuid().nullable().optional(),
});

/**
 * Crear proyecto en su ámbito (FR-027) + carpeta en la mini nube (FR-029, vía cola).
 *
 * objetivos: delega en `createWork` (compartido con `work.create` del MCP).
 * Con `cloneFromId` controla la lectura de la plantilla y el proyecto nace con
 * la plantilla insertada como objetivo, en la misma transacción.
 */
export const POST = withApi(async (req) => {
  const session = await requireWriter();
  const ctx = await getUserContext(session.user.id);
  const { name, description, groupId, cloneFromId, objectiveTitle, isTemplate, projectFolderId } =
    createSchema.parse(await req.json());

  const { work } = await createWork(ctx, {
    name,
    description,
    groupId,
    isTemplate,
    templateId: cloneFromId,
    objectiveTitle,
    projectFolderId,
  });

  // Código de referencia (feature 035): la carpeta del proyecto en el
  // almacenamiento se nombra con GRUPO-SEQ-PROYECTO para que coincida con el
  // código visible en la plataforma y sea ubicable en el Drive/Nextcloud.
  return NextResponse.json(toPublicWork(work), { status: 201 });
});

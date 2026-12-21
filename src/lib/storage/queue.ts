/**
 * Cola de aprovisionamiento Nextcloud (research R6): jobs idempotentes con
 * reintentos y backoff exponencial (máx 10 intentos). Nextcloud caído no
 * bloquea a genwork; los FAILED quedan visibles en el panel admin.
 */

import { prisma } from "@/lib/db/client";
import { getStorageProvider } from "./index";
import {
  ARCHIVE_FOLDER,
  archiveScopePath,
  computeArchivePath,
  formatFolderName,
  projectFolderContainerPath,
} from "./paths";
import { storageRootName } from "./root";
import type { WorkFolderScope } from "./provider";
import { loadArchivableWork } from "@/lib/domain/archive/load";
import { writeArchiveSnapshot } from "@/lib/domain/archive/snapshot";
import { permissionAudit } from "./permissionAudit";
import { rebaseStoredPaths } from "./fileShares";
import type { JobKind, Prisma } from "@prisma/client";

const MAX_ATTEMPTS = 10;
const BASE_DELAY_MS = 5_000;
// Reprogramación corta (igual al ciclo del ticker) para jobs cuya dependencia
// asíncrona todavía no está lista — no consume presupuesto de intentos.
const DEPENDENCY_RETRY_MS = 30_000;

export type JobPayload =
  | { kind: "CREATE_USER"; userId: string; email: string; displayName: string }
  | { kind: "CREATE_GROUP_FOLDER"; groupId: string; groupName: string }
  | { kind: "ADD_MEMBER"; groupId: string; userId: string }
  | { kind: "REMOVE_MEMBER"; groupId: string; userId: string }
  | {
      kind: "CREATE_WORK_FOLDER";
      workId: string;
      workName: string;
      groupId: string | null;
      ownerUserId: string | null;
    }
  | { kind: "DELETE_WORK_FOLDER"; folderPath: string }
  | {
      kind: "MOVE_WORK_FOLDER";
      workId: string;
      fromPath: string;
      toPath: string;
      /** Ausente en jobs viejos: se deduce de `toPath`. */
      direction?: "archive" | "unarchive";
    }
  | { kind: "RENAME_WORK_FOLDER"; workId: string; fromPath: string; toPath: string }
  /**
   * El proyecto cambió de grupo (o pasó a/desde personal) o de carpeta de
   * proyectos: su carpeta va adonde le corresponde según su estado actual.
   */
  | { kind: "RESCOPE_WORK_FOLDER"; workId: string }
  | { kind: "AUDIT_GROUP_PERMISSIONS"; groupId: string };

export async function enqueue(payload: JobPayload): Promise<void> {
  await prisma.provisioningJob.create({
    data: {
      kind: payload.kind as JobKind,
      payload: payload as unknown as Prisma.InputJsonValue,
    },
  });
  // Intento inmediato sin bloquear la request
  void processPending().catch(() => {});
}

class StorageUnavailableError extends Error {}
/**
 * El job depende de otro job asíncrono que todavía no terminó (p. ej. la
 * carpeta del grupo o la cuenta Nextcloud del usuario aún no existen). NO es
 * un fallo real: se reprograma con un `runAfter` corto sin consumir intentos
 * (research.md R1). Distinto de un error genérico, que sí cuenta como intento.
 */
class DependencyNotReadyError extends Error {}

/**
 * Feature 063: al sacar un proyecto de una carpeta de proyectos (cambio de
 * carpeta, renombre o borrado de la carpeta, archivado), la carpeta de origen
 * se borra si quedó vacía. Si tiene cualquier contenido (otro proyecto o algo
 * subido a mano) no se toca. Best-effort: un fallo no reintenta el movimiento.
 */
async function removeEmptyProjectFolder(
  storage: NonNullable<Awaited<ReturnType<typeof getStorageProvider>>>,
  fromPath: string,
  toPath: string,
): Promise<void> {
  const container = projectFolderContainerPath(fromPath, storageRootName());
  if (!container || toPath.startsWith(`${container}/`)) return;
  try {
    const remaining = await storage.listShallow(container);
    if (remaining.length === 0) await storage.deleteFolder(container);
  } catch {
    // La carpeta vacía queda: es solo prolijidad, no afecta al proyecto.
  }
}

/**
 * Guarda la ruta nueva de un proyecto ya movido junto con las de sus adjuntos y
 * accesos compartidos. Todo o nada: si falla, el reintento parte de la ruta vieja.
 */
async function saveWorkPath(workId: string, fromPath: string, toPath: string): Promise<void> {
  await prisma.$transaction(
    async (tx) => {
      // updateMany: si el trabajo fue borrado entre el enqueue y el job, no falla
      await tx.work.updateMany({ where: { id: workId }, data: { nextcloudFolderPath: toPath } });
      await rebaseStoredPaths(workId, fromPath, toPath, tx);
    },
    { timeout: 20_000 },
  );
}

/** Exportada para poder testear el caso de cliente externo (feature 059, FR-007). */
export async function runJob(payload: JobPayload): Promise<void> {
  const storage = await getStorageProvider();
  if (!storage) throw new StorageUnavailableError("Storage no configurado");

  switch (payload.kind) {
    case "CREATE_USER": {
      // Feature 059 (FR-007): un cliente externo no tiene carpeta propia en la
      // nube. Por construcción nunca llega acá (su fila se crea desde el panel de
      // administración, no desde el callback de ingreso), pero el job es idempotente
      // y encolable desde otro lado: se corta acá también.
      const target = await prisma.user.findUnique({
        where: { id: payload.userId },
        select: { globalRole: true },
      });
      if (target?.globalRole === "CLIENT") return;

      const { storageUserId } = await storage.provisionUser(payload);
      await prisma.user.update({
        where: { id: payload.userId },
        data: { nextcloudUserId: storageUserId },
      });
      return;
    }
    case "CREATE_GROUP_FOLDER": {
      const { storageGroupId, storageFolderId } = await storage.createGroupFolder(payload);
      await prisma.group.update({
        where: { id: payload.groupId },
        data: { nextcloudGroupId: storageGroupId, nextcloudFolderId: storageFolderId },
      });
      // El owner entra a la carpeta compartida
      const group = await prisma.group.findUniqueOrThrow({ where: { id: payload.groupId } });
      await enqueue({ kind: "ADD_MEMBER", groupId: payload.groupId, userId: group.ownerId });
      return;
    }
    case "ADD_MEMBER":
    case "REMOVE_MEMBER": {
      const [group, user] = await Promise.all([
        prisma.group.findUniqueOrThrow({ where: { id: payload.groupId } }),
        prisma.user.findUniqueOrThrow({ where: { id: payload.userId } }),
      ]);
      if (!group.nextcloudGroupId) throw new DependencyNotReadyError("Grupo sin carpeta Nextcloud aún (reintentar)");
      if (!user.nextcloudUserId) throw new DependencyNotReadyError("Usuario sin cuenta Nextcloud aún (reintentar)");
      const input = { storageGroupId: group.nextcloudGroupId, storageUserId: user.nextcloudUserId };
      if (payload.kind === "ADD_MEMBER") await storage.addMember(input);
      else await storage.removeMember(input);
      return;
    }
    case "CREATE_WORK_FOLDER": {
      // Trabajo borrado antes de correr el job: no hay carpeta que crear
      const work = await prisma.work.findUnique({
        where: { id: payload.workId },
        include: { projectFolder: { select: { name: true } } },
      });
      if (!work) return;
      // Defensa ante jobs viejos encolados antes del flujo de carpetas bajo
      // demanda (research.md D10): sin habilitación explícita, no se crea
      // carpeta.
      if (!work.folderEnabledAt) return;
      const folderName = formatFolderName(work.folderSeq, payload.workName);
      // El ámbito sale del proyecto y no del payload: si cambió de grupo antes
      // de que corriera el job, la carpeta nace directamente en el nuevo.
      const { folderPath } = await storage.createWorkFolder({
        scope: await workFolderScope(work.groupId, work.ownerId),
        workName: folderName,
        projectFolderName: work.projectFolder?.name ?? null,
      });
      await prisma.work.update({
        where: { id: payload.workId },
        data: { nextcloudFolderPath: folderPath },
      });
      return;
    }
    case "DELETE_WORK_FOLDER": {
      // Sin path no hay nada que borrar (job viejo/mal formado): skip limpio
      // (research.md D10).
      if (!payload.folderPath) return;
      await storage.deleteFolder(payload.folderPath);
      return;
    }
    case "MOVE_WORK_FOLDER":
    case "RENAME_WORK_FOLDER": {
      // Work borrado o sin carpeta (nunca habilitada, o job viejo encolado
      // antes de las carpetas bajo demanda): nada que mover/renombrar, sin
      // llamar al provider (research.md D10, FR-008).
      const work = await prisma.work.findUnique({
        where: { id: payload.workId },
        select: {
          nextcloudFolderPath: true,
          projectFolder: { select: { name: true } },
          group: { select: { name: true, nextcloudGroupId: true } },
          owner: { select: { email: true, nextcloudUserId: true } },
        },
      });
      if (!work?.nextcloudFolderPath) return;
      const scope: WorkFolderScope | null = work.group
        ? { groupName: work.group.name, storageGroupId: work.group.nextcloudGroupId }
        : work.owner?.nextcloudUserId
          ? { personalStorageUserId: work.owner.nextcloudUserId, personalEmail: work.owner.email }
          : null;
      const archiving =
        payload.kind === "MOVE_WORK_FOLDER" &&
        (payload.direction ?? (payload.toPath.split("/").includes(ARCHIVE_FOLDER) ? "archive" : "unarchive")) ===
          "archive";

      // Proveedores por ID (Drive): la carpeta conserva su ID, no hay rutas que
      // recalcular. Se mueve entre ámbito y `_archivados/{ámbito}` o se renombra.
      if (storage.archiveWorkFolder) {
        const folderId = work.nextcloudFolderPath;
        if (payload.kind === "RENAME_WORK_FOLDER") {
          const newName = payload.toPath.split("/").pop()!;
          await storage.rename({ path: folderId, newName });
          return;
        }
        if (!scope) return;
        await storage.archiveWorkFolder({
          folderPath: folderId,
          direction: archiving ? "archive" : "unarchive",
          scope,
          projectFolderName: work.projectFolder?.name ?? null,
        });
        if (archiving) {
          const archived = await loadArchivableWork(payload.workId);
          await writeArchiveSnapshot(storage, archived, folderId);
        }
        return;
      }

      // La ruta pudo cambiar desde que se encoló (otro job la movió antes, p. ej.
      // de carpeta de proyectos): se parte de la actual, no de la del payload.
      const fromPath = work.nextcloudFolderPath;
      // Reintento (o job posterior) que ya dejó la carpeta donde este la quería:
      // no se recalcula, o en el formato viejo se anidaría `_archivados` dos veces.
      const settled =
        fromPath === payload.toPath || (archiving && fromPath.split("/").includes(ARCHIVE_FOLDER));
      const toPath =
        fromPath === payload.fromPath
          ? payload.toPath
          : settled
            ? fromPath
            : payload.kind === "RENAME_WORK_FOLDER"
            ? `${fromPath.substring(0, fromPath.lastIndexOf("/"))}/${payload.toPath.split("/").pop()}`
            : computeArchivePath(fromPath, archiving ? "archive" : "unarchive", storageRootName());

      if (fromPath !== toPath) await storage.moveFolder(fromPath, toPath);
      await saveWorkPath(payload.workId, fromPath, toPath);
      // Archivado: `_archivados/{ámbito}` se comparte igual que el ámbito
      // original, y junto a los archivos quedan los datos del proyecto (JSON,
      // tareas.md, documentacion.html). Va después de actualizar la ruta: si
      // falla, el reintento encuentra la carpeta ya movida (moveFolder es no-op)
      // y repite ambos pasos, que son idempotentes.
      if (archiving && toPath.includes(`/${ARCHIVE_FOLDER}/`)) {
        if (scope && storage.shareScopeFolder) {
          // Feature 063: se comparte `_archivados/{ámbito}` aunque el proyecto
          // esté dentro de una carpeta de proyectos (la hereda por debajo).
          const scopePath = archiveScopePath(toPath, storageRootName());
          await storage.shareScopeFolder({ path: scopePath, scope });
        }
        const archived = await loadArchivableWork(payload.workId);
        await writeArchiveSnapshot(storage, archived, toPath);
      }
      await removeEmptyProjectFolder(storage, fromPath, toPath);
      return;
    }
    case "RESCOPE_WORK_FOLDER": {
      const work = await prisma.work.findUnique({
        where: { id: payload.workId },
        select: {
          groupId: true,
          ownerId: true,
          status: true,
          nextcloudFolderPath: true,
          projectFolder: { select: { name: true } },
        },
      });
      if (!work?.nextcloudFolderPath) return;
      if (!storage.moveWorkFolderToScope) throw new Error("El proveedor no permite mover carpetas de ámbito");
      const fromPath = work.nextcloudFolderPath;
      const { folderPath } = await storage.moveWorkFolderToScope({
        folderPath: fromPath,
        scope: await workFolderScope(work.groupId, work.ownerId),
        projectFolderName: work.projectFolder?.name ?? null,
        archived: work.status === "ARCHIVED",
      });
      if (folderPath === fromPath) return;
      await saveWorkPath(payload.workId, fromPath, folderPath);
      await removeEmptyProjectFolder(storage, fromPath, folderPath);
      return;
    }
    case "AUDIT_GROUP_PERMISSIONS": {
      // Grupo borrado entre el encolado y la ejecución: nada que auditar
      const group = await prisma.group.findUnique({ where: { id: payload.groupId } });
      if (!group) return;
      // Grupo todavía sin carpeta Nextcloud: nada que auditar todavía
      if (!group.nextcloudGroupId) return;
      const diff = await permissionAudit(payload.groupId, storage, group.nextcloudGroupId);
      if (diff) throw new Error(diff);
      return;
    }
  }
}

/** Ámbito de la carpeta de un proyecto en la nube: la del grupo o la personal del dueño. */
async function workFolderScope(groupId: string | null, ownerId: string | null): Promise<WorkFolderScope> {
  if (groupId) {
    const group = await prisma.group.findUniqueOrThrow({ where: { id: groupId } });
    return { groupName: group.name, storageGroupId: group.nextcloudGroupId };
  }
  const owner = await prisma.user.findUniqueOrThrow({ where: { id: ownerId! } });
  if (!owner.nextcloudUserId) throw new Error("Dueño sin cuenta Nextcloud aún (reintentar)");
  return { personalStorageUserId: owner.nextcloudUserId, personalEmail: owner.email };
}

let processing = false;

export async function processPending(): Promise<void> {
  if (processing) return; // un solo worker por proceso
  processing = true;
  try {
    for (;;) {
      const job = await prisma.provisioningJob.findFirst({
        where: { status: "PENDING", runAfter: { lte: new Date() } },
        orderBy: { createdAt: "asc" },
      });
      if (!job) break;

      // Altas/bajas rápidas del mismo usuario en el mismo grupo: el job más
      // reciente manda (spec.md Edge Cases). Si ya hay un ADD/REMOVE_MEMBER
      // PENDING más nuevo para el mismo (groupId, userId), descartar este sin
      // ejecutarlo para que no deje el estado final invertido.
      if (job.kind === "ADD_MEMBER" || job.kind === "REMOVE_MEMBER") {
        const { groupId, userId } = job.payload as { groupId: string; userId: string };
        const newer = await prisma.provisioningJob.findFirst({
          where: {
            id: { not: job.id },
            status: "PENDING",
            kind: { in: ["ADD_MEMBER", "REMOVE_MEMBER"] },
            createdAt: { gt: job.createdAt },
            AND: [
              { payload: { path: ["groupId"], equals: groupId } },
              { payload: { path: ["userId"], equals: userId } },
            ],
          },
        });
        if (newer) {
          await prisma.provisioningJob.update({
            where: { id: job.id },
            data: { status: "DONE", lastError: null },
          });
          continue;
        }
      }

      try {
        await runJob({ kind: job.kind, ...(job.payload as object) } as JobPayload);
        await prisma.provisioningJob.update({
          where: { id: job.id },
          data: { status: "DONE", lastError: null },
        });
      } catch (err) {
        // Dependencia asíncrona todavía no lista: reprogramar corto SIN
        // incrementar attempts ni arriesgar FAILED prematuro (research.md R1).
        // El conteo normal de intentos se retoma cuando la dependencia se
        // resuelva y el fallo persista por otra razón.
        if (err instanceof DependencyNotReadyError) {
          await prisma.provisioningJob.update({
            where: { id: job.id },
            data: {
              attempts: job.attempts,
              status: "PENDING",
              lastError: (err as Error).message,
              runAfter: new Date(Date.now() + DEPENDENCY_RETRY_MS),
            },
          });
          break; // dejar que el próximo tick lo retome
        }
        const storageUnavailable = err instanceof StorageUnavailableError;
        const attempts = storageUnavailable ? MAX_ATTEMPTS : job.attempts + 1;
        const failed = storageUnavailable || attempts >= MAX_ATTEMPTS;
        await prisma.provisioningJob.update({
          where: { id: job.id },
          data: {
            attempts,
            status: failed ? "FAILED" : "PENDING",
            lastError: (err as Error).message,
            runAfter: new Date(Date.now() + BASE_DELAY_MS * 2 ** Math.min(attempts, 8)),
          },
        });
        if (!failed) break; // backoff: dejar que el próximo tick lo retome
      }
    }
  } finally {
    processing = false;
  }
}

/** Reencola un job FAILED (acción del super-admin en el panel). */
export async function retryJob(jobId: string): Promise<void> {
  await prisma.provisioningJob.update({
    where: { id: jobId },
    data: { status: "PENDING", attempts: 0, runAfter: new Date() },
  });
  void processPending().catch(() => {});
}

// Tick periódico dentro del proceso del server (instrumentation lo inicia)
let ticker: ReturnType<typeof setInterval> | null = null;
export function startQueueTicker(): void {
  if (ticker) return;
  ticker = setInterval(() => void processPending().catch(() => {}), 30_000);
  ticker.unref?.();
}

const AUDIT_INTERVAL_MS = 24 * 60 * 60 * 1000;

/**
 * Encola un `AUDIT_GROUP_PERMISSIONS` por cada grupo con carpeta Nextcloud
 * (`nextcloudGroupId` no nulo). No duplica: si ya hay un job `PENDING` de
 * ese kind para el mismo grupo, lo salta (mismo criterio de idempotencia
 * que `migrateWorkFolderNames`, ver folderNameMigration.ts).
 */
export async function enqueuePermissionAudits(): Promise<void> {
  const groups = await prisma.group.findMany({
    where: { nextcloudGroupId: { not: null } },
    select: { id: true },
  });

  for (const group of groups) {
    const existing = await prisma.provisioningJob.findFirst({
      where: {
        kind: "AUDIT_GROUP_PERMISSIONS",
        status: "PENDING",
        payload: { path: ["groupId"], equals: group.id },
      },
    });
    if (existing) continue;

    await enqueue({ kind: "AUDIT_GROUP_PERMISSIONS", groupId: group.id });
  }
}

// Tick diario de auditoría de permisos (research.md R3, FR-008). Variable de
// módulo separada de `ticker` — guard independiente contra doble arranque.
let permissionAuditTicker: ReturnType<typeof setInterval> | null = null;
export function startPermissionAuditTicker(): void {
  if (permissionAuditTicker) return;
  permissionAuditTicker = setInterval(
    () => void enqueuePermissionAudits().catch(() => {}),
    AUDIT_INTERVAL_MS,
  );
  permissionAuditTicker.unref?.();
}

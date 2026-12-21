/**
 * Control de acceso para las operaciones de archivos en la nube (feature 051).
 *
 * FR-005: toda operación sobre archivos de un trabajo se autoriza con el mismo
 * motor de permisos que el resto del dominio (grupo/sector/personal) — se deniega
 * ANTES de tocar el proveedor de almacenamiento.
 * FR-007: todo `path` recibido del cliente se normaliza y confina dentro de la
 * carpeta raíz del trabajo; cualquier intento de escapar responde `INVALID_PATH`.
 *
 * Los códigos de error (`FORBIDDEN`, `INVALID_PATH`) están documentados en
 * specs/051-gestion-archivos-nube/contracts/files-crud-and-identity.md.
 */

import { prisma } from "@/lib/db/client";
import { ApiError, forbidden } from "@/server/api";
import { notFound } from "@/server/api";
import { getUserContext } from "@/server/user-context";
import { access, type Access, type UserContext } from "@/lib/domain/permissions";
import type { StorageProvider } from "./provider";
import { isSafeName, isSafeRelativePath } from "./safeInput";

/** Nivel de acceso mínimo requerido por la operación. */
export type RequiredAccess = "read" | "operate";

export interface WorkAccessResult {
  work: {
    id: string;
    groupId: string | null;
    ownerId: string | null;
    nextcloudFolderPath: string | null;
    folderSeq: number;
  };
  /** Nivel efectivo del usuario sobre el trabajo. */
  level: Access;
}

/**
 * Valida que `userId` tenga acceso al trabajo `workId` reutilizando el motor de
 * permisos existente (`getUserContext` + `access`). Deniega ANTES de tocar el
 * proveedor de almacenamiento (FR-005).
 *
 * - Lanza `NOT_FOUND` (404) si el trabajo no existe.
 * - Lanza `FORBIDDEN` (403) si el usuario no alcanza el nivel `require` pedido
 *   (`read` por defecto; las operaciones de escritura exigen `operate`).
 */
export async function assertWorkAccess(
  userId: string,
  workId: string,
  require: RequiredAccess = "read",
): Promise<WorkAccessResult> {
  const ctx = await getUserContext(userId);
  const work = await prisma.work.findUnique({
    where: { id: workId },
    include: { group: { select: { publicRead: true } } },
  });
  if (!work) throw notFound("El trabajo no existe");

  const level = access(ctx, {
    groupId: work.groupId,
    ownerId: work.ownerId,
    groupPublicRead: work.group?.publicRead ?? false,
  });

  if (level === "none") {
    throw forbidden("No tenés acceso a los archivos de este trabajo");
  }
  if (require === "operate" && level !== "operate") {
    throw forbidden("Solo podés ver los archivos de este trabajo, no modificarlos");
  }

  return {
    work: {
      id: work.id,
      groupId: work.groupId,
      ownerId: work.ownerId,
      nextcloudFolderPath: work.nextcloudFolderPath,
      folderSeq: work.folderSeq,
    },
    level,
  };
}

/**
 * Guard de habilitación de la carpeta de storage de un trabajo (feature 054, D4).
 *
 * Puede habilitar: SUPERADMIN, ADMIN del grupo del work (`GroupMembership.role
 * = ADMIN`), o el dueño si el work es personal (`groupId` null → `ownerId`).
 * Función pura sobre el `UserContext` ya cargado — la reutilizan el endpoint
 * `POST /api/works/[id]/files/enable` y el `canEnableFolder` del GET de files.
 */
export function canEnableWorkFolder(
  ctx: UserContext,
  work: { groupId: string | null; ownerId: string | null },
): boolean {
  if (ctx.globalRole === "SUPERADMIN") return true;
  if (work.groupId) return ctx.adminGroupIds.has(work.groupId);
  return work.ownerId != null && work.ownerId === ctx.id;
}

/** Error 400 con el código de contrato `INVALID_PATH` (FR-007). */
export function invalidPath(msg = "Ruta de archivo inválida"): ApiError {
  return new ApiError(400, "INVALID_PATH", msg);
}

/** 400 `INVALID_NAME` si `name` no sirve como nombre de un archivo o carpeta. */
export function assertSafeName(name: string): void {
  if (!isSafeName(name)) throw new ApiError(400, "INVALID_NAME", "El nombre no es válido");
}

/**
 * Normaliza y confina un `path` recibido del cliente dentro de `rootFolderPath`
 * (la carpeta del trabajo en el proveedor). Devuelve el path absoluto del
 * proveedor listo para usar.
 *
 * Rechaza con `INVALID_PATH` (FR-007) cualquier intento de escapar la carpeta:
 * segmentos `..` (también codificados), paths absolutos, backslashes de
 * Windows, bytes nulos y caracteres de control.
 *
 * Un `clientPath` vacío/ausente resuelve a la raíz del trabajo.
 */
export function confineWorkPath(rootFolderPath: string, clientPath: string | null | undefined): string {
  const root = rootFolderPath.replace(/\/+$/, "");

  if (clientPath == null) return root;

  // Rechazos duros antes de normalizar.
  if (typeof clientPath !== "string" || !isSafeRelativePath(clientPath)) {
    throw invalidPath("La ruta no puede salir de la carpeta del trabajo");
  }

  const trimmed = clientPath.trim();
  if (trimmed === "") return root;

  const resolved: string[] = [];
  for (const segment of trimmed.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      throw invalidPath("La ruta no puede salir de la carpeta del trabajo");
    }
    resolved.push(segment);
  }

  const full = resolved.length > 0 ? `${root}/${resolved.join("/")}` : root;

  // Salvaguarda final: el path resuelto debe seguir dentro de la raíz.
  if (full !== root && !full.startsWith(`${root}/`)) {
    throw invalidPath();
  }

  return full;
}

/**
 * Ruta del proveedor → ruta relativa a la carpeta del trabajo, la que usan los
 * clientes. Los IDs opacos (Drive) quedan igual.
 */
export function toClientPath(rootFolderPath: string, providerPath: string): string {
  const root = rootFolderPath.replace(/\/+$/, "");
  if (providerPath === root) return "";
  if (providerPath.startsWith(`${root}/`)) return providerPath.slice(root.length + 1);
  // Una ruta fuera de la raíz no se expone: solo el nombre.
  return providerPath.slice(providerPath.lastIndexOf("/") + 1);
}

/**
 * Igual que `confineWorkPath`, pero delegando en el proveedor cuando sus
 * "paths" no son rutas (Google Drive: IDs opacos). El proveedor valida que el
 * elemento esté dentro de la carpeta del trabajo (FR-007) y sus códigos de
 * error se traducen a los del contrato.
 */
export async function resolveWorkPath(
  storage: Pick<StorageProvider, "resolveItem">,
  rootFolderPath: string,
  clientPath: string | null | undefined,
): Promise<string> {
  if (!storage.resolveItem) return confineWorkPath(rootFolderPath, clientPath);
  if (clientPath != null && typeof clientPath !== "string") throw invalidPath();
  try {
    return await storage.resolveItem(rootFolderPath, clientPath);
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    if (code === "INVALID_PATH") throw invalidPath((err as Error).message);
    if (code === "NOT_FOUND") throw notFound("El archivo o carpeta no existe");
    throw err;
  }
}

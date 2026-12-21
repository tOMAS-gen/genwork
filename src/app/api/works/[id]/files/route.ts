import { NextResponse } from "next/server";
import { prisma } from "@/lib/db/client";
import { ApiError, badRequest, notFound, withApi } from "@/server/api";
import { requireInternal } from "@/server/guards";
import { getUserContext } from "@/server/user-context";
import { access } from "@/lib/domain/permissions";
import { getStorageProvider } from "@/lib/storage";
import { NextcloudProvider } from "@/lib/storage/nextcloud";
import { assertSafeName, assertWorkAccess, canEnableWorkFolder, resolveWorkPath, toClientPath } from "@/lib/storage/access-check";
import { StorageIdentityMissingError } from "@/lib/storage/identity";
import { SNAPSHOT_FOLDER } from "@/lib/domain/archive/snapshot";
import { emit } from "@/server/events";
import { rebaseFileShares } from "@/lib/storage/fileShares";

async function getWorkWithAccess(userId: string, id: string) {
  const ctx = await getUserContext(userId);
  const work = await prisma.work.findUnique({
    where: { id },
    include: { group: { select: { id: true, name: true, publicRead: true } } },
  });
  if (!work) throw notFound();
  const level = access(ctx, {
    groupId: work.groupId,
    ownerId: work.ownerId,
    groupPublicRead: work.group?.publicRead ?? false,
  });
  if (level === "none") throw notFound();
  return { work, ctx };
}

export const GET = withApi<{ params: Promise<{ id: string }> }>(async (req, { params }) => {
  const session = await requireInternal();
  const { id } = await params;
  const { work, ctx } = await getWorkWithAccess(session.user.id, id);

  const folderEnabled = work.folderEnabledAt != null;
  const canEnableFolder = canEnableWorkFolder(ctx, work);

  if (!work.nextcloudFolderPath) {
    return NextResponse.json({
      files: [],
      nextcloudUrl: null,
      folderSeq: work.folderSeq,
      folderEnabled,
      canEnableFolder,
    });
  }

  const { searchParams } = new URL(req.url);
  const subpath = searchParams.get("path") || undefined;

  let storage;
  try {
    storage = await getStorageProvider();
  } catch {
    return NextResponse.json(
      { error: { code: "STORAGE_UNAVAILABLE", message: "Nextcloud no disponible" } },
      { status: 503 },
    );
  }

  if (!storage) {
    return NextResponse.json({ files: [], nextcloudUrl: null, folderSeq: work.folderSeq });
  }

  // La subcarpeta pedida tiene que ser del trabajo (FR-007). Nextcloud la lista
  // relativa a la raíz; Drive navega por IDs.
  let target: string | undefined;
  if (subpath) {
    const root = work.nextcloudFolderPath.replace(/\/+$/, "");
    const resolved = await resolveWorkPath(storage, work.nextcloudFolderPath, subpath);
    if (resolved !== root) {
      target = storage.resolveItem ? resolved : resolved.slice(root.length + 1);
    }
  }

  try {
    const raw = await storage.listShallow(work.nextcloudFolderPath, target);
    const basePath = work.nextcloudFolderPath;
    const files = raw
      // Los datos que deja el archivado (`_genwork/`) no se muestran en proyectos activos.
      .filter((f) => target || work.status === "ARCHIVED" || f.name !== SNAPSHOT_FOLDER)
      .map((f) => ({
        ...f,
        path: toClientPath(basePath, f.path),
      }));
    let nextcloudUrl: string | null = null;
    if (storage instanceof NextcloudProvider) {
      const ncUrl = process.env.NEXTCLOUD_URL?.replace(/\/$/, "") ?? "";
      const dir = target
        ? `${work.nextcloudFolderPath}/${target}`
        : work.nextcloudFolderPath;
      nextcloudUrl = ncUrl ? `${ncUrl}/apps/files/?dir=${encodeURIComponent(dir)}` : null;
    }

    return NextResponse.json({ files, nextcloudUrl, folderSeq: work.folderSeq });
  } catch {
    return NextResponse.json(
      { error: { code: "STORAGE_UNAVAILABLE", message: "Nextcloud no disponible" } },
      { status: 503 },
    );
  }
});

/**
 * Elimina un archivo o carpeta (recursivo si es carpeta) dentro del Work (FR-003).
 * Deniega antes de tocar el proveedor (FR-005) y confina el `path` recibido del
 * cliente dentro de la carpeta del Work (FR-007). Si el proveedor activo no
 * implementa `delete`, responde 501 `STORAGE_OP_NOT_SUPPORTED` (FR-008).
 */
export const DELETE = withApi<{ params: Promise<{ id: string }> }>(async (req, { params }) => {
  const session = await requireInternal();
  const { id } = await params;

  const { work } = await assertWorkAccess(session.user.id, id, "operate");

  if (!work.nextcloudFolderPath) {
    throw notFound("Sin carpeta de archivos configurada");
  }

  const { searchParams } = new URL(req.url);
  const subpath = searchParams.get("path");

  let storage;
  try {
    storage = await getStorageProvider(session.user.id);
  } catch (err) {
    if (err instanceof StorageIdentityMissingError) {
      throw new ApiError(424, "STORAGE_IDENTITY_MISSING", err.message, {
        linkUrl: "/settings",
      });
    }
    throw err;
  }

  if (!storage) {
    return NextResponse.json(
      { error: { code: "STORAGE_UNAVAILABLE", message: "Almacenamiento no configurado" } },
      { status: 503 },
    );
  }

  const fullPath = await resolveWorkPath(storage, work.nextcloudFolderPath, subpath);
  if (fullPath === work.nextcloudFolderPath.replace(/\/+$/, "")) {
    throw new ApiError(400, "INVALID_PATH", "No se puede eliminar la carpeta raíz del trabajo");
  }

  if (typeof storage.delete !== "function") {
    return NextResponse.json(
      {
        error: {
          code: "STORAGE_OP_NOT_SUPPORTED",
          message: "El proveedor de almacenamiento activo no soporta eliminar archivos",
        },
      },
      { status: 501 },
    );
  }

  try {
    await storage.delete(fullPath);
  } catch (err) {
    if ((err as { code?: string } | null)?.code === "NOT_FOUND") {
      throw notFound("El archivo o carpeta no existe");
    }
    return NextResponse.json(
      { error: { code: "STORAGE_UNAVAILABLE", message: "Nextcloud no disponible" } },
      { status: 503 },
    );
  }

  return new NextResponse(null, { status: 204 });
});

/**
 * Renombra un archivo o carpeta dentro del Work, en su mismo directorio. Mismo
 * guard que DELETE: permiso "operate" antes de tocar el proveedor (FR-005) y
 * `path` confinado a la carpeta del Work (FR-007). 409 si el nombre ya existe.
 */
export const PATCH = withApi<{ params: Promise<{ id: string }> }>(async (req, { params }) => {
  const session = await requireInternal();
  const { id } = await params;

  const { work } = await assertWorkAccess(session.user.id, id, "operate");

  if (!work.nextcloudFolderPath) {
    throw notFound("Sin carpeta de archivos configurada");
  }

  let body: { path?: unknown; newName?: unknown };
  try {
    body = await req.json();
  } catch {
    throw badRequest("Body inválido");
  }

  const newName = typeof body.newName === "string" ? body.newName.trim() : "";
  assertSafeName(newName);

  const clientPath = typeof body.path === "string" ? body.path : null;

  let storage;
  try {
    storage = await getStorageProvider(session.user.id);
  } catch (err) {
    if (err instanceof StorageIdentityMissingError) {
      throw new ApiError(424, "STORAGE_IDENTITY_MISSING", err.message, {
        linkUrl: "/settings",
      });
    }
    throw err;
  }

  if (!storage) {
    return NextResponse.json(
      { error: { code: "STORAGE_UNAVAILABLE", message: "Almacenamiento no configurado" } },
      { status: 503 },
    );
  }

  const fullPath = await resolveWorkPath(storage, work.nextcloudFolderPath, clientPath);
  if (fullPath === work.nextcloudFolderPath.replace(/\/+$/, "")) {
    throw new ApiError(400, "INVALID_PATH", "No se puede renombrar la carpeta raíz del trabajo");
  }

  try {
    const { path } = await storage.rename({ path: fullPath, newName });
    await rebaseFileShares(id, fullPath, path);
    emit({ type: "work-changed", workId: id });
    return NextResponse.json({ path: toClientPath(work.nextcloudFolderPath, path) });
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    if (code === "ALREADY_EXISTS") {
      throw new ApiError(409, "ALREADY_EXISTS", (err as Error).message);
    }
    if (code === "NOT_FOUND") {
      throw notFound("El archivo o carpeta no existe");
    }
    return NextResponse.json(
      { error: { code: "STORAGE_UNAVAILABLE", message: "Nextcloud no disponible" } },
      { status: 503 },
    );
  }
});

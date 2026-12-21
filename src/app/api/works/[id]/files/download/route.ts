import { NextResponse } from "next/server";
import { badRequest, notFound, withApi } from "@/server/api";
import { requireInternal } from "@/server/guards";
import { getStorageProvider } from "@/lib/storage";
import { assertWorkAccess, resolveWorkPath } from "@/lib/storage/access-check";
import { StorageIdentityMissingError } from "@/lib/storage/identity";
import { Readable } from "node:stream";
import { contentDisposition } from "@/lib/http/contentDisposition";

/**
 * Descarga un archivo puntual de la carpeta del trabajo (FR-002, FR-005, FR-007).
 * Con `check=1` no manda el archivo: responde 204 si se puede descargar o el
 * error, para que el visor lo muestre en vez de guardarlo como archivo.
 */
export const GET = withApi<{ params: Promise<{ id: string }> }>(async (req, { params }) => {
  const session = await requireInternal();
  const { id } = await params;
  const { work } = await assertWorkAccess(session.user.id, id, "read");

  if (!work.nextcloudFolderPath) {
    throw notFound("Sin carpeta de archivos configurada");
  }

  const { searchParams } = new URL(req.url);
  const relPath = searchParams.get("path");
  if (!relPath) throw badRequest("Falta el parámetro path");

  let storage;
  try {
    storage = await getStorageProvider(session.user.id);
  } catch (err) {
    if (err instanceof StorageIdentityMissingError) {
      return NextResponse.json(
        { error: { code: err.code, message: err.message } },
        { status: 424 },
      );
    }
    console.error("Storage provider error:", err);
    return NextResponse.json(
      { error: { code: "STORAGE_UNAVAILABLE", message: "El almacenamiento no está configurado" } },
      { status: 503 },
    );
  }

  if (!storage) {
    return NextResponse.json(
      { error: { code: "STORAGE_UNAVAILABLE", message: "Almacenamiento no configurado" } },
      { status: 503 },
    );
  }

  const fullPath = await resolveWorkPath(storage, work.nextcloudFolderPath, relPath);

  let stream;
  try {
    if (searchParams.get("check") === "1") {
      await storage.assertDownloadable(fullPath);
      return new Response(null, { status: 204 });
    }
    stream = await storage.read(fullPath);
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    if (code === "NOT_DOWNLOADABLE") {
      return NextResponse.json({ error: { code, message: (err as Error).message } }, { status: 409 });
    }
    if (code === "NOT_FOUND") {
      return NextResponse.json(
        { error: { code: "NOT_FOUND", message: "El archivo no existe o no tenés acceso en la nube" } },
        { status: 404 },
      );
    }
    throw err;
  }
  // Drive manda IDs como path: el visor pasa el nombre visible aparte.
  // Es solo el nombre visible (Drive admite "/"): se limpia en vez de rechazar.
  const fileName = (searchParams.get("name") || relPath.split("/").pop() || "archivo").replace(
    /[\\/\u0000-\u001f\u007f]/g,
    "-",
  );

  return new Response(Readable.toWeb(stream) as ReadableStream, {
    headers: {
      "Content-Disposition": contentDisposition("attachment", fileName),
      "Content-Type": "application/octet-stream",
    },
  });
});

import { NextResponse } from "next/server";
import { prisma } from "@/lib/db/client";
import { notFound, withApi } from "@/server/api";
import { requireInternal } from "@/server/guards";
import { getUserContext } from "@/server/user-context";
import { access } from "@/lib/domain/permissions";
import { getStorageProvider } from "@/lib/storage";
import { Readable } from "node:stream";
import { contentDisposition } from "@/lib/http/contentDisposition";

/** Tipos que se muestran embebidos (imágenes de la documentación); el resto se descarga. */
const INLINE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

/**
 * El SVG va con su tipo real para que `<img>` lo siga mostrando en la documentación
 * (ahí no corre scripts), pero abierto directo se descarga y sin permisos.
 */
const SVG_TYPE = "image/svg+xml";
const SVG_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox";

/** Proxy de lectura de archivos desde la mini nube. */
export const GET = withApi<{ params: Promise<{ id: string }> }>(async (_req, { params }) => {
  const session = await requireInternal();
  const { id } = await params;

  const attachment = await prisma.attachment.findUnique({
    where: { id },
    include: { work: { include: { group: { select: { publicRead: true } } } } },
  });
  if (!attachment) throw notFound();

  const ctx = await getUserContext(session.user.id);
  const level = access(ctx, {
    groupId: attachment.work.groupId,
    ownerId: attachment.work.ownerId,
    groupPublicRead: attachment.work.group?.publicRead ?? false,
  });
  if (level === "none") throw notFound();

  const storage = await getStorageProvider();
  if (!storage) {
    return NextResponse.json(
      { error: { code: "STORAGE_UNAVAILABLE", message: "Almacenamiento no configurado" } },
      { status: 404 },
    );
  }
  const stream = await storage.read(attachment.nextcloudPath);

  // El tipo guardado lo declaró quien subió el archivo: solo se usa si está en la lista.
  const mimeType = attachment.mimeType.split(";")[0].trim().toLowerCase();
  const inline = INLINE_TYPES.has(mimeType);
  const svg = mimeType === SVG_TYPE;

  return new Response(Readable.toWeb(stream) as ReadableStream, {
    headers: {
      "Content-Type": inline || svg ? mimeType : "application/octet-stream",
      "Content-Disposition": contentDisposition(inline ? "inline" : "attachment", attachment.fileName),
      "X-Content-Type-Options": "nosniff",
      ...(svg ? { "Content-Security-Policy": SVG_CSP } : {}),
    },
  });
});

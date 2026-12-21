/**
 * `FileShare.path` y `Attachment.nextcloudPath` guardan la ruta absoluta del
 * proveedor. Cuando un elemento cambia de ruta (el proyecto se renombra, se
 * archiva o cambia de carpeta o de ámbito, o se renombra un archivo desde el
 * visor) esas filas quedarían apuntando a la ruta vieja: el acceso compartido
 * dejaría de listarse y el adjunto no se podría descargar. Esto re-basa las
 * rutas del elemento y de todo lo que contiene.
 */

import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/client";

export async function rebaseStoredPaths(
  workId: string,
  fromPath: string,
  toPath: string,
  db: typeof prisma | Prisma.TransactionClient = prisma,
): Promise<void> {
  if (fromPath === toPath) return;
  const moved = (path: string) => toPath + path.slice(fromPath.length);

  const shares = await db.fileShare.findMany({
    where: { workId, OR: [{ path: fromPath }, { path: { startsWith: `${fromPath}/` } }] },
    select: { id: true, path: true },
  });
  for (const share of shares) {
    await db.fileShare.update({ where: { id: share.id }, data: { path: moved(share.path) } });
  }

  const attachments = await db.attachment.findMany({
    where: { workId, OR: [{ nextcloudPath: fromPath }, { nextcloudPath: { startsWith: `${fromPath}/` } }] },
    select: { id: true, nextcloudPath: true },
  });
  for (const a of attachments) {
    await db.attachment.update({ where: { id: a.id }, data: { nextcloudPath: moved(a.nextcloudPath) } });
  }
}

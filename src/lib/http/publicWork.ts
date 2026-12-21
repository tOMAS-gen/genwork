/** Fila de proyecto tal como sale por la API: sin la ruta interna del proveedor de archivos. */
export function toPublicWork<T extends { nextcloudFolderPath?: string | null }>(
  work: T,
): Omit<T, "nextcloudFolderPath"> {
  const copy = { ...work };
  delete copy.nextcloudFolderPath;
  return copy;
}

/** Lo mismo para un adjunto: el cliente lo pide por `id`, nunca por ruta. */
export function toPublicAttachment<T extends { nextcloudPath?: string }>(
  attachment: T,
): Omit<T, "nextcloudPath"> {
  const copy = { ...attachment };
  delete copy.nextcloudPath;
  return copy;
}

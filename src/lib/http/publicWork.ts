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

/**
 * Registro de archivado sin la ruta del paquete en el servidor. `error` también se
 * quita: es el mensaje crudo del armado y puede traer esa misma ruta.
 */
export function toPublicArchive<T extends { packagePath?: string | null; error?: string | null }>(
  archive: T,
): Omit<T, "packagePath" | "error"> {
  const copy = { ...archive };
  delete copy.packagePath;
  delete copy.error;
  return copy;
}

/**
 * Validación de las rutas y nombres que llegan del cliente a las operaciones de
 * archivos (FR-007). Funciones puras, sin I/O.
 */

const MAX_PATH_LENGTH = 4096;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const SEPARATORS = /[/\\]/;
/** Medio par suelto de UTF-16: no se puede codificar en una URL. */
const LONE_SURROGATE = /\p{Surrogate}/u;
/**
 * Marca que la librería `webdav` reserva para sus separadores al codificar rutas.
 * Va sin los `__` de los extremos: al codificar, los puede aportar el separador vecino.
 */
const RESERVED_TOKEN = "PATH_SEPARATOR_";

/** Deshace el percent-encoding, incluso repetido; un `%` suelto queda igual. */
function decodeFully(value: string): string {
  let current = value;
  for (;;) {
    const next = current.replace(/%([0-9a-f]{2})/gi, (_, hex: string) =>
      String.fromCharCode(parseInt(hex, 16)),
    );
    if (next === current) return current;
    current = next;
  }
}

function hasParentSegment(value: string): boolean {
  return value.split(SEPARATORS).some((segment) => segment.trim() === "..");
}

function hasForbiddenChars(value: string): boolean {
  return CONTROL_CHARS.test(value) || LONE_SURROGATE.test(value) || value.includes(RESERVED_TOKEN);
}

/** Ruta del proveedor (ya armada por el servidor) que se puede mandar por WebDAV. */
export function isSafeProviderPath(path: string): boolean {
  return !path.includes(RESERVED_TOKEN) && !hasParentSegment(path);
}

/** Ruta relativa a una carpeta: sin salir de ella, ni literal ni codificada. */
export function isSafeRelativePath(path: string): boolean {
  if (path.length > MAX_PATH_LENGTH) return false;
  if (hasForbiddenChars(path) || path.includes("\\")) return false;
  const decoded = decodeFully(path).trim();
  if (decoded.includes("\0") || SEPARATORS.test(decoded.charAt(0))) return false;
  return !hasParentSegment(decoded);
}

/** Nombre de un único archivo o carpeta (no una ruta). */
export function isSafeName(name: string): boolean {
  if (name.length > MAX_PATH_LENGTH) return false;
  if (hasForbiddenChars(name) || SEPARATORS.test(name)) return false;
  const decoded = decodeFully(name).trim();
  if (decoded === "" || decoded === "." || decoded.includes("\0")) return false;
  return !hasParentSegment(decoded);
}

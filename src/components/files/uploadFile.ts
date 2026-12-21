/**
 * Subida de un archivo al visor del proyecto con progreso.
 *
 * Con Google Drive el archivo va directo del navegador a Google (URL de sesión
 * que prepara el servidor), sin consumir el ancho de banda de genwork. Con
 * Nextcloud, o si la subida directa no puede arrancar, va en streaming por
 * `/api/upload-stream/{id}`.
 *
 * La subida directa reintenta los errores temporales de Google (red, 429, 5xx)
 * con una sesión nueva y desde cero. Si Google pudo haber recibido todo (5xx o
 * corte al final), antes le pregunta a la sesión si el archivo ya quedó creado,
 * para no duplicarlo.
 */

/** Reintentos de la subida directa: esperas de 1, 2 y 4 s. */
const MAX_RETRIES = 3;
const RETRY_BASE_MS = 1_000;

export class UploadAbortedError extends Error {
  constructor() {
    super("Subida cancelada");
    this.name = "UploadAbortedError";
  }
}

interface XhrResult {
  status: number;
  body: string;
  /** Bytes enviados antes de terminar (para saber si la subida llegó a arrancar). */
  sent: number;
}

/** `XMLHttpRequest` porque `fetch` no informa el progreso de subida. */
function send(
  method: string,
  url: string,
  file: File | null,
  opts: {
    contentType?: string;
    contentRange?: string;
    onProgress?: (loaded: number) => void;
    signal: AbortSignal;
  },
): Promise<XhrResult> {
  return new Promise((resolve, reject) => {
    if (opts.signal.aborted) return reject(new UploadAbortedError());
    const xhr = new XMLHttpRequest();
    let sent = 0;
    const onAbort = () => xhr.abort();
    xhr.open(method, url);
    if (opts.contentType) xhr.setRequestHeader("Content-Type", opts.contentType);
    if (opts.contentRange) xhr.setRequestHeader("Content-Range", opts.contentRange);
    xhr.upload.onprogress = (e) => {
      sent = e.loaded;
      opts.onProgress?.(e.loaded);
    };
    xhr.onload = () => {
      opts.signal.removeEventListener("abort", onAbort);
      resolve({ status: xhr.status, body: xhr.responseText, sent });
    };
    xhr.onerror = () => {
      opts.signal.removeEventListener("abort", onAbort);
      resolve({ status: 0, body: "", sent });
    };
    xhr.onabort = () => {
      opts.signal.removeEventListener("abort", onAbort);
      reject(new UploadAbortedError());
    };
    opts.signal.addEventListener("abort", onAbort);
    xhr.send(file);
  });
}

/** Espera antes del reintento `attempt`; cancelar la subida la corta. */
function backoff(attempt: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new UploadAbortedError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, RETRY_BASE_MS * 2 ** attempt);
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function errorMessage(body: string, fallback: string): string {
  try {
    const parsed = JSON.parse(body) as { error?: { code?: string; message?: string } };
    if (parsed.error?.code === "STORAGE_UNAVAILABLE") return "El almacenamiento no está configurado";
    return parsed.error?.message || fallback;
  } catch {
    return fallback;
  }
}

/** `unknown`: Google pudo haber creado el archivo, repetir la subida lo duplicaría. */
type UploadState = "done" | "incomplete" | "unknown" | "rejected";

function uploadState(res: XhrResult, size: number): UploadState {
  if (res.status >= 200 && res.status < 300) return "done";
  if (res.status >= 500) return "unknown";
  if (res.status === 0) return res.sent < size ? "incomplete" : "unknown";
  return res.status === 429 ? "incomplete" : "rejected";
}

/** Le pregunta a la sesión de Drive si el archivo quedó creado (308 = incompleta). */
async function querySession(uploadUrl: string, size: number, signal: AbortSignal): Promise<UploadState> {
  const { status } = await send("PUT", uploadUrl, null, { contentRange: `bytes */${size}`, signal });
  if (status >= 200 && status < 300) return "done";
  if (status === 308) return "incomplete";
  return status === 0 || status === 429 || status >= 500 ? "unknown" : "rejected";
}

async function viaProxy(
  workId: string,
  file: File,
  path: string,
  onProgress: (loaded: number) => void,
  signal: AbortSignal,
): Promise<void> {
  const qs = new URLSearchParams({ name: file.name });
  if (path) qs.set("path", path);
  const res = await send("POST", `/api/upload-stream/${workId}?${qs}`, file, {
    contentType: "application/octet-stream",
    onProgress,
    signal,
  });
  if (res.status < 200 || res.status >= 300) {
    throw new Error(
      res.status === 0
        ? "Se cortó la conexión durante la subida"
        : errorMessage(res.body, "No se pudo subir el archivo"),
    );
  }
}

export async function uploadWorkFile(
  workId: string,
  file: File,
  path: string,
  opts: { onProgress: (loaded: number) => void; signal: AbortSignal },
): Promise<void> {
  // Tope único de reintentos: lo comparten las subidas y las consultas de estado.
  let attempt = 0;
  let started = false;
  for (;;) {
    const sessionRes = await fetch(`/api/works/${workId}/files/upload/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path, name: file.name, size: file.size, mimeType: file.type || null }),
      signal: opts.signal,
    }).catch(() => {
      if (opts.signal.aborted) throw new UploadAbortedError();
      return null;
    });
    if (!sessionRes) {
      if (attempt >= MAX_RETRIES) throw new Error("Se cortó la conexión durante la subida");
      await backoff(attempt++, opts.signal);
      continue;
    }
    if (!sessionRes.ok) {
      throw new Error(errorMessage(await sessionRes.text(), "No se pudo preparar la subida"));
    }
    const session = (await sessionRes.json()) as { mode: "direct"; uploadUrl: string } | { mode: "proxy" };

    if (session.mode === "proxy") {
      return viaProxy(workId, file, path, opts.onProgress, opts.signal);
    }

    const res = await send("PUT", session.uploadUrl, file, opts);
    if (res.status === 0 && res.sent === 0 && !started) {
      // La subida directa no llegó a arrancar (red o CORS bloqueado): se reintenta
      // por genwork para no dejar al usuario sin subir.
      opts.onProgress(0);
      return viaProxy(workId, file, path, opts.onProgress, opts.signal);
    }
    started = true;

    let state = uploadState(res, file.size);
    let restart = false;
    while (!restart && (state === "incomplete" || state === "unknown") && attempt < MAX_RETRIES) {
      await backoff(attempt++, opts.signal);
      if (state === "unknown") state = await querySession(session.uploadUrl, file.size, opts.signal);
      restart = state === "incomplete";
    }
    if (state === "done") break;
    if (restart) {
      opts.onProgress(0);
      continue;
    }
    throw new Error(
      res.status === 0
        ? "Se cortó la conexión durante la subida"
        : errorMessage(res.body, `Google Drive rechazó la subida (HTTP ${res.status})`),
    );
  }
  // Aviso a los demás clientes; si falla, el archivo ya está subido igual.
  await fetch(`/api/works/${workId}/files/upload/complete`, { method: "POST" }).catch(() => undefined);
}

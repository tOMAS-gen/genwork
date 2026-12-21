/**
 * Descarga de un archivo del visor. Un `<a download>` directo guarda como archivo
 * lo que responda el servidor, también un error: por eso primero se consulta
 * (`check=1`) y solo si se puede descargar se le pasa la URL al navegador, que
 * baja en streaming sin cargar el archivo en memoria.
 */
export async function downloadWorkFile(
  workId: string,
  file: { path: string; name: string },
): Promise<void> {
  // El nombre va aparte: en Drive el `path` es un ID, no sirve como nombre.
  const url = `/api/works/${workId}/files/download?path=${encodeURIComponent(file.path)}&name=${encodeURIComponent(file.name)}`;

  const res = await fetch(`${url}&check=1`).catch(() => {
    throw new Error("Se cortó la conexión con el servidor");
  });
  if (res.status !== 204) {
    const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
    const message = body?.error?.message ?? `Error del servidor (HTTP ${res.status})`;
    // Mismo formato que `api()`: el visor reconoce así el 424 de cuenta sin vincular.
    throw Object.assign(new Error(message), { status: res.status, body });
  }

  const a = document.createElement("a");
  a.href = url;
  a.download = file.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

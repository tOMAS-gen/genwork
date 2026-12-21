/**
 * Base de Nextcloud para el navegador. La URL de conexión (`NEXTCLOUD_URL`)
 * puede ser la interna de Docker (`http://nextcloud`): le sirve a la app pero
 * no a quien abre un link. Prioridad:
 *
 * 1. `NEXTCLOUD_PUBLIC_URL`.
 * 2. `https://NEXTCLOUD_HOST`, solo si se está usando el Nextcloud de
 *    `NEXTCLOUD_URL`: uno externo cargado en el panel tiene su propia URL.
 * 3. La URL de conexión.
 */
export function nextcloudPublicUrl(
  connectionUrl: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const clean = (url: string) => url.trim().replace(/\/+$/, "");
  const connection = clean(connectionUrl);
  if (env.NEXTCLOUD_PUBLIC_URL?.trim()) return clean(env.NEXTCLOUD_PUBLIC_URL);
  const bundled = !!env.NEXTCLOUD_URL && connection === clean(env.NEXTCLOUD_URL);
  return bundled && env.NEXTCLOUD_HOST ? `https://${clean(env.NEXTCLOUD_HOST)}` : connection;
}

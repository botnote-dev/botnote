export const DEFAULT_LOCAL_URL = "http://127.0.0.1:4280";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * The address a client on the daemon's own machine connects to. A page loaded
 * over loopback shows the daemon's real port; behind a proxy or a public host
 * name the browser cannot see it, so the documented default stands.
 */
export function localDaemonUrl(location: Pick<Location, "protocol" | "hostname" | "port">): string {
  if (!LOOPBACK_HOSTS.has(location.hostname)) return DEFAULT_LOCAL_URL;
  const port = location.port ? `:${location.port}` : "";
  return `${location.protocol}//127.0.0.1${port}`;
}

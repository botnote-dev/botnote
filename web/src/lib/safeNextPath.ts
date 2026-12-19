/**
 * Where to go after sign-in. `next` comes from the query string, which anyone
 * can put in a link, so only a path on this site is followed: one leading "/"
 * that is not followed by "/" or "\" (a browser reads both "//host" and
 * "/\host" as another site), and no control characters (it drops tabs and
 * line breaks before parsing, which would turn "/<tab>/host" into "//host").
 * Anything else lands on the home page.
 */
export function safeNextPath(
  next: string | null | undefined,
  origin: string = window.location.origin
): string {
  if (!next || !/^\/(?![/\\])/.test(next) || /[\u0000-\u001f\u007f]/.test(next)) return "/";
  try {
    if (new URL(next, origin).origin !== origin) return "/";
  } catch {
    return "/";
  }
  return next;
}

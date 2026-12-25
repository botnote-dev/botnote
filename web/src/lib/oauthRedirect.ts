/**
 * Where an app's redirect URI leads, in words a person can judge. It is the
 * one thing about a connection request the app cannot make up: the approval
 * is delivered there and nowhere else.
 */
export interface RedirectTarget {
  kind: "site" | "this-computer" | "app";
  label: string;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const LONGEST_HOST_SHOWN = 48;

// Whose a host name is stands at its end. A long one is cut from the front,
// so that what it opens with cannot push the end out of sight.
export function shownHost(host: string): string {
  return host.length > LONGEST_HOST_SHOWN ? `…${host.slice(1 - LONGEST_HOST_SHOWN)}` : host;
}

export function redirectTarget(uri: string): RedirectTarget {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return { kind: "app", label: uri };
  }
  if (url.protocol === "https:" || url.protocol === "http:") {
    if (LOOPBACK_HOSTS.has(url.hostname)) {
      return { kind: "this-computer", label: `an app on this computer (${url.host})` };
    }
    return { kind: "site", label: shownHost(url.host) };
  }
  // The whole address, less what the app adds for itself: with a scheme of
  // its own, any part of it may be what decides where the answer ends up.
  return { kind: "app", label: `an app on this device (${uri.split(/[?#]/)[0]})` };
}

// Schemes that run or show content in this page's place instead of handing
// the answer to an app. The server refuses to register these and more; this
// is a second refusal at the last step before the browser is sent away.
const NEVER_FOLLOWED = new Set([
  "javascript:",
  "data:",
  "vbscript:",
  "blob:",
  "file:",
  "filesystem:",
  "about:",
  "view-source:"
]);

export function canFollow(uri: string): boolean {
  try {
    return !NEVER_FOLLOWED.has(new URL(uri).protocol);
  } catch {
    return false;
  }
}

import { isIP, isIPv6 } from "node:net";
import type { FastifyRequest } from "fastify";

/**
 * Who the daemon trusts without a credential, and whose forwarded headers it
 * believes. Resolved once from the environment at boot; tests pass it in.
 *
 *   BOTNOTE_REQUIRE_AUTH   "1" enforce, "0" disable. Unset: enforce when
 *                          BOTNOTE_PASSWORD is set or BOTNOTE_PUBLIC_URL names
 *                          a host other than this machine. Whatever this says,
 *                          auth is enforced once the first account exists.
 *   BOTNOTE_TRUST_LOCALHOST "0" to make loopback callers present a credential
 *                          too. Default "1": a direct connection from the daemon
 *                          host needs no token, which keeps the local install
 *                          zero-config. The default turns to "0" when
 *                          BOTNOTE_PUBLIC_URL names another host: there a
 *                          loopback peer is usually a reverse proxy, and one
 *                          that adds no forwarded header would hand every
 *                          visitor the owner's access. Trust also needs a Host
 *                          header that names this machine, so a page that
 *                          rebinds its own domain to 127.0.0.1 gets none.
 *   BOTNOTE_TRUST_PROXY    Comma list of peers whose cf-connecting-ip /
 *                          x-forwarded-for headers are honoured: "loopback",
 *                          an IPv4/IPv6 address, or an IPv4 CIDR. Default
 *                          "loopback" (cloudflared / nginx / caddy on the same
 *                          host). Headers from any other peer are ignored, so a
 *                          LAN client cannot forge its way past rate limiting.
 *   BOTNOTE_CLIENT_IP_HEADER Which header from a trusted proxy names the client:
 *                          "x-forwarded-for" (Caddy, Traefik, nginx: the
 *                          rightmost entry, the one the proxy itself wrote) or
 *                          "cf-connecting-ip" (Cloudflare in front). A proxy
 *                          that is not Cloudflare passes a client-supplied
 *                          cf-connecting-ip straight through, so naming the
 *                          header is what stops a caller from picking its own
 *                          rate-limit bucket. Unset: cf-connecting-ip, then
 *                          x-forwarded-for (cloudflared on loopback). Of the
 *                          x-forwarded-for entries only the rightmost one that
 *                          is not itself a trusted proxy counts: everything to
 *                          its left is whatever the client chose to send.
 */
export interface AuthConfig {
  required: boolean;
  trustLocalhost: boolean;
  trustedProxies: string[];
  clientIpHeader?: ClientIpHeader;
  /** Loopback host names, besides localhost / 127.0.0.1 / [::1], that a
   *  trusted local request may carry in its Host header. */
  localHosts?: string[];
}

export type ClientIpHeader = "auto" | "x-forwarded-for" | "cf-connecting-ip";

const CLIENT_IP_HEADERS: ClientIpHeader[] = ["auto", "x-forwarded-for", "cf-connecting-ip"];

export type RequestOrigin = "local" | "proxied" | "direct";

export function authConfigFromEnv(env: NodeJS.ProcessEnv = process.env): AuthConfig {
  // Compose passes unset variables through as empty strings.
  const flag = env.BOTNOTE_REQUIRE_AUTH?.trim() || undefined;
  const required =
    flag === undefined ? Boolean(env.BOTNOTE_PASSWORD) || hasPublicUrl(env) : flag === "1";
  const publicHost = publicUrlHostname(env);
  const publicIsLoopback = publicHost !== null && isLoopbackHost(publicHost);
  const trustFlag = env.BOTNOTE_TRUST_LOCALHOST?.trim().toLowerCase() || undefined;
  const trustLocalhost =
    trustFlag === undefined
      ? publicHost === null || publicIsLoopback
      : trustFlag !== "0" && trustFlag !== "false";
  return {
    required,
    trustLocalhost,
    trustedProxies: parseTrustedProxies(env.BOTNOTE_TRUST_PROXY),
    clientIpHeader: parseClientIpHeader(env.BOTNOTE_CLIENT_IP_HEADER),
    localHosts: publicIsLoopback ? [stripBrackets(publicHost)] : []
  };
}

export function parseClientIpHeader(raw: string | undefined): ClientIpHeader {
  const v = raw?.trim().toLowerCase();
  if (!v) return "auto";
  if (!CLIENT_IP_HEADERS.includes(v as ClientIpHeader)) {
    throw new Error(
      `BOTNOTE_CLIENT_IP_HEADER must be one of ${CLIENT_IP_HEADERS.join(", ")}: ${raw}`
    );
  }
  return v as ClientIpHeader;
}

function stripBrackets(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, "").toLowerCase();
}

export function isLoopbackHost(hostname: string): boolean {
  const h = stripBrackets(hostname);
  // Only an address literal: "127.example.com" is a name anyone can register.
  return h === "localhost" || h.endsWith(".localhost") || (isIP(h) !== 0 && isLoopback(h));
}

function publicUrlHostname(env: NodeJS.ProcessEnv): string | null {
  const publicUrl = env.BOTNOTE_PUBLIC_URL?.trim();
  if (!publicUrl) return null;
  try {
    return new URL(publicUrl).hostname || null;
  } catch {
    return null;
  }
}

/**
 * A daemon told it is reachable at a public URL enforces auth without being
 * asked: a deployment must not be one forgotten variable away from serving
 * every task and memory to anyone. With no account yet, the only thing such a
 * daemon offers a stranger is the first-run setup page.
 */
function hasPublicUrl(env: NodeJS.ProcessEnv): boolean {
  const host = publicUrlHostname(env);
  return host !== null && !isLoopbackHost(host);
}

/** The session cookie is Secure whenever the browser reaches the daemon over
 *  https: by the configured public URL, else by how this request arrived. */
export function sessionCookieSecure(
  requestProtocol: string,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const publicUrl = env.BOTNOTE_PUBLIC_URL?.trim();
  if (publicUrl) return publicUrl.toLowerCase().startsWith("https://");
  return requestProtocol === "https";
}

export function parseTrustedProxies(raw: string | undefined): string[] {
  if (raw === undefined) return ["loopback"];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function normalizeAddress(addr: string | undefined): string {
  if (!addr) return "";
  return addr.startsWith("::ffff:") ? addr.slice("::ffff:".length) : addr;
}

export function isLoopback(addr: string | undefined): boolean {
  const a = normalizeAddress(addr);
  return a === "::1" || a.startsWith("127.");
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const v = Number(p);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n;
}

function matchesCidr(addr: string, cidr: string): boolean {
  const [base, bitsRaw] = cidr.split("/");
  const bits = Number(bitsRaw);
  const a = ipv4ToInt(addr);
  const b = ipv4ToInt(base ?? "");
  if (a === null || b === null || !Number.isInteger(bits) || bits < 0 || bits > 32) return false;
  if (bits === 0) return true;
  const mask = (0xffffffff << (32 - bits)) >>> 0;
  return ((a & mask) >>> 0) === ((b & mask) >>> 0);
}

export function isTrustedProxy(addr: string | undefined, trustedProxies: string[]): boolean {
  const a = normalizeAddress(addr);
  if (!a) return false;
  for (const rule of trustedProxies) {
    if (rule === "loopback") {
      if (isLoopback(a)) return true;
    } else if (rule.includes("/")) {
      if (matchesCidr(a, rule)) return true;
    } else if (normalizeAddress(rule) === a) {
      return true;
    }
  }
  return false;
}

type HeaderBag = Pick<FastifyRequest, "headers"> & {
  socket?: { remoteAddress?: string };
  ip?: string;
};

function socketAddress(req: HeaderBag): string {
  return normalizeAddress(req.socket?.remoteAddress ?? req.ip);
}

export function hasForwardedHeaders(req: Pick<FastifyRequest, "headers">): boolean {
  return Boolean(req.headers["cf-connecting-ip"] || req.headers["x-forwarded-for"]);
}

/** The address rate limiting keys on. Forwarded headers count only when the
 *  TCP peer is a trusted proxy; otherwise the peer itself is the client. */
export function clientIp(req: HeaderBag, cfg: AuthConfig): string {
  const peer = socketAddress(req);
  if (!isTrustedProxy(peer, cfg.trustedProxies)) return peer || "unknown";
  const mode = cfg.clientIpHeader ?? "auto";
  const cf = req.headers["cf-connecting-ip"];
  if (mode !== "x-forwarded-for" && typeof cf === "string" && cf) return cf;
  const xff = req.headers["x-forwarded-for"];
  if (mode !== "cf-connecting-ip" && typeof xff === "string" && xff) {
    const hop = forwardedClient(xff, cfg.trustedProxies);
    if (hop) return hop;
  }
  return peer || "unknown";
}

/**
 * What a limit on an unauthenticated endpoint counts per: the address itself
 * for IPv4, its /64 for IPv6. One IPv6 subscriber holds a whole /64 and can
 * send every request from a new address in it, so counting full addresses
 * would not limit them at all.
 */
export function addressGroup(addr: string): string {
  const a = addr.toLowerCase().split("%", 1)[0]!;
  if (!isIPv6(a)) return a;
  const groups = ipv6Groups(a);
  // An IPv4 address written as IPv6 (::ffff:a.b.c.d, in any spelling) counts
  // as that IPv4 address.
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    return [groups[6]! >> 8, groups[6]! & 255, groups[7]! >> 8, groups[7]! & 255].join(".");
  }
  return `${groups
    .slice(0, 4)
    .map((g) => g.toString(16))
    .join(":")}::/64`;
}

/** The eight 16-bit groups of a valid IPv6 address. */
function ipv6Groups(a: string): number[] {
  const parse = (part: string | undefined): number[] =>
    (part ? part.split(":") : []).flatMap((g) => {
      if (!g.includes(".")) return [parseInt(g, 16)];
      const b = g.split(".").map(Number);
      return [(b[0]! << 8) | b[1]!, (b[2]! << 8) | b[3]!];
    });
  const [head, tail] = a.split("::");
  const front = parse(head);
  const back = parse(tail);
  return [...front, ...Array<number>(8 - front.length - back.length).fill(0), ...back];
}

/**
 * Each proxy appends the address it received the request from, so only the
 * tail of x-forwarded-for was written by proxies we trust. The client is the
 * rightmost entry that is not one of them; entries further left are whatever
 * the client sent and would let it pick its own rate-limit bucket.
 */
function forwardedClient(xff: string, trustedProxies: string[]): string | undefined {
  const hops = xff.split(",").map((h) => h.trim()).filter(Boolean);
  for (let i = hops.length - 1; i >= 0; i--) {
    if (!isTrustedProxy(hops[i], trustedProxies)) return hops[i];
  }
  return hops[0];
}

const LOCAL_HOSTS = ["localhost", "127.0.0.1", "::1"];

/** Host header without its port, lower-cased, IPv6 brackets removed. */
function hostHeaderName(req: HeaderBag): string | null {
  const raw = req.headers.host;
  if (typeof raw !== "string") return null;
  const host = raw.trim().toLowerCase();
  const m = /^(\[[0-9a-f:.]+\]|[^:\[\]]+)(?::\d{1,5})?$/.exec(host);
  return m ? stripBrackets(m[1]!) : null;
}

/**
 * A loopback peer alone does not prove the caller meant this machine: a page
 * on attacker.example can point its own name at 127.0.0.1 and have the
 * visitor's browser connect from loopback (DNS rebinding), and a reverse
 * proxy on this host relays strangers the same way. Both carry the outside
 * name in Host, which a browser never lets a page set. The raw header is read
 * on purpose: x-forwarded-host is one a page can send.
 */
function namesThisMachine(req: HeaderBag, cfg: AuthConfig): boolean {
  const name = hostHeaderName(req);
  if (!name) return false;
  return LOCAL_HOSTS.includes(name) || (cfg.localHosts ?? []).includes(name);
}

/**
 * local   — the TCP peer is loopback, nothing says a proxy forwarded it, and
 *           the Host header names this machine.
 * proxied — the TCP peer is a trusted proxy and forwarded headers are present.
 * direct  — anything else: a LAN or public client talking to the port itself,
 *           or a loopback peer that asked for some other host.
 */
export function requestOrigin(req: HeaderBag, cfg: AuthConfig): RequestOrigin {
  const peer = socketAddress(req);
  const forwarded = hasForwardedHeaders(req);
  if (forwarded && isTrustedProxy(peer, cfg.trustedProxies)) return "proxied";
  if (!forwarded && isLoopback(peer) && namesThisMachine(req, cfg)) return "local";
  return "direct";
}

export function isTrustedWithoutCredential(req: HeaderBag, cfg: AuthConfig): boolean {
  return cfg.trustLocalhost && requestOrigin(req, cfg) === "local";
}

export function describeAuthConfig(cfg: AuthConfig): string {
  if (!cfg.required) return "auth: not enforced until the first account is created (set BOTNOTE_REQUIRE_AUTH=1 to enforce now)";
  const local = cfg.trustLocalhost ? "loopback trusted without credential" : "loopback requires credential";
  return `auth: required for /v1/* and /mcp (cookie or bearer); ${local}; trusted proxies: ${cfg.trustedProxies.join(", ") || "none"}; client ip from: ${cfg.clientIpHeader ?? "auto"}`;
}

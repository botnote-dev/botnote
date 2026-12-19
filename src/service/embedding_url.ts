import { lookup as dnsLookup } from "node:dns/promises";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { Agent, fetch as undiciFetch } from "undici";

/**
 * Where the embedding worker may send text. A custom base URL is typed into
 * settings, and every note and task body is posted to it, so it must not be
 * able to name the daemon's own host, its private network or a cloud metadata
 * endpoint unless the operator opted in.
 */

export type ResolveHost = (hostname: string) => Promise<string[]>;

export interface EmbeddingUrlPolicy {
  /** Operator opt-in (BOTNOTE_ALLOW_PRIVATE_EMBEDDING_URL) for a local model server. */
  allowPrivate: boolean;
  resolve: ResolveHost;
}

export const systemResolve: ResolveHost = async (hostname) =>
  (await dnsLookup(hostname, { all: true })).map((entry) => entry.address);

function notAllowed(message: string): Error {
  const err = new Error(message) as Error & { statusCode: number; code: string };
  err.statusCode = 400;
  err.code = "embedding_url_not_allowed";
  return err;
}

const OPT_IN_HINT =
  "Set BOTNOTE_ALLOW_PRIVATE_EMBEDDING_URL=1 on the server to allow a private or local embedding endpoint.";

const BLOCKED_V4: ReadonlyArray<readonly [string, number]> = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4]
];

const BLOCKED_V6: ReadonlyArray<readonly [string, number]> = [
  // Unspecified, loopback and the deprecated IPv4-compatible block.
  ["::", 96],
  ["64:ff9b:1::", 48],
  ["100::", 64],
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["fc00::", 7],
  ["fe80::", 10],
  ["fec0::", 10],
  ["ff00::", 8]
];

// Prefixes that carry an IPv4 address in their last 32 bits: IPv4-mapped and
// NAT64. The embedded address is what the packet reaches.
const V4_EMBEDDING_PREFIXES = ["::ffff:", "64:ff9b::"];

function buildBlockList(): BlockList {
  const list = new BlockList();
  for (const [network, prefix] of BLOCKED_V4) {
    list.addSubnet(network, prefix, "ipv4");
    const [a, b, c, d] = network.split(".").map(Number) as [number, number, number, number];
    const tail = `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
    for (const v6Prefix of V4_EMBEDDING_PREFIXES) {
      list.addSubnet(`${v6Prefix}${tail}`, 96 + prefix, "ipv6");
    }
  }
  for (const [network, prefix] of BLOCKED_V6) list.addSubnet(network, prefix, "ipv6");
  return list;
}

const BLOCKED = buildBlockList();

/** Loopback, private, link-local, multicast and reserved addresses. Anything unparseable counts. */
export function isBlockedAddress(address: string): boolean {
  const zone = address.indexOf("%");
  const bare = zone >= 0 ? address.slice(0, zone) : address;
  const family = isIP(bare);
  if (family === 0) return true;
  return BLOCKED.check(bare, family === 6 ? "ipv6" : "ipv4");
}

function hostOf(url: URL): string {
  const host = url.hostname.toLowerCase();
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

/** Scheme and shape checks that need no network. */
export function parseEmbeddingBaseUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw notAllowed("Base URL is not a valid URL.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw notAllowed("Base URL must start with http:// or https://.");
  }
  if (url.username || url.password) {
    throw notAllowed("Base URL must not contain a username or password. Use the API key field.");
  }
  return url;
}

/** Refuses a host that is itself a blocked address, or a loopback name. */
function assertHostAllowed(url: URL): void {
  const host = hostOf(url);
  const blocked =
    isIP(host) !== 0
      ? isBlockedAddress(host)
      : host === "localhost" || host.endsWith(".localhost");
  if (blocked) {
    throw notAllowed(`Base URL host ${host} is a private, loopback or reserved address. ${OPT_IN_HINT}`);
  }
}

function assertResolvedAllowed(host: string, addresses: string[]): void {
  const blocked = addresses.find(isBlockedAddress);
  if (blocked) {
    throw notAllowed(
      `Base URL host ${host} resolves to ${blocked}, a private, loopback or reserved address. ${OPT_IN_HINT}`
    );
  }
}

/**
 * Validate a base URL before it is saved or used. A name that does not resolve
 * right now is let through: every request resolves it again behind the same
 * check, so nothing is sent until it passes.
 */
export async function assertEmbeddingBaseUrl(raw: string, policy: EmbeddingUrlPolicy): Promise<void> {
  const url = parseEmbeddingBaseUrl(raw);
  if (policy.allowPrivate) return;
  assertHostAllowed(url);
  const host = hostOf(url);
  if (isIP(host) !== 0) return;
  let addresses: string[];
  try {
    addresses = await policy.resolve(host);
  } catch {
    return;
  }
  assertResolvedAllowed(host, addresses);
}

/**
 * The resolver the connection itself uses, so the address that was checked is
 * the address that is dialled: a name cannot pass the check and then resolve
 * somewhere else for the request.
 */
function guardedLookup(policy: EmbeddingUrlPolicy): LookupFunction {
  return (hostname, options, callback) => {
    policy.resolve(hostname).then(
      (addresses) => {
        try {
          if (addresses.length === 0) throw new Error(`${hostname} did not resolve to any address`);
          if (!policy.allowPrivate) assertResolvedAllowed(hostname, addresses);
        } catch (err) {
          callback(err as NodeJS.ErrnoException, "", 0);
          return;
        }
        const entries = addresses.map((address) => ({ address, family: isIP(address) }));
        if (options.all) callback(null, entries);
        else callback(null, entries[0]!.address, entries[0]!.family);
      },
      (err: NodeJS.ErrnoException) => callback(err, "", 0)
    );
  };
}

export interface EmbeddingTransport {
  /** Shaped like the fetch the OpenAI client accepts. */
  fetch: (input: unknown, init?: Record<string, unknown>) => Promise<unknown>;
  close(): Promise<void>;
}

function targetOf(input: unknown): URL {
  if (input instanceof URL) return input;
  if (typeof input === "string") return new URL(input);
  return new URL((input as { url: string }).url);
}

function headersOf(raw: unknown, stripAuthorization: boolean): Record<string, string> {
  const headers: Record<string, string> = {};
  const entries =
    raw == null
      ? []
      : typeof (raw as Headers).forEach === "function" && !Array.isArray(raw)
        ? [...(raw as Headers).entries()]
        : Array.isArray(raw)
          ? (raw as Array<[string, string]>)
          : Object.entries(raw as Record<string, string | null | undefined>);
  for (const [name, value] of entries) {
    if (value == null) continue;
    if (stripAuthorization && name.toLowerCase() === "authorization") continue;
    headers[name] = String(value);
  }
  return headers;
}

/**
 * HTTP for embedding calls. Redirects are an error, since a redirect would
 * carry the request (and its API key) to a host nobody approved, and names
 * are resolved through the guarded lookup above. A keyless endpoint (Ollama,
 * vLLM, TEI) gets no Authorization header at all rather than the placeholder
 * key the OpenAI client insists on.
 */
export function createEmbeddingTransport(
  policy: EmbeddingUrlPolicy,
  opts: { stripAuthorization?: boolean } = {}
): EmbeddingTransport {
  const dispatcher = new Agent({ connect: { lookup: guardedLookup(policy) } });
  const strip = opts.stripAuthorization ?? false;
  return {
    fetch: async (input, init = {}) => {
      const url = targetOf(input);
      if (!policy.allowPrivate) assertHostAllowed(url);
      return undiciFetch(url, {
        method: init.method as string,
        headers: headersOf(init.headers, strip),
        body: init.body as string,
        signal: init.signal as AbortSignal,
        redirect: "error",
        dispatcher
      });
    },
    close: () => dispatcher.close()
  };
}

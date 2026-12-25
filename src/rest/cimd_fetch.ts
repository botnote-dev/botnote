import { Resolver } from "node:dns/promises";
import type { ClientRequest, IncomingMessage } from "node:http";
import https from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import {
  ClientMetadataError,
  clientIdUrl,
  type ClientMetadataFetcher
} from "../service/cimd.js";

/**
 * Fetches a client's metadata document. The URL comes from whoever sent a
 * person to the consent page, so this is a request the server makes on a
 * stranger's word. It may only reach the public internet: the name is
 * resolved once, every address it resolves to must be a public one, and the
 * connection is made to the addresses that were checked, never to the name
 * again.
 */

export const METADATA_TIMEOUT_MS = 5_000;
export const METADATA_MAX_BYTES = 10 * 1024;
export const METADATA_MIN_TTL_SECONDS = 5 * 60;
export const METADATA_MAX_TTL_SECONDS = 24 * 60 * 60;
// Once one kind of address (IPv4 or IPv6) is known, the other kind gets this
// much longer. Some DNS servers never answer one of the two questions, and
// waiting that out would use up the whole time limit.
const OTHER_FAMILY_GRACE_MS = 500;

export interface ResolvedAddress {
  address: string;
  family: number;
}

export interface FetcherOptions {
  /** Name resolution. Default: this machine's DNS servers. */
  resolve?: (hostname: string, signal: AbortSignal) => Promise<ResolvedAddress[]>;
  /** Which addresses may be connected to. Default: public ones only. */
  allowAddress?: (address: string) => boolean;
  /** Extra certificate authorities, for a test server. */
  ca?: string | Buffer;
  timeoutMs?: number;
  maxBytes?: number;
}

// ----- which addresses are public -----

const NOT_PUBLIC_V4 = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  // Azure's platform address: public by its number, inside by what answers.
  ["168.63.129.16", 32],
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
] as const) {
  NOT_PUBLIC_V4.addSubnet(network, prefix, "ipv4");
}
// Everything routable on the internet is in 2000::/3. What is not (loopback,
// unique local, link local, multicast, the unspecified address) is refused by
// not being in it. These are the parts of it that are not public either.
const GLOBAL_UNICAST = new BlockList();
GLOBAL_UNICAST.addSubnet("2000::", 3, "ipv6");
const NOT_PUBLIC_V6 = new BlockList();
for (const [network, prefix] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20]
] as const) {
  NOT_PUBLIC_V6.addSubnet(network, prefix, "ipv6");
}

/** The eight 16-bit groups of an IPv6 address, or null. */
function groups(address: string): number[] | null {
  let host: string;
  try {
    host = new URL(`http://[${address}]/`).hostname.slice(1, -1);
  } catch {
    return null;
  }
  const [head, tail] = host.split("::") as [string, string | undefined];
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const gap = tail === undefined ? [] : Array<string>(8 - left.length - right.length).fill("0");
  const all = [...left, ...gap, ...right].map((group) => parseInt(group, 16));
  return all.length === 8 && all.every((group) => group >= 0 && group <= 0xffff) ? all : null;
}

/** Whether an IP address is one on the public internet. */
export function isPublicAddress(address: string): boolean {
  const bare = address.startsWith("[") && address.endsWith("]") ? address.slice(1, -1) : address;
  const family = isIP(bare);
  if (family === 4) return !NOT_PUBLIC_V4.check(bare, "ipv4");
  if (family !== 6) return false;
  const g = groups(bare);
  if (!g) return false;
  // Two forms lead to the IPv4 address in their last 32 bits: the mapped one
  // (::ffff:a.b.c.d), and 64:ff9b::/96, which a network without IPv4 uses to
  // reach IPv4 hosts. Each is as public as the address inside it.
  const mapped = g.slice(0, 5).every((group) => group === 0) && g[5] === 0xffff;
  const translated = g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((group) => group === 0);
  if (mapped || translated) {
    return isPublicAddress(`${g[6]! >> 8}.${g[6]! & 0xff}.${g[7]! >> 8}.${g[7]! & 0xff}`);
  }
  return GLOBAL_UNICAST.check(bare, "ipv6") && !NOT_PUBLIC_V6.check(bare, "ipv6");
}

/**
 * Name resolution by asking DNS servers directly (this machine's, unless
 * `servers` names others) instead of going through getaddrinfo: that call
 * cannot be given a time limit or abandoned, and it runs on the thread pool
 * the database driver's own lookups wait on, so a name that is slow to
 * resolve would hold those up.
 */
export function dnsResolve(servers?: string[]): NonNullable<FetcherOptions["resolve"]> {
  return async (hostname, signal) => {
    const resolver = new Resolver({ timeout: 2_000, tries: 2 });
    if (servers) resolver.setServers(servers);
    const abandon = () => resolver.cancel();
    signal.addEventListener("abort", abandon, { once: true });
    const found: ResolvedAddress[] = [];
    let grace: NodeJS.Timeout | undefined;
    let startGrace = () => {};
    const graceOver = new Promise<void>((over) => {
      startGrace = () => {
        grace ??= setTimeout(over, OTHER_FAMILY_GRACE_MS);
      };
    });
    const ask = (family: 4 | 6) =>
      (family === 4 ? resolver.resolve4(hostname) : resolver.resolve6(hostname)).then(
        (addresses) => {
          found.push(...addresses.map((address) => ({ address, family })));
          if (addresses.length > 0) startGrace();
        },
        () => {}
      );
    try {
      await Promise.race([Promise.all([ask(4), ask(6)]), graceOver]);
      if (found.length === 0) throw new Error("no address found");
      return found.sort((a, b) => a.family - b.family);
    } finally {
      clearTimeout(grace);
      signal.removeEventListener("abort", abandon);
      resolver.cancel();
    }
  };
}

// ----- fetching -----

/** How long a response may be reused, from its Cache-Control header. */
export function ttlFromCacheControl(header: string | undefined): number {
  const directives = (header ?? "").toLowerCase().split(",").map((d) => d.trim());
  if (directives.includes("no-store") || directives.includes("no-cache")) return METADATA_MIN_TTL_SECONDS;
  for (const directive of directives) {
    const match = /^max-age=(\d{1,12})$/.exec(directive);
    if (match) {
      return Math.min(METADATA_MAX_TTL_SECONDS, Math.max(METADATA_MIN_TTL_SECONDS, Number(match[1])));
    }
  }
  return METADATA_MIN_TTL_SECONDS;
}

const LATE = "it did not answer in time";

interface RawResponse {
  body: string;
  cacheControl: string | undefined;
}

/**
 * A lookup for one connection: whatever name it asks to resolve, it gets the
 * addresses that were checked. The name is still what the certificate is
 * verified against.
 *
 * It answers on a later tick, as dns.lookup does. Node starts connecting from
 * inside the callback, and a connection that fails at once (no route to an
 * IPv6 address, port 0) would otherwise fail before the request listens for
 * errors, which ends the process.
 */
export function pinnedLookup(addresses: ResolvedAddress[]): LookupFunction {
  return (_hostname, lookupOptions, callback) => {
    process.nextTick(() => {
      if (lookupOptions.all) callback(null, addresses);
      else callback(null, addresses[0]!.address, addresses[0]!.family);
    });
  };
}

function get(
  url: URL,
  addresses: ResolvedAddress[],
  options: { signal: AbortSignal; maxBytes: number; ca?: string | Buffer }
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let answering = false;
    let req: ClientRequest | undefined;
    // Every ending goes through here, so the connection is always closed and
    // nothing a server does later can change the outcome.
    const finish = (outcome: RawResponse | string) => {
      if (settled) return;
      settled = true;
      options.signal.removeEventListener("abort", late);
      req?.destroy();
      if (typeof outcome === "string") reject(new ClientMetadataError(outcome));
      else resolve(outcome);
    };
    const late = () => finish(LATE);

    const answered = (res: IncomingMessage) => {
      answering = true;
      const status = res.statusCode ?? 0;
      if (status !== 200) {
        // A redirect is not followed: where it leads was not checked.
        finish(status >= 300 && status < 400 ? "it answered with a redirect" : `it answered with status ${status}`);
        return;
      }
      if (Number(res.headers["content-length"]) > options.maxBytes) {
        finish("the document is too large");
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > options.maxBytes) finish("the document is too large");
        else chunks.push(chunk);
      });
      res.on("end", () => {
        const header = res.headers["cache-control"];
        finish({
          body: Buffer.concat(chunks).toString("utf8"),
          cacheControl: Array.isArray(header) ? header.join(",") : header
        });
      });
      res.on("error", () => finish("the connection broke off"));
      res.on("close", () => finish("the connection broke off"));
    };

    try {
      req = https.request(
        {
          host: url.hostname.replace(/^\[|\]$/g, ""),
          port: url.port || 443,
          path: `${url.pathname}${url.search}`,
          method: "GET",
          lookup: pinnedLookup(addresses),
          // An agent of its own for this one request. The shared one may be
          // set up to go through a proxy, which would resolve the name itself.
          agent: false,
          ca: options.ca,
          headers: { accept: "application/json", "accept-encoding": "identity", "user-agent": "botnote" }
        },
        answered
      );
    } catch {
      // Nothing an address that passed the checks should cause. Left to
      // escape, it would be reported as a fault of this server.
      return finish("it could not be reached");
    }
    // A server that switches protocols gets no "response" event at all.
    req.on("upgrade", (_res, socket) => {
      socket.destroy();
      finish("it answered with status 101");
    });
    req.on("error", (err: Error & { code?: string }) => {
      if (answering) return finish("the connection broke off");
      const code = err.code ?? "";
      const certificate = code.includes("CERT") || code.includes("SELF_SIGNED") || code.startsWith("ERR_TLS");
      finish(certificate ? "its certificate could not be verified" : "it could not be reached");
    });
    options.signal.addEventListener("abort", late, { once: true });
    if (options.signal.aborted) late();
    else req.end();
  });
}

/**
 * A fetcher of client metadata documents. The default one reaches only the
 * public internet; the options exist for tests.
 */
export function createClientMetadataFetcher(options: FetcherOptions = {}): ClientMetadataFetcher {
  const resolve = options.resolve ?? dnsResolve();
  const allowAddress = options.allowAddress ?? isPublicAddress;
  const timeoutMs = options.timeoutMs ?? METADATA_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? METADATA_MAX_BYTES;

  return async (clientId) => {
    const url = clientIdUrl(clientId);
    if (!url) throw new ClientMetadataError("its address is not one a client may use");

    // One limit for finding the server and for its whole answer.
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), timeoutMs);
    try {
      const literal = url.hostname.replace(/^\[|\]$/g, "");
      let addresses: ResolvedAddress[];
      if (isIP(literal)) {
        addresses = [{ address: literal, family: isIP(literal) }];
      } else {
        addresses = await new Promise<ResolvedAddress[]>((found, failed) => {
          const late = () => failed(new ClientMetadataError(LATE));
          deadline.signal.addEventListener("abort", late, { once: true });
          resolve(url.hostname, deadline.signal)
            .then(found, () => failed(new ClientMetadataError("its name could not be found")))
            .finally(() => deadline.signal.removeEventListener("abort", late));
        });
      }
      // All of them, not just the one used: a name that also resolves to an
      // inside address is not one to connect to at all.
      if (addresses.length === 0 || !addresses.every((a) => allowAddress(a.address))) {
        throw new ClientMetadataError("it is not on the public internet");
      }

      const response = await get(url, addresses, { signal: deadline.signal, maxBytes, ca: options.ca });
      let document: unknown;
      try {
        document = JSON.parse(response.body);
      } catch {
        throw new ClientMetadataError("the document is not valid JSON");
      }
      if (!document || typeof document !== "object" || Array.isArray(document)) {
        throw new ClientMetadataError("the document is not a JSON object");
      }
      return {
        document: document as Record<string, unknown>,
        ttlSeconds: ttlFromCacheControl(response.cacheControl)
      };
    } finally {
      clearTimeout(timer);
    }
  };
}

export const fetchClientMetadata: ClientMetadataFetcher = createClientMetadataFetcher();

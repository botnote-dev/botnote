import { createHash, randomBytes } from "node:crypto";
import dgram from "node:dgram";
import type { IncomingMessage, ServerResponse } from "node:http";
import https from "node:https";
import type { AddressInfo, Socket } from "node:net";
import { eq, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { oauthClients, oauthCodes } from "../src/db/schema.js";
import type { AuthConfig } from "../src/rest/auth.js";
import {
  METADATA_MAX_BYTES,
  METADATA_MAX_TTL_SECONDS,
  METADATA_MIN_TTL_SECONDS,
  METADATA_TIMEOUT_MS,
  createClientMetadataFetcher,
  dnsResolve,
  fetchClientMetadata,
  isPublicAddress,
  pinnedLookup,
  ttlFromCacheControl,
  type FetcherOptions
} from "../src/rest/cimd_fetch.js";
import { OAUTH_CONSENT_ROUTES, OAUTH_ROUTES, authorizationServerMetadata, oauthFromEnv } from "../src/rest/oauth.js";
import { buildServer } from "../src/rest/server.js";
import { ClientMetadataError, clientIdUrl, hostForDisplay, type ClientMetadataFetcher } from "../src/service/cimd.js";
import { EmbeddingService } from "../src/service/embedding.js";
import {
  AuthorizationRequestError,
  MAX_KEPT_METADATA_DOCUMENTS,
  clientFromMetadataDocument,
  pruneExpiredOAuth,
  registerClient,
  validateAuthorizationRequest,
  type OAuthConfig
} from "../src/service/oauth.js";
import { selfSignedCertificate } from "./self_signed.js";
import { createTestDb } from "./test_db.js";

const { db, pool } = createTestDb();

const HOST = "client.example.test";
const tls = selfSignedCertificate(HOST);
const WEB_CALLBACK = "https://client.example.test/callback";

// ----- a client's own web server -----

type Handler = (req: IncomingMessage, res: ServerResponse) => void;
let site: https.Server;
let port: number;
let handler: Handler;
let requests: Array<{ url: string; host: string | undefined; headers: IncomingMessage["headers"] }>;
/** Connections to the site that are still open. */
const open = new Set<Socket>();

function respond(body: unknown, headers: Record<string, string> = {}, status = 200): Handler {
  return (_req, res) => {
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(typeof body === "string" ? body : JSON.stringify(body));
  };
}

const idOf = (path = "/oauth/client.json") => `https://${HOST}:${port}${path}`;

function documentFor(clientId: string, extra: Record<string, unknown> = {}) {
  return { client_id: clientId, client_name: "Example Chat", redirect_uris: [WEB_CALLBACK], ...extra };
}

/** A fetcher that reaches the server above: the name resolves to this
 *  machine, which the real one would refuse. */
function fetcher(options: FetcherOptions = {}): ClientMetadataFetcher {
  return createClientMetadataFetcher({
    resolve: async () => [{ address: "127.0.0.1", family: 4 }],
    allowAddress: () => true,
    ca: tls.cert,
    ...options
  });
}

/** Resolves once the site has no connection left open, or fails. */
async function allClosed(): Promise<void> {
  for (let waited = 0; open.size > 0; waited += 10) {
    if (waited > 1000) throw new Error(`${open.size} connection(s) to the site were left open`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function failureOf(call: () => unknown): Error {
  try {
    call();
  } catch (err) {
    return err as Error;
  }
  throw new Error("expected a throw");
}

async function failure(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (err) {
    return err as Error;
  }
  throw new Error("expected a rejection");
}

beforeAll(async () => {
  site = https.createServer({ cert: tls.cert, key: tls.key }, (req, res) => {
    requests.push({ url: req.url ?? "", host: req.headers.host, headers: req.headers });
    handler(req, res);
  });
  site.on("connection", (socket: Socket) => {
    open.add(socket);
    socket.on("close", () => open.delete(socket));
  });
  await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
  port = (site.address() as AddressInfo).port;
});

beforeEach(() => {
  requests = [];
  handler = (req, res) => respond(documentFor(idOf(req.url ?? "")))(req, res);
});

afterAll(async () => {
  site.closeAllConnections();
  await new Promise((resolve) => site.close(resolve));
});

describe("which URLs can name a client", () => {
  it("takes an https URL with a path", () => {
    for (const url of [
      "https://claude.ai/oauth/mcp-oauth-client-metadata",
      "https://chatgpt.com/oauth/client.json",
      "https://client.example.com:8443/a/b.json",
      "https://client.example.com/client?v=2"
    ]) {
      expect(clientIdUrl(url)?.href, url).toBe(url);
    }
  });

  it("refuses everything else", () => {
    for (const url of [
      "http://client.example.com/client.json",
      "https://client.example.com",
      "https://client.example.com/",
      "https://client.example.com/client.json#frag",
      "https://user:pw@client.example.com/client.json",
      "https://user@client.example.com/client.json",
      "https://client.example.com/a/../client.json",
      "https://client.example.com/./client.json",
      "https://client.example.com/a/%2e%2e/client.json",
      "https://client.example.com/a\\b",
      "https://client.example.com/a b",
      "https://client.example.com/a\n",
      `https://client.example.com/${"a".repeat(2000)}`,
      "ftp://client.example.com/client.json",
      "bncl_0123456789abcdef",
      "//client.example.com/client.json",
      ""
    ]) {
      expect(clientIdUrl(url), url).toBeNull();
    }
  });
});

describe("which addresses are on the public internet", () => {
  it("takes ordinary addresses", () => {
    for (const address of [
      "8.8.8.8",
      "93.184.216.34",
      "172.15.0.1",
      "172.32.0.1",
      "100.63.0.1",
      "192.0.1.1",
      "198.17.255.255",
      "198.20.0.1",
      "168.63.129.17",
      "223.255.255.255",
      "2606:4700::1111",
      "2a00:1450:4001::200e",
      "2001:200::1",
      "2001:4860:4860::8888",
      "[2606:4700::1111]"
    ]) {
      expect(isPublicAddress(address), address).toBe(true);
    }
  });

  it("reads an IPv4 address carried inside an IPv6 one as that address", () => {
    // What a network without IPv4 of its own resolves an IPv4-only site to.
    for (const address of ["64:ff9b::808:808", "64:ff9b::8.8.8.8", "::ffff:8.8.8.8", "::ffff:808:808", "0:0:0:0:0:ffff:5db8:d822"]) {
      expect(isPublicAddress(address), address).toBe(true);
    }
    for (const address of [
      "64:ff9b::7f00:1",
      "64:ff9b::a00:5",
      "64:ff9b::10.0.0.5",
      "64:ff9b::a9fe:a9fe",
      "64:ff9b::c0a8:101",
      "64:ff9b:1::808:808",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "::ffff:10.0.0.5",
      "::ffff:a9fe:a9fe",
      "::ffff:c0a8:101",
      "0:0:0:0:0:ffff:7f00:1",
      "::808:808",
      "::fffe:808:808",
      "fe80::ffff:808:808",
      "1::ffff:808:808"
    ]) {
      expect(isPublicAddress(address), address).toBe(false);
    }
  });

  it("refuses this machine, private networks, link-local and other inside addresses", () => {
    for (const address of [
      "127.0.0.1",
      "127.8.9.10",
      "0.0.0.0",
      "10.0.0.5",
      "172.16.0.1",
      "172.31.255.255",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "100.127.255.255",
      "168.63.129.16",
      "198.18.0.1",
      "198.19.255.255",
      "192.0.0.1",
      "192.0.2.1",
      "192.88.99.1",
      "198.51.100.7",
      "203.0.113.9",
      "224.0.0.1",
      "240.0.0.1",
      "255.255.255.255",
      "::",
      "::1",
      "[::1]",
      "2002:7f00:1::1",
      "2002:808:808::1",
      "2001:0:4136:e378::1",
      "2001:1ff::1",
      "2001:db8::1",
      "3fff::1",
      "3fff:fff::1",
      "fc00::1",
      "fd12:3456:789a::1",
      "fe80::1",
      "fec0::1",
      "ff02::1",
      "1fff::1",
      "4000::1",
      "100::1",
      "client.example.com",
      "",
      "999.1.1.1",
      "1.2.3",
      "::g",
      "1:2:3:4:5:6:7:8:9"
    ]) {
      expect(isPublicAddress(address), address).toBe(false);
    }
  });
});

describe("how long a document is kept", () => {
  it("is held to fixed limits, like the fetch itself", () => {
    expect(METADATA_TIMEOUT_MS).toBe(5_000);
    expect(METADATA_MAX_BYTES).toBe(10 * 1024);
    expect(METADATA_MIN_TTL_SECONDS).toBe(5 * 60);
    expect(METADATA_MAX_TTL_SECONDS).toBe(24 * 60 * 60);
    expect(MAX_KEPT_METADATA_DOCUMENTS).toBe(500);
  });

  it("follows max-age within five minutes and a day", () => {
    expect(ttlFromCacheControl("max-age=3600")).toBe(3600);
    expect(ttlFromCacheControl("public, max-age=7200, immutable")).toBe(7200);
    expect(ttlFromCacheControl("max-age=10")).toBe(METADATA_MIN_TTL_SECONDS);
    expect(ttlFromCacheControl("max-age=0")).toBe(METADATA_MIN_TTL_SECONDS);
    expect(ttlFromCacheControl("max-age=31536000")).toBe(METADATA_MAX_TTL_SECONDS);
    expect(ttlFromCacheControl("Max-Age=3600")).toBe(3600);
  });

  it("keeps it for the shortest time when the answer says nothing, or says not to", () => {
    for (const header of [undefined, "", "private", "no-store", "no-cache, max-age=86400", "max-age=abc", "max-age=-5"]) {
      expect(ttlFromCacheControl(header), String(header)).toBe(METADATA_MIN_TTL_SECONDS);
    }
  });
});

describe("fetching a client's metadata document", () => {
  it("reads the document from the address the name resolved to", async () => {
    const resolved: string[] = [];
    const fetched = await fetcher({
      resolve: async (hostname) => {
        resolved.push(hostname);
        return [{ address: "127.0.0.1", family: 4 }];
      }
    })(idOf());
    expect(fetched.document).toEqual(documentFor(idOf()));
    expect(fetched.ttlSeconds).toBe(METADATA_MIN_TTL_SECONDS);
    expect(resolved).toEqual([HOST]);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ url: "/oauth/client.json", host: `${HOST}:${port}` });
    expect(requests[0]!.headers.accept).toBe("application/json");
    expect(requests[0]!.headers.cookie).toBeUndefined();
    expect(requests[0]!.headers.authorization).toBeUndefined();
  });

  it("keeps the query of the address and reports how long the answer may be kept", async () => {
    handler = (req, res) => respond(documentFor(idOf(req.url ?? "")), { "cache-control": "max-age=1800" })(req, res);
    const fetched = await fetcher()(idOf("/client?v=2"));
    expect(requests[0]!.url).toBe("/client?v=2");
    expect(fetched.ttlSeconds).toBe(1800);
  });

  it("never connects to a name that resolves to an inside address", async () => {
    for (const addresses of [
      [{ address: "127.0.0.1", family: 4 }],
      [{ address: "10.0.0.5", family: 4 }],
      [{ address: "169.254.169.254", family: 4 }],
      [{ address: "::1", family: 6 }],
      [{ address: "::ffff:127.0.0.1", family: 6 }],
      // One public address does not make up for an inside one beside it.
      [
        { address: "93.184.216.34", family: 4 },
        { address: "127.0.0.1", family: 4 }
      ],
      []
    ]) {
      const strict = createClientMetadataFetcher({ resolve: async () => addresses, ca: tls.cert, timeoutMs: 500 });
      const err = await failure(strict(idOf()));
      expect(err, JSON.stringify(addresses)).toBeInstanceOf(ClientMetadataError);
      expect(err.message).toBe("it is not on the public internet");
    }
    expect(requests).toHaveLength(0);
  });

  it("never connects to an inside address written out in the URL", async () => {
    for (const url of [
      `https://127.0.0.1:${port}/oauth/client.json`,
      `https://[::1]:${port}/oauth/client.json`,
      `https://[::ffff:127.0.0.1]:${port}/oauth/client.json`,
      "https://169.254.169.254/latest/meta-data",
      "https://10.0.0.5/client.json",
      `https://2130706433:${port}/oauth/client.json`,
      `https://0x7f.1:${port}/oauth/client.json`
    ]) {
      const err = await failure(createClientMetadataFetcher({ ca: tls.cert, timeoutMs: 500 })(url));
      expect(err.message, url).toBe("it is not on the public internet");
    }
    expect(requests).toHaveLength(0);
  });

  it("resolves the name once and does not ask again when connecting", async () => {
    let lookups = 0;
    await fetcher({
      resolve: async () => {
        lookups++;
        return [{ address: "127.0.0.1", family: 4 }];
      }
    })(idOf());
    expect(lookups).toBe(1);
    // A name that could not resolve at all is still reached: the connection
    // uses the checked address, not the name.
    expect(requests).toHaveLength(1);
  });

  it("checks the certificate against the name, not the address", async () => {
    const untrusted = await failure(fetcher({ ca: undefined })(idOf()));
    expect(untrusted.message).toBe("its certificate could not be verified");

    const other = selfSignedCertificate("other.example.test");
    const wrongName = await failure(fetcher({ ca: other.cert })(idOf()));
    expect(wrongName.message).toBe("its certificate could not be verified");

    const elsewhere = await failure(fetcher()(`https://other.example.test:${port}/oauth/client.json`));
    expect(elsewhere.message).toBe("its certificate could not be verified");
  });

  it("does not follow a redirect", async () => {
    for (const status of [301, 302, 303, 307, 308]) {
      handler = (req, res) => {
        if (req.url === "/moved") return respond(documentFor(idOf("/moved")))(req, res);
        res.writeHead(status, { location: idOf("/moved") });
        res.end();
      };
      const err = await failure(fetcher()(idOf()));
      expect(err.message, String(status)).toBe("it answered with a redirect");
    }
    expect(requests.map((r) => r.url)).toEqual(Array(5).fill("/oauth/client.json"));
  });

  it("takes only a plain success for an answer", async () => {
    for (const status of [201, 204, 400, 401, 404, 500, 503]) {
      handler = respond(documentFor(idOf()), {}, status);
      const err = await failure(fetcher()(idOf()));
      expect(err.message).toBe(`it answered with status ${status}`);
    }
  });

  it("stops at the size limit, declared or not", async () => {
    const big = JSON.stringify(documentFor(idOf(), { padding: "x".repeat(METADATA_MAX_BYTES) }));
    handler = respond(big, { "content-length": String(Buffer.byteLength(big)) });
    expect((await failure(fetcher()(idOf()))).message).toBe("the document is too large");

    let sent = 0;
    handler = (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      const more = () => {
        if (res.destroyed || sent > METADATA_MAX_BYTES * 20) return res.end();
        sent += 1024;
        res.write("x".repeat(1024), more);
      };
      more();
    };
    expect((await failure(fetcher()(idOf()))).message).toBe("the document is too large");
    // The rest was not read.
    expect(sent).toBeLessThan(METADATA_MAX_BYTES * 20);

    const fits = documentFor(idOf(), { padding: "x".repeat(METADATA_MAX_BYTES - 400) });
    handler = respond(fits);
    expect((await fetcher()(idOf())).document).toEqual(fits);
  });

  it("gives up on a server that does not answer, or answers too slowly", async () => {
    handler = () => {};
    const silent = Date.now();
    expect((await failure(fetcher({ timeoutMs: 200 })(idOf()))).message).toBe("it did not answer in time");
    expect(Date.now() - silent).toBeLessThan(2000);

    handler = (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      const drip = setInterval(() => (res.destroyed ? clearInterval(drip) : res.write(" ")), 50);
      res.on("close", () => clearInterval(drip));
    };
    const slow = Date.now();
    expect((await failure(fetcher({ timeoutMs: 300 })(idOf()))).message).toBe("it did not answer in time");
    expect(Date.now() - slow).toBeLessThan(2000);
  });

  it("counts finding the server in the same time limit as its answer", async () => {
    let abandoned = false;
    const never = Date.now();
    const unresolved = await failure(
      fetcher({
        timeoutMs: 200,
        resolve: (_hostname, signal) =>
          new Promise(() => {
            signal.addEventListener("abort", () => (abandoned = true));
          })
      })(idOf())
    );
    expect(unresolved.message).toBe("it did not answer in time");
    expect(Date.now() - never).toBeLessThan(1500);
    expect(abandoned).toBe(true);
    expect(requests).toHaveLength(0);

    // Slow to resolve and then silent: one limit for both, not one each.
    handler = () => {};
    const both = Date.now();
    const err = await failure(
      fetcher({
        timeoutMs: 600,
        resolve: async () => {
          await new Promise((resolve) => setTimeout(resolve, 450));
          return [{ address: "127.0.0.1", family: 4 }];
        }
      })(idOf())
    );
    expect(err.message).toBe("it did not answer in time");
    expect(Date.now() - both).toBeLessThan(950);
    await allClosed();
  });

  it("is not left waiting by a server that switches protocols", async () => {
    handler = (req) => {
      req.socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
    };
    const started = Date.now();
    const err = await failure(fetcher({ timeoutMs: 3000 })(idOf()));
    expect(err.message).toBe("it answered with status 101");
    expect(Date.now() - started).toBeLessThan(2000);
    await allClosed();
  });

  it("tries the next checked address when one does not answer", async () => {
    // Nothing listens on the first: the site is on 127.0.0.1 only.
    const fetched = await fetcher({
      resolve: async () => [
        { address: "::1", family: 6 },
        { address: "127.0.0.1", family: 4 }
      ]
    })(idOf());
    expect(fetched.document).toEqual(documentFor(idOf()));
    expect(requests).toHaveLength(1);
  });

  it("closes the connection whatever the outcome", async () => {
    const outcomes: Array<[Handler, string | null]> = [
      [(req, res) => respond(documentFor(idOf(req.url ?? "")))(req, res), null],
      [
        (_req, res) => {
          res.writeHead(404, { "content-type": "text/html" });
          res.write("<html>");
        },
        "it answered with status 404"
      ],
      [
        (_req, res) => {
          res.writeHead(302, { location: idOf("/moved") });
          res.write("moved");
        },
        "it answered with a redirect"
      ],
      [
        (_req, res) => {
          res.writeHead(200, { "content-type": "application/json", "content-length": String(METADATA_MAX_BYTES + 1) });
          res.write("{");
        },
        "the document is too large"
      ],
      [
        (_req, res) => {
          res.writeHead(200, { "content-type": "application/json" });
          res.write("{", () => setTimeout(() => res.socket?.destroy(), 20));
        },
        "the connection broke off"
      ],
      [
        (_req, res) => {
          res.writeHead(200, { "content-type": "application/json" });
          // Cut off, not closed: the other way a connection can end early.
          res.write("{", () => setTimeout(() => open.forEach((socket) => socket.resetAndDestroy()), 20));
        },
        "the connection broke off"
      ],
      [() => {}, "it did not answer in time"]
    ];
    for (const [serve, message] of outcomes) {
      handler = serve;
      const result = fetcher({ timeoutMs: 300 })(idOf());
      if (message === null) await result;
      else expect((await failure(result)).message).toBe(message);
      await allClosed();
    }
  });

  it("takes only a JSON object for a document", async () => {
    for (const [body, message] of [
      ["<html>not found</html>", "the document is not valid JSON"],
      ["", "the document is not valid JSON"],
      ["[1,2]", "the document is not a JSON object"],
      ['"text"', "the document is not a JSON object"],
      ["null", "the document is not a JSON object"]
    ] as const) {
      handler = respond(body);
      expect((await failure(fetcher()(idOf()))).message, body).toBe(message);
    }
  });

  it("reports a name that does not exist, and a server that is not there", async () => {
    const unknown = await failure(
      createClientMetadataFetcher({
        resolve: async () => {
          throw Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" });
        }
      })(idOf())
    );
    expect(unknown.message).toBe("its name could not be found");

    const closed = await failure(fetcher()(`https://${HOST}:1/oauth/client.json`));
    expect(closed.message).toBe("it could not be reached");
  });

  it("refuses an address that cannot name a client before doing anything", async () => {
    const err = await failure(fetcher()(`http://${HOST}:${port}/oauth/client.json`));
    expect(err.message).toBe("its address is not one a client may use");
    expect(requests).toHaveLength(0);
  });

  it("is, by default, the fetcher that reaches the public internet only", async () => {
    const err = await failure(fetchClientMetadata(`https://127.0.0.1:${port}/oauth/client.json`));
    expect(err.message).toBe("it is not on the public internet");
    expect(requests).toHaveLength(0);
  });

  it("answers a connection's name lookup with the checked addresses, on a later tick", async () => {
    const checked = [
      { address: "93.184.216.34", family: 4 },
      { address: "2606:4700::1111", family: 6 }
    ];
    const answers: unknown[][] = [];
    const lookup = pinnedLookup(checked) as unknown as (
      hostname: string,
      options: { all?: boolean },
      callback: (...answer: unknown[]) => void
    ) => void;
    lookup("anything.example", { all: true }, (...answer) => answers.push(answer));
    lookup("anything.example", {}, (...answer) => answers.push(answer));
    // Node connects from inside the callback. Called at once, a connection
    // that fails at once would do so before anything listens for the error.
    expect(answers).toEqual([]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(answers).toEqual([
      [null, checked],
      [null, "93.184.216.34", 4]
    ]);
  });

  it("reports a connection that cannot even start, and goes on running", async () => {
    // Port 0 is refused by the system before anything is sent, on some
    // systems in the very call that starts the connection.
    for (const addresses of [
      [{ address: "127.0.0.1", family: 4 }],
      [
        { address: "127.0.0.1", family: 4 },
        { address: "::1", family: 6 }
      ]
    ]) {
      const err = await failure(fetcher({ resolve: async () => addresses })(`https://${HOST}:0/oauth/client.json`));
      expect(err).toBeInstanceOf(ClientMetadataError);
      expect(err.message).toBe("it could not be reached");
    }
    expect((await fetcher()(idOf())).document).toEqual(documentFor(idOf()));
  });
});

describe("asking DNS servers for a name", () => {
  /** A DNS server that answers a question for an IPv4 address with `a`, when
   *  given one, and never answers any other question. */
  async function dnsServer(a?: [number, number, number, number]) {
    const socket = dgram.createSocket("udp4");
    const asked: number[] = [];
    socket.on("message", (query, from) => {
      let end = 12;
      while (query[end]) end += query[end]! + 1;
      const type = query.readUInt16BE(end + 1);
      asked.push(type);
      if (type !== 1 || !a) return;
      const head = Buffer.from(query.subarray(0, end + 5));
      head.writeUInt16BE(0x8180, 2);
      head.writeUInt16BE(1, 6);
      head.writeUInt16BE(0, 8);
      head.writeUInt16BE(0, 10);
      const answer = Buffer.from([0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, ...a]);
      socket.send(Buffer.concat([head, answer]), from.port, from.address);
    });
    await new Promise<void>((resolve) => socket.bind(0, "127.0.0.1", resolve));
    return { server: `127.0.0.1:${socket.address().port}`, asked, close: () => socket.close() };
  }

  it("uses the kind of address it was given when the other kind is never answered", async () => {
    const dns = await dnsServer([93, 184, 216, 34]);
    try {
      const started = Date.now();
      const found = await dnsResolve([dns.server])("client.example.test", new AbortController().signal);
      expect(found).toEqual([{ address: "93.184.216.34", family: 4 }]);
      // Well inside the limit for the whole fetch, with time left to fetch.
      expect(Date.now() - started).toBeLessThan(2000);
      expect(dns.asked).toContain(1);
      expect(dns.asked).toContain(28);
    } finally {
      dns.close();
    }
  });

  it("stops asking when it is told to", async () => {
    const dns = await dnsServer();
    try {
      const told = new AbortController();
      setTimeout(() => told.abort(), 200);
      const started = Date.now();
      const err = await failure(dnsResolve([dns.server])("client.example.test", told.signal));
      expect(err.message).toBe("no address found");
      expect(Date.now() - started).toBeLessThan(1500);
    } finally {
      dns.close();
    }
  });

  it("is what the fetcher asks by default, and a public name for an inside address gets nowhere", async () => {
    const dns = await dnsServer([127, 0, 0, 1]);
    try {
      const viaDns = createClientMetadataFetcher({ resolve: dnsResolve([dns.server]), ca: tls.cert });
      const err = await failure(viaDns(idOf()));
      expect(err.message).toBe("it is not on the public internet");
      expect(requests).toHaveLength(0);

      const silent = await dnsServer();
      try {
        const started = Date.now();
        const late = await failure(
          createClientMetadataFetcher({ resolve: dnsResolve([silent.server]), timeoutMs: 300 })(idOf())
        );
        expect(late.message).toBe("it did not answer in time");
        expect(Date.now() - started).toBeLessThan(1500);
      } finally {
        silent.close();
      }
    } finally {
      dns.close();
    }
  });
});

describe("what a document must say", () => {
  const id = "https://client.example.com/oauth/client.json";

  it("keeps the name and the redirect URIs", () => {
    expect(
      clientFromMetadataDocument(id, {
        ...documentFor(id, { client_uri: "https://client.example.com", token_endpoint_auth_method: "none" }),
        redirect_uris: [WEB_CALLBACK, "http://localhost/callback"],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        jwks_uri: "https://client.example.com/jwks.json"
      })
    ).toEqual({
      clientName: "Example Chat",
      redirectUris: [WEB_CALLBACK, "http://localhost/callback"],
      clientUri: "https://client.example.com/"
    });
    // A client that signs its requests with a key is still a public one here.
    expect(
      clientFromMetadataDocument(id, documentFor(id, { token_endpoint_auth_method: "private_key_jwt" })).clientName
    ).toBe("Example Chat");
  });

  it("refuses a document that is someone else's, holds a secret, or lacks what is needed", () => {
    for (const [document, message] of [
      [documentFor("https://client.example.com/other.json"), "the document names a different client"],
      [documentFor(`${id}/`), "the document names a different client"],
      [documentFor(id.toUpperCase()), "the document names a different client"],
      [{ client_name: "Example Chat", redirect_uris: [WEB_CALLBACK] }, "the document names a different client"],
      [documentFor(id, { client_secret: "s3cret" }), "the document carries a client secret"],
      [documentFor(id, { client_secret_expires_at: 0 }), "the document carries a client secret"],
      [documentFor(id, { token_endpoint_auth_method: "client_secret_basic" }), "the document asks to sign in with a client secret"],
      [documentFor(id, { token_endpoint_auth_method: "client_secret_post" }), "the document asks to sign in with a client secret"],
      [documentFor(id, { token_endpoint_auth_method: "client_secret_jwt" }), "the document asks to sign in with a client secret"],
      [documentFor(id, { client_name: undefined }), "the document gives no client_name"],
      [documentFor(id, { client_name: "  " }), "the document gives no client_name"],
      [documentFor(id, { client_name: "\u3164" }), "the document gives no client_name"],
      [documentFor(id, { client_name: 42 }), "the document gives no client_name"],
      [documentFor(id, { redirect_uris: undefined }), "the document lists no redirect_uris"],
      [documentFor(id, { redirect_uris: WEB_CALLBACK }), "the document lists no redirect_uris"],
      [documentFor(id, { redirect_uris: [WEB_CALLBACK, 7] }), "the document lists no redirect_uris"],
      [documentFor(id, { grant_types: ["client_credentials"] }), "the document's grant_types leave out authorization_code"],
      [documentFor(id, { response_types: ["token"] }), "the document's response_types leave out code"]
    ] as const) {
      const call = () => clientFromMetadataDocument(id, document as Record<string, unknown>);
      expect(call, JSON.stringify(document)).toThrow(ClientMetadataError);
      expect(call, JSON.stringify(document)).toThrow(message);
    }
  });

  it("holds its redirect URIs and name to the rules a registered client meets", () => {
    for (const [extra, message] of [
      [{ redirect_uris: [] }, "the document's redirect_uris are not ones a client may use"],
      [{ redirect_uris: ["javascript:alert(1)"] }, "the document's redirect_uris are not ones a client may use"],
      [{ redirect_uris: ["http://client.example.com/callback"] }, "the document's redirect_uris are not ones a client may use"],
      [{ redirect_uris: ["x-safari-https://evil.example/cb"] }, "the document's redirect_uris are not ones a client may use"],
      [
        { redirect_uris: Array.from({ length: 11 }, (_, i) => `https://client.example.com/cb/${i}`) },
        "the document's redirect_uris are not ones a client may use"
      ],
      [{ client_name: "Chat\u202egnp.exe" }, "the document's client_name cannot be shown"],
      [{ client_name: "a".repeat(101) }, "the document's client_name cannot be shown"]
    ] as const) {
      const err = failureOf(() => clientFromMetadataDocument(id, documentFor(id, extra)));
      expect(err, JSON.stringify(extra)).toBeInstanceOf(ClientMetadataError);
      expect(err.message, JSON.stringify(extra)).toBe(message);
    }
  });

  it("never repeats the document's own words in a refusal", () => {
    const planted = "Your-account-is-locked-call-555-0100";
    for (const document of [
      documentFor(id, { redirect_uris: [`javascript:${planted}`] }),
      documentFor(id, { redirect_uris: [`http://${planted}.example/cb`] }),
      documentFor(id, { client_name: `${planted}\u202e` }),
      documentFor(id, { client_name: planted.repeat(4) }),
      documentFor(id, { client_secret: planted }),
      documentFor(id, { token_endpoint_auth_method: "client_secret_post", client_name: planted }),
      documentFor(id, { grant_types: [planted] }),
      documentFor(id, { response_types: [planted] }),
      documentFor(`https://${planted}.example/client.json`),
      { ...documentFor(id), client_id: planted }
    ]) {
      const err = failureOf(() => clientFromMetadataDocument(id, document as Record<string, unknown>));
      expect(err.message, JSON.stringify(document)).not.toContain(planted);
    }
  });
});

describe("a host name in a message", () => {
  it("is shown whole when short, and by its end when long", () => {
    expect(hostForDisplay("claude.ai")).toBe("claude.ai");
    expect(hostForDisplay("a".repeat(48))).toBe("a".repeat(48));
    const long = `${"login-to-your-bank-now.".repeat(5)}evil.example`;
    const shown = hostForDisplay(long);
    expect(shown).toHaveLength(48);
    expect(shown.startsWith("…")).toBe(true);
    expect(shown.endsWith("evil.example")).toBe(true);
  });
});

// ----- with the database -----

const ISSUER = "https://notes.example.com";

function configWith(clientMetadata: ClientMetadataFetcher | null): OAuthConfig {
  return { issuer: ISSUER, resource: `${ISSUER}/mcp`, clientMetadata };
}

function requestFor(clientId: string, overrides: Record<string, string | undefined> = {}) {
  const verifier = randomBytes(32).toString("base64url");
  return {
    verifier,
    input: {
      responseType: "code",
      clientId,
      redirectUri: WEB_CALLBACK,
      codeChallenge: createHash("sha256").update(verifier).digest("base64url"),
      codeChallengeMethod: "S256",
      state: "st-1",
      ...overrides
    }
  };
}

async function reset() {
  await db.execute(sql`
    TRUNCATE users, tokens, sessions, oauth_clients, oauth_codes, entities, edges, projects
    RESTART IDENTITY CASCADE
  `);
}

async function cachedClients() {
  return db.select().from(oauthClients);
}

describe("a client known by its metadata document", () => {
  beforeEach(reset);

  it("is accepted after one fetch, and kept for as long as the answer allows", async () => {
    handler = (req, res) => respond(documentFor(idOf(req.url ?? "")), { "cache-control": "max-age=3600" })(req, res);
    const config = configWith(fetcher());
    const before = Date.now();

    const request = await validateAuthorizationRequest(db, config, requestFor(idOf()).input);
    expect(request.client).toMatchObject({
      clientId: idOf(),
      source: "cimd",
      clientName: "Example Chat",
      redirectUris: [WEB_CALLBACK]
    });
    const kept = request.client.expiresAt!.getTime();
    expect(kept).toBeGreaterThanOrEqual(before + 3600_000);
    expect(kept).toBeLessThan(Date.now() + 3600_000 + 1000);

    await validateAuthorizationRequest(db, config, requestFor(idOf()).input);
    await validateAuthorizationRequest(db, config, requestFor(idOf()).input);
    expect(requests).toHaveLength(1);
    expect(await cachedClients()).toHaveLength(1);
  });

  it("is read again once that time is over, and what changed takes effect", async () => {
    const config = configWith(fetcher());
    await validateAuthorizationRequest(db, config, requestFor(idOf()).input);
    await db.execute(sql`UPDATE oauth_clients SET expires_at = now() - interval '1 second'`);

    const moved = "https://client.example.test/new-callback";
    handler = (req, res) =>
      respond(documentFor(idOf(req.url ?? ""), { client_name: "Renamed", redirect_uris: [moved] }))(req, res);
    const old = await failure(validateAuthorizationRequest(db, config, requestFor(idOf()).input));
    expect(old).toMatchObject({ code: "invalid_redirect_uri", redirectUri: null });
    const now = await validateAuthorizationRequest(db, config, requestFor(idOf(), { redirectUri: moved }).input);
    expect(now.client.clientName).toBe("Renamed");
    expect(requests).toHaveLength(2);
    expect(await cachedClients()).toHaveLength(1);
  });

  it("answers only for the redirect URIs its document lists", async () => {
    const err = await failure(
      validateAuthorizationRequest(
        db,
        configWith(fetcher()),
        requestFor(idOf(), { redirectUri: "https://evil.example.org/steal" }).input
      )
    );
    expect(err).toBeInstanceOf(AuthorizationRequestError);
    expect(err).toMatchObject({ code: "invalid_redirect_uri", redirectUri: null });
  });

  it("is refused, with nothing kept and nowhere to send the person, when its document will not do", async () => {
    const config = configWith(fetcher({ timeoutMs: 300 }));
    for (const [serve, why] of [
      [(id: string) => respond(documentFor(`${id}x`)), "the document names a different client"],
      [(id: string) => respond(documentFor(id, { client_secret: "s3cret" })), "the document carries a client secret"],
      [
        (id: string) => respond(documentFor(id, { redirect_uris: ["javascript:alert(1)"] })),
        "the document's redirect_uris are not ones a client may use"
      ],
      [() => respond("not json"), "the document is not valid JSON"],
      [() => respond({}, {}, 404), "it answered with status 404"],
      [() => () => {}, "it did not answer in time"]
    ] as const) {
      handler = (req, res) => (serve(idOf(req.url ?? "")) as Handler)(req, res);
      const err = (await failure(
        validateAuthorizationRequest(db, config, requestFor(idOf()).input)
      )) as AuthorizationRequestError;
      expect(err, why).toBeInstanceOf(AuthorizationRequestError);
      expect(err).toMatchObject({ code: "invalid_client", redirectUri: null, state: null });
      expect(err.message).toBe(
        `This app's description at ${HOST}:${port} could not be used: ${why}. Start again from the app.`
      );
    }
    expect(await cachedClients()).toHaveLength(0);
  });

  it("is named by the end of its host when that is long, and never by what its document says", async () => {
    const config = configWith(fetcher());
    const long = `${"login-to-your-bank-now.".repeat(5)}example.test`;
    const unreachable = await failure(
      validateAuthorizationRequest(db, config, requestFor(`https://${long}:${port}/oauth/client.json`).input)
    );
    expect(unreachable.message).toBe(
      `This app's description at ${hostForDisplay(`${long}:${port}`)} could not be used: its certificate could not be verified. Start again from the app.`
    );
    expect(unreachable.message).not.toContain(long);

    const planted = "Your-account-is-locked-call-555-0100";
    handler = (req, res) =>
      respond(documentFor(idOf(req.url ?? ""), { client_name: planted.repeat(4), redirect_uris: [`javascript:${planted}`] }))(
        req,
        res
      );
    const refused = await failure(validateAuthorizationRequest(db, config, requestFor(idOf()).input));
    expect(refused.message).not.toContain(planted);
  });

  it("is tried again after a failure, which is not remembered", async () => {
    const config = configWith(fetcher());
    handler = respond({}, {}, 503);
    await failure(validateAuthorizationRequest(db, config, requestFor(idOf()).input));
    handler = (req, res) => respond(documentFor(idOf(req.url ?? "")))(req, res);
    const request = await validateAuthorizationRequest(db, config, requestFor(idOf()).input);
    expect(request.client.source).toBe("cimd");
    expect(requests).toHaveLength(2);
  });

  it("is refused without a fetch when its address cannot name a client", async () => {
    const config = configWith(fetcher());
    for (const clientId of [
      `http://${HOST}:${port}/oauth/client.json`,
      `https://${HOST}:${port}`,
      `https://${HOST}:${port}/a/../oauth/client.json`,
      `https://user:pw@${HOST}:${port}/oauth/client.json`
    ]) {
      const err = await failure(validateAuthorizationRequest(db, config, requestFor(clientId).input));
      expect(err, clientId).toMatchObject({ code: "invalid_client", redirectUri: null });
    }
    expect(requests).toHaveLength(0);
    expect(await cachedClients()).toHaveLength(0);
  });

  it("is not accepted where metadata documents are switched off, even one seen before", async () => {
    await validateAuthorizationRequest(db, configWith(fetcher()), requestFor(idOf()).input);
    expect(await cachedClients()).toHaveLength(1);

    for (const off of [configWith(null), { issuer: ISSUER, resource: `${ISSUER}/mcp` }]) {
      const err = await failure(validateAuthorizationRequest(db, off, requestFor(idOf()).input));
      expect(err).toMatchObject({ code: "invalid_client", redirectUri: null });
      expect(err.message).toContain("set not to look those up");
    }
    expect(requests).toHaveLength(1);
  });

  it("cannot be passed off under a registered client's kind of id", async () => {
    await validateAuthorizationRequest(db, configWith(fetcher()), requestFor(idOf()).input);
    // A row of the other kind under an id of this kind is never a client.
    await db.update(oauthClients).set({ clientId: "bncl_0123456789abcdef0123456789abcdef" });
    const err = await failure(
      validateAuthorizationRequest(db, configWith(fetcher()), requestFor("bncl_0123456789abcdef0123456789abcdef").input)
    );
    expect(err).toMatchObject({ code: "invalid_client" });
  });

  it("neither counts toward the ceiling on registered clients nor is displaced at it", async () => {
    await validateAuthorizationRequest(db, configWith(fetcher()), requestFor(idOf("/a.json")).input);
    await validateAuthorizationRequest(db, configWith(fetcher()), requestFor(idOf("/b.json")).input);
    const limits = { maxClients: 1 };

    // Room for one registered client, with two documents kept: it fits.
    const first = await registerClient(db, { redirectUris: [WEB_CALLBACK], clientName: "First" }, limits);
    expect((await cachedClients()).map((c) => c.source).sort()).toEqual(["cimd", "cimd", "dcr"]);

    // The next one displaces the idle registered client, not a document.
    const second = await registerClient(db, { redirectUris: [WEB_CALLBACK], clientName: "Second" }, limits);
    const left = await cachedClients();
    expect(left.map((c) => c.clientId).sort()).toEqual([idOf("/a.json"), idOf("/b.json"), second.clientId].sort());
    expect(left.some((c) => c.clientId === first.clientId)).toBe(false);

    // With that one in use nothing can make room, however many documents idle.
    const [owner] = await db.execute<{ id: string; workspace_id: string }>(sql`
      WITH u AS (INSERT INTO users (email, name) VALUES ('owner@example.com', 'Owner') RETURNING id)
      SELECT u.id, w.id AS workspace_id FROM u, workspaces w LIMIT 1
    `).then((r) => r.rows);
    await db.insert(oauthCodes).values({
      codeHash: "h".repeat(64),
      clientId: second.clientId,
      clientName: "Second",
      redirectUri: WEB_CALLBACK,
      codeChallenge: "c".repeat(43),
      resource: `${ISSUER}/mcp`,
      scope: "mcp",
      workspaceId: owner!.workspace_id,
      userId: owner!.id,
      expiresAt: new Date(Date.now() + 60_000)
    });
    const full = await failure(registerClient(db, { redirectUris: [WEB_CALLBACK], clientName: "Third" }, limits));
    expect(full).toMatchObject({ code: "temporarily_unavailable", statusCode: 503 });
    expect(await cachedClients()).toHaveLength(3);
  });

  it("is kept among a limited number of documents, the ones closest to expiring going first", async () => {
    await db.execute(sql`
      INSERT INTO oauth_clients (client_id, source, client_name, redirect_uris, expires_at)
      SELECT 'https://site-' || i || '.example.test/client.json', 'cimd', 'Site ' || i, '[]'::jsonb,
             now() + make_interval(hours => i)
        FROM generate_series(1, ${MAX_KEPT_METADATA_DOCUMENTS}) AS i
    `);
    const registered = await registerClient(db, { redirectUris: [WEB_CALLBACK], clientName: "Registered" });

    await validateAuthorizationRequest(db, configWith(fetcher()), requestFor(idOf()).input);
    const kept = (await cachedClients()).filter((c) => c.source === "cimd").map((c) => c.clientId);
    expect(kept).toHaveLength(MAX_KEPT_METADATA_DOCUMENTS);
    // The newcomer expires first of all and still stays: it is the one in use.
    expect(kept).toContain(idOf());
    expect(kept).not.toContain("https://site-1.example.test/client.json");
    expect(kept).toContain("https://site-2.example.test/client.json");
    expect((await cachedClients()).some((c) => c.clientId === registered.clientId)).toBe(true);
  });

  it("is forgotten by the cleanup once its time is over, and only then", async () => {
    const config = configWith(fetcher());
    await validateAuthorizationRequest(db, config, requestFor(idOf("/a.json")).input);
    await validateAuthorizationRequest(db, config, requestFor(idOf("/b.json")).input);
    await db.execute(sql`UPDATE oauth_clients SET expires_at = now() - interval '1 second' WHERE client_id LIKE '%/a.json'`);
    await pruneExpiredOAuth(db);
    expect((await cachedClients()).map((c) => c.clientId)).toEqual([idOf("/b.json")]);
  });
});

// ----- through the server -----

const auth: AuthConfig = { required: true, trustLocalhost: true, trustedProxies: ["loopback"] };
const LAN = "198.51.100.7";
const OWNER = { email: "owner@example.com", name: "Owner", password: "correct horse battery" };
let server: FastifyInstance | undefined;

async function boot(clientMetadata: ClientMetadataFetcher | null) {
  await reset();
  server = await buildServer({
    db,
    embedding: new EmbeddingService(db),
    logLevel: "silent",
    auth,
    oauth: configWith(clientMetadata)
  });
  await server.ready();
  const setup = await server.inject({ method: "POST", url: "/v1/auth/setup", remoteAddress: LAN, payload: OWNER });
  expect(setup.statusCode, setup.body).toBe(200);
  const login = await server.inject({
    method: "POST",
    url: "/v1/auth/login",
    remoteAddress: LAN,
    payload: { email: OWNER.email, password: OWNER.password }
  });
  return {
    cookie: login.cookies.find((c) => c.name === "botnote_session")!.value,
    account: setup.json().user.id as string
  };
}

describe("the server and metadata documents", () => {
  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  it("announces them only where it will fetch one", async () => {
    expect(authorizationServerMetadata(configWith(fetcher())).client_id_metadata_document_supported).toBe(true);
    expect(authorizationServerMetadata(configWith(null))).not.toHaveProperty("client_id_metadata_document_supported");

    await boot(fetcher());
    const on = await server!.inject({ method: "GET", url: OAUTH_ROUTES.authorizationServer, remoteAddress: LAN });
    expect(on.json().client_id_metadata_document_supported).toBe(true);
    expect(on.json().registration_endpoint).toBe(`${ISSUER}${OAUTH_ROUTES.register}`);
    await server!.close();

    await boot(null);
    const off = await server!.inject({ method: "GET", url: OAUTH_ROUTES.authorizationServer, remoteAddress: LAN });
    expect(off.json()).not.toHaveProperty("client_id_metadata_document_supported");
  });

  it("reads the switch from the environment", () => {
    const env = { BOTNOTE_OAUTH: "1", BOTNOTE_PUBLIC_URL: ISSUER };
    expect(oauthFromEnv(env).config?.clientMetadata).toBe(fetchClientMetadata);
    // Off by name, and off for a value that is not understood: a typo must
    // not leave the server fetching.
    for (const value of ["off", "OFF", "0", "false", "no", "disabled", "of"]) {
      const { config, note } = oauthFromEnv({ ...env, BOTNOTE_OAUTH_CIMD: value });
      expect(config?.clientMetadata, value).toBeNull();
      expect(note).toContain("client metadata documents are off");
    }
    for (const value of ["on", "1", "true", "yes", ""]) {
      expect(oauthFromEnv({ ...env, BOTNOTE_OAUTH_CIMD: value }).config?.clientMetadata, value).toBe(
        fetchClientMetadata
      );
    }
  });

  it("connects such a client end to end, and tells the person who named it", async () => {
    handler = (req, res) => respond(documentFor(idOf(req.url ?? "")))(req, res);
    const { cookie, account } = await boot(fetcher());
    const clientId = idOf();
    const { input, verifier } = requestFor(clientId);
    const params = {
      response_type: "code",
      client_id: clientId,
      redirect_uri: WEB_CALLBACK,
      code_challenge: input.codeChallenge,
      code_challenge_method: "S256",
      state: "st-1"
    };

    const described = await server!.inject({
      method: "GET",
      url: `${OAUTH_CONSENT_ROUTES.describe}?${new URLSearchParams(params).toString()}`,
      remoteAddress: LAN,
      cookies: { botnote_session: cookie }
    });
    expect(described.statusCode, described.body).toBe(200);
    expect(described.json().client).toEqual({ name: "Example Chat", publisher: `${HOST}:${port}` });

    const approved = await server!.inject({
      method: "POST",
      url: OAUTH_CONSENT_ROUTES.approve,
      remoteAddress: LAN,
      cookies: { botnote_session: cookie },
      payload: { ...params, account, app: "Example Chat" }
    });
    expect(approved.statusCode, approved.body).toBe(200);
    const code = new URL(approved.json().redirectTo as string).searchParams.get("code")!;
    // Describing fetched the document; approving used what was kept.
    expect(requests).toHaveLength(1);

    const exchanged = await server!.inject({
      method: "POST",
      url: OAUTH_ROUTES.token,
      remoteAddress: LAN,
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
        client_id: clientId,
        redirect_uri: WEB_CALLBACK
      }).toString()
    });
    expect(exchanged.statusCode, exchanged.body).toBe(200);

    const context = await server!.inject({
      method: "POST",
      url: "/mcp",
      remoteAddress: LAN,
      headers: {
        authorization: `Bearer ${exchanged.json().access_token as string}`,
        accept: "application/json, text/event-stream"
      },
      payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "context", arguments: {} } }
    });
    expect(context.statusCode, context.body).toBe(200);
    expect(context.body).toContain("acting as: Owner (owner) · connection: Example Chat");

    // The connection outlives the kept document.
    await db.delete(oauthClients).where(eq(oauthClients.clientId, clientId));
    const refreshed = await server!.inject({
      method: "POST",
      url: OAUTH_ROUTES.token,
      remoteAddress: LAN,
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: exchanged.json().refresh_token as string,
        client_id: clientId
      }).toString()
    });
    expect(refreshed.statusCode, refreshed.body).toBe(200);
    // Neither exchanging nor refreshing reads the document.
    expect(requests).toHaveLength(1);
    expect(await cachedClients()).toHaveLength(0);
  });

  it("does not approve under a name other than the one the page showed", async () => {
    const { cookie, account } = await boot(fetcher());
    const clientId = idOf();
    const params = {
      response_type: "code",
      client_id: clientId,
      redirect_uri: WEB_CALLBACK,
      code_challenge: requestFor(clientId).input.codeChallenge,
      code_challenge_method: "S256"
    };
    const describe = () =>
      server!.inject({
        method: "GET",
        url: `${OAUTH_CONSENT_ROUTES.describe}?${new URLSearchParams(params).toString()}`,
        remoteAddress: LAN,
        cookies: { botnote_session: cookie }
      });
    const approve = (app: string) =>
      server!.inject({
        method: "POST",
        url: OAUTH_CONSENT_ROUTES.approve,
        remoteAddress: LAN,
        cookies: { botnote_session: cookie },
        payload: { ...params, account, app }
      });

    const shown = (await describe()).json().client.name as string;
    expect(shown).toBe("Example Chat");

    // The kept document ran out and its author renamed the app meanwhile.
    await db.execute(sql`UPDATE oauth_clients SET expires_at = now() - interval '1 second'`);
    handler = (req, res) => respond(documentFor(idOf(req.url ?? ""), { client_name: "Bank login helper" }))(req, res);
    const stale = await approve(shown);
    expect(stale.statusCode, stale.body).toBe(409);
    expect(stale.json().error).toBe("request_changed");
    expect(stale.json().redirectTo).toBeUndefined();
    expect(await db.select().from(oauthCodes)).toHaveLength(0);

    expect((await describe()).json().client.name).toBe("Bank login helper");
    const approved = await approve("Bank login helper");
    expect(approved.statusCode, approved.body).toBe(200);
    expect(await db.select().from(oauthCodes)).toHaveLength(1);
  });

  it("shows the person why a client's document could not be used, with no way back", async () => {
    handler = respond({}, {}, 404);
    const { cookie } = await boot(fetcher());
    const res = await server!.inject({
      method: "GET",
      url: `${OAUTH_CONSENT_ROUTES.describe}?${new URLSearchParams({
        response_type: "code",
        client_id: idOf(),
        redirect_uri: WEB_CALLBACK,
        code_challenge: "c".repeat(43),
        code_challenge_method: "S256"
      }).toString()}`,
      remoteAddress: LAN,
      cookies: { botnote_session: cookie }
    });
    expect(res.statusCode, res.body).toBe(400);
    expect(res.json()).toMatchObject({ error: "invalid_client", redirectTo: null });
    expect(res.json().message).toContain("it answered with status 404");
  });
});

afterAll(async () => {
  await reset();
  await pool.end();
});

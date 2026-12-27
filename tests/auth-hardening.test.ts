import { sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import net from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { authConfigFromEnv, requestOrigin, type AuthConfig } from "../src/rest/auth.js";
import { buildServer } from "../src/rest/server.js";
import { EmbeddingService } from "../src/service/embedding.js";
import { createToken } from "../src/service/tokens.js";
import { createTestDb, ensureOwner, TEST_OWNER } from "./test_db.js";

const { db, pool } = createTestDb();
const embedding = new EmbeddingService(db);

const LAN_PEER = "192.168.1.20";
const LOOPBACK = "127.0.0.1";
const PASSWORD = "hardening-test-password";

const enforcing: AuthConfig = { required: true, trustLocalhost: true, trustedProxies: ["loopback"] };
const strict: AuthConfig = { required: true, trustLocalhost: false, trustedProxies: ["loopback"] };

let server: FastifyInstance;
let bearer: string;
const extra: FastifyInstance[] = [];

async function build(opts: Partial<Parameters<typeof buildServer>[0]> = {}): Promise<FastifyInstance> {
  await ensureOwner(db);
  const app = await buildServer({ db, embedding, logLevel: "silent", auth: enforcing, ...opts });
  extra.push(app);
  return app;
}

async function sessionCookie(app: FastifyInstance = server): Promise<string> {
  const login = await app.inject({
    method: "POST",
    url: "/v1/auth/login",
    remoteAddress: LAN_PEER,
    payload: { email: TEST_OWNER.email, password: TEST_OWNER.password }
  });
  const cookie = login.cookies.find((c) => c.name === "botnote_session");
  expect(cookie, login.body).toBeDefined();
  return cookie!.value;
}

beforeAll(async () => {
  await db.execute(sql`TRUNCATE users, tokens, sessions RESTART IDENTITY CASCADE`);
  process.env.BOTNOTE_PASSWORD = PASSWORD;
  const owner = await ensureOwner(db);
  server = await buildServer({ db, embedding, logLevel: "silent", auth: enforcing });
  await server.ready();
  bearer = (await createToken(owner, db, { name: "hardening-test" })).plaintext;
});

afterEach(async () => {
  await Promise.all(extra.splice(0).map((app) => app.close()));
  delete process.env.BOTNOTE_PUBLIC_URL;
  delete process.env.BOTNOTE_ENABLE_SWAGGER;
});

afterAll(async () => {
  delete process.env.BOTNOTE_PASSWORD;
  await server?.close();
  await pool.end();
});

/** One request written to the socket as text, so the request target reaches
 *  the server exactly as given. inject() and fetch() both rewrite it. */
function rawRequest(port: number, head: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, LOOPBACK, () => sock.write(`${head}\r\nConnection: close\r\n\r\n`));
    let buf = "";
    sock.on("data", (chunk) => (buf += chunk));
    sock.on("error", reject);
    sock.on("end", () => {
      const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(buf)?.[1] ?? 0);
      resolve({ status, body: buf.slice(buf.indexOf("\r\n\r\n") + 4) });
    });
  });
}

describe("C-1: the gate follows the matched route, not the text of the request target", () => {
  const ENCODED: Array<["GET" | "POST", string]> = [
    ["GET", "/%761/projects"],
    ["GET", "/v%31/auth/whoami"],
    ["GET", "/%761/export"],
    ["POST", "/%6dcp"],
    ["GET", "/%76%31/projects"],
    ["GET", "/v1/%70rojects"],
    ["GET", "/%761/auth/device/BCDFGHJK"],
    ["POST", "/%761/tokens"]
  ];

  it("rejects percent-encoded spellings of gated routes from an anonymous caller", async () => {
    for (const [method, url] of ENCODED) {
      const res = await server.inject({ method, url, remoteAddress: LAN_PEER, payload: method === "POST" ? {} : undefined });
      expect(res.statusCode, `${method} ${url}`).toBe(401);
      expect(res.json().error, `${method} ${url}`).toBe("unauthenticated");
    }
  });

  it("rejects them from loopback too when loopback is not trusted", async () => {
    const app = await build({ auth: strict });
    for (const [method, url] of ENCODED) {
      const res = await app.inject({ method, url, remoteAddress: LOOPBACK, payload: method === "POST" ? {} : undefined });
      expect(res.statusCode, `${method} ${url}`).toBe(401);
    }
  });

  it("serves the same spellings to a caller who does present a credential", async () => {
    const res = await server.inject({
      method: "GET",
      url: "/%761/projects",
      remoteAddress: LAN_PEER,
      headers: { authorization: `Bearer ${bearer}` }
    });
    expect(res.statusCode).toBe(200);
    expect(Array.isArray(res.json())).toBe(true);
  });

  it("rejects an absolute-form request target, with or without a credential", async () => {
    const app = await build({ auth: strict });
    await app.listen({ port: 0, host: LOOPBACK });
    const port = (app.server.address() as net.AddressInfo).port;
    const host = `Host: 127.0.0.1:${port}`;

    for (const target of [
      `http://127.0.0.1:${port}/v1/projects`,
      `https://127.0.0.1:${port}/v1/projects`,
      `http://127.0.0.1:${port}/v1/export`,
      `http://attacker.example/v1/auth/whoami`
    ]) {
      const anonymous = await rawRequest(port, `GET ${target} HTTP/1.1\r\n${host}`);
      expect([400, 401], target).toContain(anonymous.status);
      expect(anonymous.body, target).not.toContain('"key"');
      const withToken = await rawRequest(port, `GET ${target} HTTP/1.1\r\n${host}\r\nAuthorization: Bearer ${bearer}`);
      expect(withToken.status, target).toBe(400);
    }

    const encoded = await rawRequest(port, `GET /%761/projects HTTP/1.1\r\n${host}`);
    expect(encoded.status).toBe(401);
    const plain = await rawRequest(port, `GET /v1/projects HTTP/1.1\r\n${host}\r\nAuthorization: Bearer ${bearer}`);
    expect(plain.status).toBe(200);
  });

  it("denies by default: a route nobody listed as public needs a credential, whatever its path", async () => {
    const app = await build();
    app.get("/v1/added-later", async (req) => ({ workspace: req.scope.workspaceId }));
    app.get("/internal/added-later", async (req) => ({ workspace: req.scope.workspaceId }));
    await app.ready();
    for (const url of ["/v1/added-later", "/internal/added-later", "/internal/%61dded-later"]) {
      const anonymous = await app.inject({ method: "GET", url, remoteAddress: LAN_PEER });
      expect(anonymous.statusCode, url).toBe(401);
      const known = await app.inject({
        method: "GET",
        url,
        remoteAddress: LAN_PEER,
        headers: { authorization: `Bearer ${bearer}` }
      });
      expect(known.statusCode, url).toBe(200);
    }
  });

  it("gives a public route no scope to act with", async () => {
    const app = await build();
    let seen: unknown = "unset";
    app.addHook("preHandler", async (req) => {
      if (req.url === "/health") seen = req.scope;
    });
    await app.ready();
    expect((await app.inject({ method: "GET", url: "/health", remoteAddress: LAN_PEER })).statusCode).toBe(200);
    expect(seen).toBeNull();
  });

  it("keeps the public routes open and the user-code routes next to them closed", async () => {
    const open: Array<["GET" | "POST", string, number]> = [
      ["GET", "/health", 200],
      ["GET", "/setup.md", 200],
      ["GET", "/v1/auth/status", 200],
      ["POST", "/v1/auth/logout", 200],
      ["POST", "/v1/auth/device/token", 400],
      ["POST", "/v1/auth/invite/lookup", 400]
    ];
    for (const [method, url, status] of open) {
      const res = await server.inject({ method, url, remoteAddress: LAN_PEER, payload: method === "POST" ? {} : undefined });
      expect(res.statusCode, `${method} ${url}`).toBe(status);
    }
    const closed: Array<["GET" | "POST", string]> = [
      ["GET", "/v1/auth/whoami"],
      ["GET", "/v1/auth/device/BCDFGHJK"],
      ["POST", "/v1/auth/device/BCDFGHJK/approve"],
      ["GET", "/v1/auth/login"],
      ["POST", "/v1/auth/status"],
      ["POST", "/v1/auth/password"],
      ["GET", "/v1/setup/status"]
    ];
    for (const [method, url] of closed) {
      const res = await server.inject({ method, url, remoteAddress: LAN_PEER, payload: method === "POST" ? {} : undefined });
      expect(res.statusCode, `${method} ${url}`).toBe(401);
    }
  });

  it("answers 401, not 404, to an anonymous caller probing for API routes, encoded or not", async () => {
    for (const url of ["/v1/no-such-route", "/%761/no-such-route", "/v1/projects/x/y/z", "/mcp/extra"]) {
      const anonymous = await server.inject({ method: "GET", url, remoteAddress: LAN_PEER });
      expect(anonymous.statusCode, url).toBe(401);
      const known = await server.inject({
        method: "GET",
        url,
        remoteAddress: LAN_PEER,
        headers: { authorization: `Bearer ${bearer}` }
      });
      expect(known.statusCode, url).toBe(404);
    }
    const page = await server.inject({ method: "GET", url: "/no-such-page", remoteAddress: LAN_PEER });
    expect(page.statusCode).not.toBe(401);
  });

  it("counts an encoded API path against the rate limit and still exempts /health", async () => {
    const app = await build({ rateLimitMax: 3 });
    const headers = { authorization: `Bearer ${bearer}` };
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) {
      statuses.push((await app.inject({ method: "GET", url: "/%761/projects", remoteAddress: LAN_PEER, headers })).statusCode);
    }
    expect(statuses).toEqual([200, 200, 200, 429, 429]);
    for (let i = 0; i < 6; i++) {
      expect((await app.inject({ method: "GET", url: "/health", remoteAddress: LAN_PEER })).statusCode).toBe(200);
    }
    // A path that only looks like the probe gets no exemption.
    const lookalike = await app.inject({ method: "GET", url: "/health?/../v1/projects", remoteAddress: LAN_PEER });
    expect(lookalike.statusCode).toBe(200);
    expect(lookalike.json().ok).toBe(true);
  });
});

describe("H-2: loopback trust needs a Host header that names this machine", () => {
  const fake = (host: string | undefined, headers: Record<string, string> = {}) => ({
    headers: { ...(host === undefined ? {} : { host }), ...headers },
    socket: { remoteAddress: LOOPBACK },
    ip: LOOPBACK
  });

  it("classifies a loopback peer by the host it asked for", () => {
    for (const host of ["localhost", "localhost:4280", "LOCALHOST:4280", "127.0.0.1:4280", "[::1]:4280", "[::1]"]) {
      expect(requestOrigin(fake(host), enforcing), host).toBe("local");
    }
    for (const host of [
      "rebind.attacker.example:4280",
      "attacker.example",
      "localhost.attacker.example:4280",
      "127.0.0.1.attacker.example",
      "notlocalhost",
      "127.0.0.2:4280",
      "localhost:4280@attacker.example",
      "attacker.example:4280#localhost",
      "",
      undefined
    ]) {
      expect(requestOrigin(fake(host), enforcing), String(host)).toBe("direct");
    }
  });

  it("does not let a page vouch for itself through x-forwarded-host", () => {
    expect(
      requestOrigin(fake("rebind.attacker.example:4280", { "x-forwarded-host": "localhost:4280" }), enforcing)
    ).toBe("direct");
  });

  it("answers 401 to a rebound host name on loopback, on /v1 and on /mcp", async () => {
    const headers = { host: "rebind.attacker.example:4280" };
    const projects = await server.inject({ method: "GET", url: "/v1/projects", remoteAddress: LOOPBACK, headers });
    expect(projects.statusCode).toBe(401);
    const whoami = await server.inject({ method: "GET", url: "/v1/auth/whoami", remoteAddress: LOOPBACK, headers });
    expect(whoami.statusCode).toBe(401);
    const forwardedHost = await server.inject({
      method: "GET",
      url: "/v1/projects",
      remoteAddress: LOOPBACK,
      headers: { ...headers, "x-forwarded-host": "localhost:4280" }
    });
    expect(forwardedHost.statusCode).toBe(401);
    const mcp = await server.inject({
      method: "POST",
      url: "/mcp",
      remoteAddress: LOOPBACK,
      headers: { ...headers, accept: "application/json, text/event-stream" },
      payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_projects", arguments: {} } }
    });
    expect(mcp.statusCode).toBe(401);
  });

  it("still trusts the same peer when it asks for this machine, and a token works under any host", async () => {
    for (const host of ["localhost:4280", "127.0.0.1:4280", "[::1]:4280"]) {
      const res = await server.inject({ method: "GET", url: "/v1/auth/whoami", remoteAddress: LOOPBACK, headers: { host } });
      expect(res.statusCode, host).toBe(200);
      expect(res.json(), host).toMatchObject({ via: "trusted_origin", origin: "local" });
    }
    const withToken = await server.inject({
      method: "GET",
      url: "/v1/auth/whoami",
      remoteAddress: LOOPBACK,
      headers: { host: "notes.example.com", authorization: `Bearer ${bearer}` }
    });
    expect(withToken.statusCode).toBe(200);
    expect(withToken.json()).toMatchObject({ via: "bearer", origin: "direct" });
  });

  it("runs an MCP tool's inner REST calls under the host the caller used", async () => {
    const res = await server.inject({
      method: "POST",
      url: "/mcp",
      remoteAddress: LOOPBACK,
      headers: { host: "127.0.0.1:4280", accept: "application/json, text/event-stream" },
      payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_projects", arguments: {} } }
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.payload).result.isError).toBeFalsy();
  });
});

describe("M-5: a public URL turns the loopback default off", () => {
  it("defaults BOTNOTE_TRUST_LOCALHOST by where the instance is published", () => {
    expect(authConfigFromEnv({}).trustLocalhost).toBe(true);
    expect(authConfigFromEnv({ BOTNOTE_PUBLIC_URL: "http://127.0.0.1:4280" }).trustLocalhost).toBe(true);
    expect(authConfigFromEnv({ BOTNOTE_PUBLIC_URL: "http://localhost:4280" }).trustLocalhost).toBe(true);
    expect(authConfigFromEnv({ BOTNOTE_PUBLIC_URL: "https://notes.example.com" }).trustLocalhost).toBe(false);
    expect(authConfigFromEnv({ BOTNOTE_PUBLIC_URL: "http://192.168.1.10:4280" }).trustLocalhost).toBe(false);
    // Compose passes an unset variable through as an empty string.
    expect(
      authConfigFromEnv({ BOTNOTE_PUBLIC_URL: "https://notes.example.com", BOTNOTE_TRUST_LOCALHOST: "" }).trustLocalhost
    ).toBe(false);
  });

  it("honours an explicit BOTNOTE_TRUST_LOCALHOST either way", () => {
    const publicUrl = { BOTNOTE_PUBLIC_URL: "https://notes.example.com" };
    expect(authConfigFromEnv({ ...publicUrl, BOTNOTE_TRUST_LOCALHOST: "1" }).trustLocalhost).toBe(true);
    expect(authConfigFromEnv({ ...publicUrl, BOTNOTE_TRUST_LOCALHOST: "true" }).trustLocalhost).toBe(true);
    expect(authConfigFromEnv({ BOTNOTE_TRUST_LOCALHOST: "0" }).trustLocalhost).toBe(false);
    expect(authConfigFromEnv({ BOTNOTE_TRUST_LOCALHOST: "false" }).trustLocalhost).toBe(false);
  });

  it("accepts the host name of a loopback public URL as this machine", async () => {
    const cfg = authConfigFromEnv({ BOTNOTE_PUBLIC_URL: "http://botnote.localhost:4280", BOTNOTE_REQUIRE_AUTH: "1" });
    expect(cfg.localHosts).toEqual(["botnote.localhost"]);
    const app = await build({ auth: cfg });
    const named = await app.inject({
      method: "GET",
      url: "/v1/projects",
      remoteAddress: LOOPBACK,
      headers: { host: "botnote.localhost:4280" }
    });
    expect(named.statusCode).toBe(200);
    const other = await app.inject({
      method: "GET",
      url: "/v1/projects",
      remoteAddress: LOOPBACK,
      headers: { host: "other.localhost:4280" }
    });
    expect(other.statusCode).toBe(401);
    expect(authConfigFromEnv({ BOTNOTE_PUBLIC_URL: "https://notes.example.com" }).localHosts).toEqual([]);
  });

  it("does not take a name that merely starts with 127. for this machine", () => {
    for (const url of ["http://127.example.com", "http://127.0.0.1.nip.io:4280"]) {
      const cfg = authConfigFromEnv({ BOTNOTE_PUBLIC_URL: url });
      expect(cfg, url).toMatchObject({ required: true, trustLocalhost: false, localHosts: [] });
    }
    for (const url of ["http://127.0.0.1:4280", "http://127.8.8.8", "http://[::1]:4280", "http://localhost:4280"]) {
      const cfg = authConfigFromEnv({ BOTNOTE_PUBLIC_URL: url });
      expect(cfg, url).toMatchObject({ required: false, trustLocalhost: true });
      expect(cfg.localHosts, url).toHaveLength(1);
    }
  });

  it("asks a same-host reverse proxy's visitors for a credential, even one that adds no forwarded header", async () => {
    const app = await build({ auth: authConfigFromEnv({ BOTNOTE_PUBLIC_URL: "https://notes.example.com" }) });
    for (const host of ["notes.example.com", "127.0.0.1:4280", "localhost:4280"]) {
      const res = await app.inject({ method: "GET", url: "/v1/projects", remoteAddress: LOOPBACK, headers: { host } });
      expect(res.statusCode, host).toBe(401);
    }
    const withToken = await app.inject({
      method: "GET",
      url: "/v1/projects",
      remoteAddress: LOOPBACK,
      headers: { host: "notes.example.com", authorization: `Bearer ${bearer}` }
    });
    expect(withToken.statusCode).toBe(200);
  });
});

describe("I-3: a write that rides on the browser's own authority must come from the web UI", () => {
  const HOST = "notes.example.com";
  const task = (app: FastifyInstance, headers: Record<string, string>, cookie?: string, remoteAddress = LAN_PEER) =>
    app.inject({
      method: "POST",
      url: "/v1/tasks",
      remoteAddress,
      headers: { host: HOST, ...headers },
      ...(cookie ? { cookies: { botnote_session: cookie } } : {}),
      payload: { title: "origin check" }
    });

  it("refuses a cookie-authenticated write from another origin", async () => {
    const cookie = await sessionCookie();
    for (const origin of [
      "https://evil.example",
      "https://notes.example.com.evil.example",
      "https://evil.example:443",
      "http://notes.example.com:8080",
      "null"
    ]) {
      const res = await task(server, { origin }, cookie);
      expect(res.statusCode, origin).toBe(403);
      expect(res.json().error, origin).toBe("cross_origin_request");
    }
    const viaReferer = await task(server, { referer: "https://evil.example/page?x=1" }, cookie);
    expect(viaReferer.statusCode).toBe(403);
    const badReferer = await task(server, { referer: "not a url" }, cookie);
    expect(badReferer.statusCode).toBe(403);
  });

  it("covers every state-changing method and leaves reads alone", async () => {
    const cookie = await sessionCookie();
    const created = (await task(server, {}, cookie)).json().id as string;
    const cross = { host: HOST, origin: "https://evil.example" };
    const cookies = { botnote_session: cookie };
    const attempts: Array<["PATCH" | "DELETE" | "PUT" | "POST", string, unknown]> = [
      ["PATCH", `/v1/entities/${created}`, { title: "changed" }],
      ["DELETE", `/v1/entities/${created}`, undefined],
      ["PUT", "/v1/auth/avatar", { image: "x" }],
      ["POST", "/v1/tokens", { name: "stolen" }]
    ];
    for (const [method, url, payload] of attempts) {
      const res = await server.inject({ method, url, remoteAddress: LAN_PEER, headers: cross, cookies, payload: payload as never });
      expect(res.statusCode, `${method} ${url}`).toBe(403);
      expect(res.json().error, `${method} ${url}`).toBe("cross_origin_request");
    }
    const read = await server.inject({ method: "GET", url: `/v1/entities/${created}`, remoteAddress: LAN_PEER, headers: cross, cookies });
    expect(read.statusCode).toBe(200);
    expect(read.json().title).toBe("origin check");
  });

  it("accepts the web UI's own origin, by request host, whatever the scheme the proxy reports", async () => {
    const cookie = await sessionCookie();
    for (const headers of [
      { origin: `https://${HOST}` },
      { origin: `http://${HOST}` },
      { origin: `HTTPS://${HOST.toUpperCase()}` },
      { referer: `https://${HOST}/p/BOT` }
    ]) {
      const res = await task(server, headers, cookie);
      expect(res.statusCode, JSON.stringify(headers)).toBe(200);
    }
    const withPort = await server.inject({
      method: "POST",
      url: "/v1/tasks",
      remoteAddress: LAN_PEER,
      headers: { host: "192.168.1.10:4280", origin: "http://192.168.1.10:4280" },
      cookies: { botnote_session: cookie },
      payload: { title: "lan origin" }
    });
    expect(withPort.statusCode).toBe(200);
  });

  it("accepts a client that states no origin at all", async () => {
    const cookie = await sessionCookie();
    expect((await task(server, {}, cookie)).statusCode).toBe(200);
  });

  it("leaves a bearer token unaffected by Origin", async () => {
    const res = await task(server, { origin: "https://evil.example", authorization: `Bearer ${bearer}` });
    expect(res.statusCode).toBe(200);
    // A token the server does not know earns no exemption.
    const cookie = await sessionCookie();
    const unknown = await task(server, { origin: "https://evil.example", authorization: "Bearer bn_not_a_real_token" }, cookie);
    expect(unknown.statusCode).toBe(403);
  });

  it("applies to trusted loopback and to the sign-in routes, which also act without a token", async () => {
    const loopback = await server.inject({
      method: "POST",
      url: "/v1/tasks",
      remoteAddress: LOOPBACK,
      headers: { host: "127.0.0.1:4280", origin: "https://evil.example" },
      payload: { title: "from a page the user has open" }
    });
    expect(loopback.statusCode).toBe(403);
    const sameSite = await server.inject({
      method: "POST",
      url: "/v1/tasks",
      remoteAddress: LOOPBACK,
      headers: { host: "127.0.0.1:4280", origin: "http://127.0.0.1:4280" },
      payload: { title: "from the local web UI" }
    });
    expect(sameSite.statusCode).toBe(200);
    // Another local dev server shares the cookie jar of 127.0.0.1 but not the origin.
    const otherPort = await server.inject({
      method: "POST",
      url: "/v1/tasks",
      remoteAddress: LOOPBACK,
      headers: { host: "127.0.0.1:4280", origin: "http://127.0.0.1:3000" },
      payload: { title: "from another local app" }
    });
    expect(otherPort.statusCode).toBe(403);

    const login = await server.inject({
      method: "POST",
      url: "/v1/auth/login",
      remoteAddress: LAN_PEER,
      headers: { host: HOST, origin: "https://evil.example" },
      payload: { email: TEST_OWNER.email, password: TEST_OWNER.password }
    });
    expect(login.statusCode).toBe(403);
    expect(login.cookies).toHaveLength(0);
  });

  it("accepts BOTNOTE_PUBLIC_URL as the origin behind a proxy that rewrites Host", async () => {
    process.env.BOTNOTE_PUBLIC_URL = "https://public.example.com";
    const app = await build();
    const cookie = await sessionCookie(app);
    const upstream = { host: "botnote:4280" };
    const own = await app.inject({
      method: "POST",
      url: "/v1/tasks",
      remoteAddress: LAN_PEER,
      headers: { ...upstream, origin: "https://public.example.com" },
      cookies: { botnote_session: cookie },
      payload: { title: "through the proxy" }
    });
    expect(own.statusCode).toBe(200);
    const other = await app.inject({
      method: "POST",
      url: "/v1/tasks",
      remoteAddress: LAN_PEER,
      headers: { ...upstream, origin: "https://evil.example" },
      cookies: { botnote_session: cookie },
      payload: { title: "through the proxy" }
    });
    expect(other.statusCode).toBe(403);
    expect(other.json().message).toContain("BOTNOTE_PUBLIC_URL");
  });
});

describe("I-2: the API description is served only when asked for", () => {
  const anonymous = (app: FastifyInstance, url: string) => app.inject({ method: "GET", url, remoteAddress: LAN_PEER });
  const known = (app: FastifyInstance, url: string) =>
    app.inject({ method: "GET", url, remoteAddress: LAN_PEER, headers: { authorization: `Bearer ${bearer}` } });

  it("is off by default, with NODE_ENV unset as under a bare `botnote serve`", async () => {
    const previous = process.env.NODE_ENV;
    delete process.env.NODE_ENV;
    try {
      const app = await build();
      for (const url of ["/docs", "/docs/", "/docs/json", "/docs/yaml", "/docs/static/index.html"]) {
        const res = await known(app, url);
        expect(res.statusCode, url).toBe(404);
        expect(res.payload, url).not.toContain("openapi");
      }
    } finally {
      if (previous !== undefined) process.env.NODE_ENV = previous;
    }
  });

  it("is off for values that do not ask for it", async () => {
    for (const value of ["0", "false", "", "no"]) {
      process.env.BOTNOTE_ENABLE_SWAGGER = value;
      const app = await build();
      expect((await known(app, "/docs/json")).statusCode, value).toBe(404);
    }
  });

  it("is on with BOTNOTE_ENABLE_SWAGGER, in production too, and sits behind the gate", async () => {
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      for (const value of ["1", "true", "TRUE"]) {
        process.env.BOTNOTE_ENABLE_SWAGGER = value;
        const app = await build();
        const spec = await known(app, "/docs/json");
        expect(spec.statusCode, value).toBe(200);
        expect(spec.json().paths["/v1/projects"], value).toBeDefined();
        expect((await anonymous(app, "/docs/json")).statusCode, value).toBe(401);
        expect((await anonymous(app, "/docs")).statusCode, value).toBe(401);
      }
    } finally {
      if (previous === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previous;
    }
  });
});

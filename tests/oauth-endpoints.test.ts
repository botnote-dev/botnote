import { createHash, randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { corsOrigins } from "../src/config.js";
import { DEFAULT_WORKSPACE_ID, oauthClients, tokens, users } from "../src/db/schema.js";
import { addressGroup, type AuthConfig } from "../src/rest/auth.js";
import { OAUTH_ROUTES, oauthFromEnv } from "../src/rest/oauth.js";
import { buildServer } from "../src/rest/server.js";
import { EmbeddingService } from "../src/service/embedding.js";
import {
  ACCESS_TOKEN_TTL_SECONDS,
  consumeAccessToken,
  findClient,
  issueAuthorizationCode,
  validateAuthorizationRequest,
  type OAuthConfig
} from "../src/service/oauth.js";
import { scopeFor, type Scope } from "../src/service/scope.js";
import { createTestDb } from "./test_db.js";

const { db, pool } = createTestDb();
const embedding = new EmbeddingService(db);

const ISSUER = "https://notes.example.com";
const oauth: OAuthConfig = { issuer: ISSUER, resource: `${ISSUER}/mcp` };
const auth: AuthConfig = { required: true, trustLocalhost: true, trustedProxies: ["loopback"] };
const CLIENT_ADDRESS = "198.51.100.7";
const OTHER_ORIGIN = "https://inspector.example.org";
const OWNER = { email: "owner@example.com", name: "Owner", password: "correct horse battery" };
const CALLBACK = "https://chat.example.com/api/mcp/auth_callback";
const FORM = "application/x-www-form-urlencoded";

let server: FastifyInstance;

async function reset() {
  await db.execute(sql`TRUNCATE users, tokens, sessions, oauth_clients, oauth_codes RESTART IDENTITY CASCADE`);
}

interface CallOptions {
  from?: string;
  headers?: Record<string, string>;
  json?: unknown;
  form?: Record<string, string> | string;
}

function call(method: "GET" | "HEAD" | "POST" | "OPTIONS", url: string, opts: CallOptions = {}) {
  const headers: Record<string, string> = { ...opts.headers };
  let payload: string | undefined;
  if (opts.form !== undefined) {
    headers["content-type"] = FORM;
    payload = typeof opts.form === "string" ? opts.form : new URLSearchParams(opts.form).toString();
  } else if (opts.json !== undefined) {
    headers["content-type"] = "application/json";
    payload = typeof opts.json === "string" ? opts.json : JSON.stringify(opts.json);
  }
  return server.inject({
    method,
    url,
    remoteAddress: opts.from ?? CLIENT_ADDRESS,
    headers,
    ...(payload === undefined ? {} : { payload })
  });
}

async function boot(opts: { oauth?: OAuthConfig | null; withOwner?: boolean } = {}) {
  await server?.close();
  await reset();
  server = await buildServer({
    db,
    embedding,
    logLevel: "silent",
    auth,
    oauth: opts.oauth === undefined ? oauth : opts.oauth
  });
  await server.ready();
  if (opts.withOwner ?? true) await createOwner();
}

async function createOwner() {
  const res = await call("POST", "/v1/auth/setup", { json: OWNER });
  expect(res.statusCode, res.body).toBe(200);
}

async function ownerScope(): Promise<Scope> {
  const [owner] = await db.select().from(users);
  return scopeFor(DEFAULT_WORKSPACE_ID, { userId: owner!.id, role: "owner" });
}

async function register(body: Record<string, unknown> = {}, opts: CallOptions = {}) {
  return call("POST", OAUTH_ROUTES.register, {
    ...opts,
    json: { client_name: "Chat", redirect_uris: [CALLBACK], ...body }
  });
}

/** Registers a client and stands in for the consent page: the owner approves. */
async function approved() {
  const registered = await register();
  expect(registered.statusCode, registered.body).toBe(201);
  const clientId = registered.json().client_id as string;
  const verifier = randomBytes(32).toString("base64url");
  const request = await validateAuthorizationRequest(db, oauth, {
    responseType: "code",
    clientId,
    redirectUri: CALLBACK,
    codeChallenge: createHash("sha256").update(verifier).digest("base64url"),
    codeChallengeMethod: "S256",
    resource: oauth.resource
  });
  const { code } = await issueAuthorizationCode(await ownerScope(), db, request);
  return { clientId, code, verifier };
}

function exchangeForm(a: { clientId: string; code: string; verifier: string }): Record<string, string> {
  return {
    grant_type: "authorization_code",
    code: a.code,
    code_verifier: a.verifier,
    client_id: a.clientId,
    redirect_uri: CALLBACK,
    resource: oauth.resource
  };
}

async function connected() {
  const a = await approved();
  const res = await call("POST", OAUTH_ROUTES.token, { form: exchangeForm(a) });
  expect(res.statusCode, res.body).toBe(200);
  const body = res.json() as { access_token: string; refresh_token: string };
  return { clientId: a.clientId, accessToken: body.access_token, refreshToken: body.refresh_token };
}

function expectOAuthError(res: Awaited<ReturnType<typeof call>>, status: number, error: string) {
  expect(res.statusCode, res.body).toBe(status);
  const body = res.json();
  expect(body.error).toBe(error);
  expect(typeof body.error_description).toBe("string");
  expect(body.message).toBeUndefined();
}

beforeEach(() => boot());

afterAll(async () => {
  await server?.close();
  await reset();
  await pool.end();
});

describe("discovery documents", () => {
  it("describe the protected resource at both well-known addresses", async () => {
    for (const path of [OAUTH_ROUTES.protectedResourceOfMcp, OAUTH_ROUTES.protectedResource]) {
      const res = await call("GET", path);
      expect(res.statusCode, path).toBe(200);
      expect(res.headers["content-type"]).toContain("application/json");
      expect(res.json()).toEqual({
        resource: `${ISSUER}/mcp`,
        authorization_servers: [ISSUER],
        scopes_supported: ["botnote"],
        bearer_methods_supported: ["header"],
        resource_name: "botnote"
      });
    }
    expect(OAUTH_ROUTES.protectedResourceOfMcp).toBe("/.well-known/oauth-protected-resource/mcp");
  });

  it("describe the authorization server", async () => {
    const res = await call("GET", "/.well-known/oauth-authorization-server");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/oauth/authorize`,
      token_endpoint: `${ISSUER}/oauth/token`,
      registration_endpoint: `${ISSUER}/oauth/register`,
      revocation_endpoint: `${ISSUER}/oauth/revoke`,
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      revocation_endpoint_auth_methods_supported: ["none"],
      scopes_supported: ["botnote", "offline_access"],
      authorization_response_iss_parameter_supported: true
    });
    expect((await call("HEAD", "/.well-known/oauth-authorization-server")).statusCode).toBe(200);
  });

  it("take every address from the configured issuer, never from the request", async () => {
    const res = await call("GET", OAUTH_ROUTES.authorizationServer, {
      headers: { host: "evil.example.net", "x-forwarded-host": "evil.example.net", "x-forwarded-proto": "http" }
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain("evil.example.net");
    expect(res.json().issuer).toBe(ISSUER);
  });
});

describe("when OAuth is not offered", () => {
  const endpoints: Array<["GET" | "POST", string]> = [
    ["GET", OAUTH_ROUTES.protectedResource],
    ["GET", OAUTH_ROUTES.protectedResourceOfMcp],
    ["GET", OAUTH_ROUTES.authorizationServer],
    ["POST", OAUTH_ROUTES.register],
    ["POST", OAUTH_ROUTES.token],
    ["POST", OAUTH_ROUTES.revoke]
  ];

  async function expectAllMissing() {
    const answers = [];
    for (const [method, path] of endpoints) {
      answers.push(
        await call(method, path, {
          headers: { origin: OTHER_ORIGIN },
          ...(method === "POST" ? { json: { redirect_uris: [CALLBACK] } } : {})
        })
      );
    }
    // Neither the body, its type, nor how many requests came before shows
    // that a route is there.
    answers.push(
      await call("POST", OAUTH_ROUTES.register, { json: "{not json" }),
      await call("POST", OAUTH_ROUTES.register, { json: { pad: "x".repeat(70_000) } }),
      await call("POST", OAUTH_ROUTES.token, { form: "a=1&a=2" }),
      await call("POST", OAUTH_ROUTES.revoke, { headers: { "content-type": "application/xml" } })
    );
    for (let i = 0; i < 35; i++) answers.push(await register());
    for (const res of answers) {
      expect(res.statusCode, res.body).toBe(404);
      expect(res.headers["content-type"]).toContain("application/json");
      expect(res.json()).toMatchObject({ error: "not_found" });
      expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    }
    const preflight = await call("OPTIONS", OAUTH_ROUTES.token, {
      headers: { origin: OTHER_ORIGIN, "access-control-request-method": "POST" }
    });
    expect(preflight.headers["access-control-allow-origin"]).toBeUndefined();
    expect(await db.select().from(oauthClients)).toHaveLength(0);
  }

  it("answers 404 everywhere when it is switched off", async () => {
    await boot({ oauth: null });
    await expectAllMissing();
  });

  it("answers 404 until the instance has an account, then serves without a restart", async () => {
    await boot({ withOwner: false });
    await expectAllMissing();
    await createOwner();
    expect((await call("GET", OAUTH_ROUTES.authorizationServer)).statusCode).toBe(200);
    expect((await register()).statusCode).toBe(201);
  });

  describe("from the environment", () => {
    afterEach(() => vi.unstubAllEnvs());

    const fromEnvironment = async (env: Record<string, string>) => {
      for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
      await server.close();
      server = await buildServer({ db, embedding, logLevel: "silent", auth });
      return call("GET", OAUTH_ROUTES.authorizationServer);
    };

    it("is offered by a server built without the option when its public URL is an https address", async () => {
      const res = await fromEnvironment({ BOTNOTE_OAUTH: "", BOTNOTE_PUBLIC_URL: "https://env.example.com" });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().issuer).toBe("https://env.example.com");
    });

    it("is not offered by such a server when switched off, or at a plain http address", async () => {
      const off = await fromEnvironment({ BOTNOTE_OAUTH: "0", BOTNOTE_PUBLIC_URL: "https://env.example.com" });
      expect(off.statusCode).toBe(404);
      const http = await fromEnvironment({ BOTNOTE_OAUTH: "", BOTNOTE_PUBLIC_URL: "http://192.168.1.20:4280" });
      expect(http.statusCode).toBe(404);
      const local = await fromEnvironment({ BOTNOTE_OAUTH: "", BOTNOTE_PUBLIC_URL: "http://localhost:4280" });
      expect(local.statusCode).toBe(404);
    });

    it("is offered at an http address of this machine when asked for by name", async () => {
      const res = await fromEnvironment({ BOTNOTE_OAUTH: "1", BOTNOTE_PUBLIC_URL: "http://localhost:4280" });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().issuer).toBe("http://localhost:4280");
    });
  });
});

describe("cross-origin access", () => {
  const preflight = (path: string, origin: string) =>
    call("OPTIONS", path, {
      headers: {
        origin,
        "access-control-request-method": "POST",
        "access-control-request-headers": "content-type,mcp-protocol-version"
      }
    });

  it("lets a page on any origin read the endpoints, without credentials", async () => {
    const doc = await call("GET", OAUTH_ROUTES.authorizationServer, { headers: { origin: OTHER_ORIGIN } });
    expect(doc.headers["access-control-allow-origin"]).toBe("*");
    expect(doc.headers["access-control-allow-credentials"]).toBeUndefined();

    for (const path of Object.values(OAUTH_ROUTES)) {
      const res = await preflight(path, OTHER_ORIGIN);
      expect(res.statusCode, path).toBe(204);
      expect(res.headers["access-control-allow-origin"]).toBe("*");
      expect(res.headers["access-control-allow-credentials"]).toBeUndefined();
      expect(String(res.headers["access-control-allow-headers"])).toContain("mcp-protocol-version");
    }
  });

  it("accepts a write from another origin, since it acts on no cookie", async () => {
    const registered = await register({}, { headers: { origin: OTHER_ORIGIN } });
    expect(registered.statusCode, registered.body).toBe(201);
    expect(registered.headers["access-control-allow-origin"]).toBe("*");

    const token = await call("POST", OAUTH_ROUTES.token, {
      headers: { origin: OTHER_ORIGIN },
      form: { grant_type: "refresh_token", refresh_token: "bnr_unknown", client_id: "x" }
    });
    expectOAuthError(token, 400, "invalid_grant");

    const revoked = await call("POST", OAUTH_ROUTES.revoke, {
      headers: { origin: OTHER_ORIGIN },
      form: { token: "bno_unknown", client_id: "x" }
    });
    expect(revoked.statusCode, revoked.body).toBe(200);
    expect(revoked.headers["access-control-allow-origin"]).toBe("*");
  });

  it("leaves every other route closed to other origins as before", async () => {
    const status = await call("GET", "/v1/auth/status", { headers: { origin: OTHER_ORIGIN } });
    expect(status.statusCode).toBe(200);
    expect(status.headers["access-control-allow-origin"]).toBeUndefined();

    for (const path of ["/v1/tokens", "/mcp", "/oauth/token/", "/oauth/authorize", "/v1/oauth/token"]) {
      const res = await preflight(path, OTHER_ORIGIN);
      expect(res.headers["access-control-allow-origin"], path).toBeUndefined();
    }

    const login = await call("POST", "/v1/auth/login", {
      headers: { origin: OTHER_ORIGIN },
      json: { email: OWNER.email, password: OWNER.password }
    });
    expect(login.statusCode).toBe(403);
    expect(login.json().error).toBe("cross_origin_request");

    const own = corsOrigins()[0]!;
    const allowed = await call("GET", "/v1/auth/status", { headers: { origin: own } });
    expect(allowed.headers["access-control-allow-origin"]).toBe(own);
    expect(allowed.headers["access-control-allow-credentials"]).toBe("true");
    const ownPreflight = await preflight("/v1/tokens", own);
    expect(ownPreflight.headers["access-control-allow-origin"]).toBe(own);
    expect(ownPreflight.headers["access-control-allow-headers"]).toBe("content-type, authorization");
  });
});

describe("client registration", () => {
  it("registers a public client and says so", async () => {
    const before = Math.floor(Date.now() / 1000);
    const res = await register({
      client_uri: "https://chat.example.com",
      token_endpoint_auth_method: "client_secret_basic",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      scope: "anything",
      software_id: "ignored"
    });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.headers["cache-control"]).toBe("no-store");
    const body = res.json();
    expect(body).toEqual({
      client_id: expect.stringMatching(/^bncl_[0-9a-f]{32}$/),
      client_id_issued_at: expect.any(Number),
      client_name: "Chat",
      redirect_uris: [CALLBACK],
      client_uri: "https://chat.example.com/",
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"]
    });
    expect(body.client_id_issued_at).toBeGreaterThanOrEqual(before - 1);
    expect(body.client_secret).toBeUndefined();

    const stored = await findClient(db, body.client_id);
    expect(stored).toMatchObject({ source: "dcr", requesterIp: CLIENT_ADDRESS });
  });

  it("records an IPv6 caller by its /64", async () => {
    const res = await register({}, { from: "2001:db8:aa:bb:1:2:3:4" });
    expect(res.statusCode, res.body).toBe(201);
    expect((await findClient(db, res.json().client_id))!.requesterIp).toBe("2001:db8:aa:bb::/64");
  });

  it("takes the caller's address from a trusted proxy only", async () => {
    const forwarded = { "x-forwarded-for": "2001:db8:9:9::1" };
    const viaProxy = await register({}, { from: "127.0.0.1", headers: forwarded });
    expect((await findClient(db, viaProxy.json().client_id))!.requesterIp).toBe("2001:db8:9:9::/64");
    const direct = await register({}, { headers: forwarded });
    expect((await findClient(db, direct.json().client_id))!.requesterIp).toBe(CLIENT_ADDRESS);
  });

  it("reads a null field as absent", async () => {
    const res = await register({ client_name: null, client_uri: null, grant_types: null, response_types: null });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json()).toMatchObject({ client_name: "MCP client", redirect_uris: [CALLBACK] });
    expectOAuthError(await register({ redirect_uris: null }), 400, "invalid_redirect_uri");
  });

  it("refuses unusable metadata in the OAuth error format", async () => {
    expectOAuthError(await register({ redirect_uris: undefined }), 400, "invalid_redirect_uri");
    expectOAuthError(await register({ redirect_uris: ["http://chat.example.com/cb"] }), 400, "invalid_redirect_uri");
    expectOAuthError(await register({ redirect_uris: ["javascript:alert(1)"] }), 400, "invalid_redirect_uri");
    expectOAuthError(await register({ client_name: "Chat\u202egnp" }), 400, "invalid_client_metadata");
    // Half a surrogate pair, which only survives the trip as a JSON escape.
    expectOAuthError(
      await call("POST", OAUTH_ROUTES.register, { json: '{"redirect_uris":["https://chat.example.com/\\ud800"]}' }),
      400,
      "invalid_redirect_uri"
    );
    expectOAuthError(
      await call("POST", OAUTH_ROUTES.register, {
        json: `{"redirect_uris":["${CALLBACK}"],"client_name":"Chat\\ud800"}`
      }),
      400,
      "invalid_client_metadata"
    );
    expectOAuthError(await register({ grant_types: ["client_credentials"] }), 400, "invalid_client_metadata");
    expectOAuthError(await register({ response_types: ["token"] }), 400, "invalid_client_metadata");
    expectOAuthError(await register({ redirect_uris: CALLBACK }), 400, "invalid_client_metadata");
    expectOAuthError(await call("POST", OAUTH_ROUTES.register, { json: [CALLBACK] }), 400, "invalid_client_metadata");
    expectOAuthError(await call("POST", OAUTH_ROUTES.register, { json: "{not json" }), 400, "invalid_request");
    expectOAuthError(
      await call("POST", OAUTH_ROUTES.register, { json: { redirect_uris: [CALLBACK], pad: "x".repeat(70_000) } }),
      413,
      "invalid_request"
    );
    expect(await db.select().from(oauthClients)).toHaveLength(0);
  });

  it("limits registrations per address, counting an IPv6 /64 as one", async () => {
    for (let i = 0; i < 30; i++) expect((await register()).statusCode).toBe(201);
    const limited = await register();
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toMatchObject({ error: "rate_limited" });
    expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
    expect((await register({}, { from: "203.0.113.20" })).statusCode).toBe(201);

    for (let i = 0; i < 30; i++) {
      expect((await register({}, { from: `2001:db8:1:2::${(i + 1).toString(16)}` })).statusCode).toBe(201);
    }
    expect((await register({}, { from: "2001:db8:1:2:ffff::9" })).statusCode).toBe(429);
    expect((await register({}, { from: "2001:db8:1:3::1" })).statusCode).toBe(201);
  });
});

describe("token endpoint", () => {
  it("exchanges a code sent as a form for tokens that work", async () => {
    const a = await approved();
    const res = await call("POST", OAUTH_ROUTES.token, { form: exchangeForm(a) });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers.pragma).toBe("no-cache");
    expect(res.json()).toEqual({
      access_token: expect.stringMatching(/^bno_[0-9a-f]{64}$/),
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_TTL_SECONDS,
      refresh_token: expect.stringMatching(/^bnr_[0-9a-f]{64}$/),
      scope: "botnote"
    });
    const access = await consumeAccessToken(db, oauth, res.json().access_token);
    expect(access).toMatchObject({ clientId: a.clientId });
    const [connection] = await db.select().from(tokens);
    expect(connection).toMatchObject({ kind: "oauth", name: "Chat" });
  });

  it("also reads the parameters from a JSON body, and needs neither redirect_uri nor resource", async () => {
    const a = await approved();
    const res = await call("POST", OAUTH_ROUTES.token, {
      json: { grant_type: "authorization_code", code: a.code, code_verifier: a.verifier, client_id: a.clientId }
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().token_type).toBe("Bearer");
  });

  it("reads a parameter sent without a value as left out", async () => {
    const a = await approved();
    const res = await call("POST", OAUTH_ROUTES.token, {
      form: { ...exchangeForm(a), redirect_uri: "", resource: "", scope: "" }
    });
    expect(res.statusCode, res.body).toBe(200);
  });

  it("refuses a code presented with another redirect URI", async () => {
    const a = await approved();
    const res = await call("POST", OAUTH_ROUTES.token, {
      form: { ...exchangeForm(a), redirect_uri: "https://chat.example.com/elsewhere" }
    });
    expectOAuthError(res, 400, "invalid_grant");
  });

  it("refreshes", async () => {
    const c = await connected();
    const refresh = (extra: Record<string, string>) =>
      call("POST", OAUTH_ROUTES.token, {
        form: { grant_type: "refresh_token", refresh_token: c.refreshToken, client_id: c.clientId, ...extra }
      });
    expectOAuthError(await refresh({ resource: "https://other.example.com/mcp" }), 400, "invalid_target");

    const res = await refresh({ resource: oauth.resource });
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json();
    expect(body.access_token).not.toBe(c.accessToken);
    expect(body.refresh_token).not.toBe(c.refreshToken);
    expect(await consumeAccessToken(db, oauth, body.access_token)).not.toBeNull();
  });

  it("limits token and revocation requests per address", async () => {
    for (const [path, form, expected] of [
      [OAUTH_ROUTES.token, { grant_type: "refresh_token", refresh_token: "bnr_unknown", client_id: "x" }, 400],
      [OAUTH_ROUTES.revoke, { token: "bno_unknown", client_id: "x" }, 200]
    ] as const) {
      const from = (i: number) => `2001:db8:5:5::${(i + 1).toString(16)}`;
      for (let i = 0; i < 120; i++) {
        expect((await call("POST", path, { form, from: from(i) })).statusCode, path).toBe(expected);
      }
      expect((await call("POST", path, { form, from: from(120) })).statusCode, path).toBe(429);
      expect((await call("POST", path, { form })).statusCode, path).toBe(expected);
    }
  });

  it("refuses bad requests in the OAuth error format", async () => {
    const a = await approved();
    const form = exchangeForm(a);
    const post = (f: Record<string, string> | string) => call("POST", OAUTH_ROUTES.token, { form: f });
    const without = (key: string) => Object.fromEntries(Object.entries(form).filter(([k]) => k !== key));

    expectOAuthError(await post(without("grant_type")), 400, "invalid_request");
    expectOAuthError(await post({ ...form, grant_type: "client_credentials" }), 400, "unsupported_grant_type");
    expectOAuthError(await post({ ...form, grant_type: "password" }), 400, "unsupported_grant_type");
    for (const key of ["code", "code_verifier", "client_id"]) {
      expectOAuthError(await post(without(key)), 400, "invalid_request");
    }
    expectOAuthError(await post({ ...form, code: "bnc_wrong" }), 400, "invalid_grant");
    expectOAuthError(await post({ ...form, resource: "https://other.example.com/mcp" }), 400, "invalid_target");
    expectOAuthError(await post(`${new URLSearchParams(form)}&code=bnc_second`), 400, "invalid_request");
    expectOAuthError(await post({ grant_type: "refresh_token", client_id: a.clientId }), 400, "invalid_request");
    expectOAuthError(await call("POST", OAUTH_ROUTES.token, { json: [form] }), 400, "invalid_request");
    expectOAuthError(await call("POST", OAUTH_ROUTES.token, { json: { ...form, code: 123 } }), 400, "invalid_request");
    expectOAuthError(
      await call("POST", OAUTH_ROUTES.token, { json: { ...form, client_id: [a.clientId] } }),
      400,
      "invalid_request"
    );
    expectOAuthError(
      await call("POST", OAUTH_ROUTES.token, {
        headers: { "content-type": "text/plain" },
        form: undefined,
        json: undefined
      }),
      400,
      "invalid_request"
    );
    const refused = await post({ ...form, code: "bnc_wrong" });
    expect(refused.headers["cache-control"]).toBe("no-store");
    expect(await db.select().from(tokens)).toHaveLength(0);

    expect((await post(form)).statusCode).toBe(200);
  });
});

describe("revocation", () => {
  const revoke = (form: Record<string, string>) => call("POST", OAUTH_ROUTES.revoke, { form });
  const refresh = (c: { refreshToken: string; clientId: string }) =>
    call("POST", OAUTH_ROUTES.token, {
      form: { grant_type: "refresh_token", refresh_token: c.refreshToken, client_id: c.clientId }
    });

  it("ends the connection and answers the same for a token it does not know", async () => {
    const c = await connected();
    const done = await revoke({ token: c.accessToken, client_id: c.clientId, token_type_hint: "access_token" });
    expect(done.statusCode, done.body).toBe(200);
    expect(done.json()).toEqual({});
    expect(await consumeAccessToken(db, oauth, c.accessToken)).toBeNull();
    expectOAuthError(await refresh(c), 400, "invalid_grant");

    const unknown = await revoke({ token: "bno_unknown", client_id: c.clientId });
    expect(unknown.statusCode).toBe(200);
    expect(unknown.json()).toEqual({});
  });

  it("does nothing for another client's token, and needs token and client_id", async () => {
    const c = await connected();
    const other = (await register()).json().client_id as string;
    expect((await revoke({ token: c.refreshToken, client_id: other })).statusCode).toBe(200);
    expect(await consumeAccessToken(db, oauth, c.accessToken)).not.toBeNull();

    expectOAuthError(await revoke({ client_id: c.clientId }), 400, "invalid_request");
    expectOAuthError(await revoke({ token: c.accessToken }), 400, "invalid_request");
    expect(await consumeAccessToken(db, oauth, c.accessToken)).not.toBeNull();
  });
});

describe("oauthFromEnv", () => {
  const HTTPS = "https://notes.example.com";
  const UNUSABLE = [
    "not a url",
    "http://notes.example.com",
    "http://192.168.1.20:7999",
    "http://127.example.com",
    "http://127.0.0.1.nip.io:7999",
    "https://notes.example.com/botnote",
    "https://notes.example.com/?x=1",
    "https://user:pw@notes.example.com",
    "ftp://notes.example.com"
  ];

  it("offers sign-in wherever the public URL is an https address, without being asked", () => {
    for (const env of [{}, { BOTNOTE_OAUTH: "" }, { BOTNOTE_OAUTH: "  " }]) {
      const { config, note } = oauthFromEnv({ ...env, BOTNOTE_PUBLIC_URL: HTTPS });
      expect(config, JSON.stringify(env)).toMatchObject({ issuer: HTTPS, resource: `${HTTPS}/mcp` });
      expect(note).toBe(`oauth: MCP clients can sign in at ${HTTPS} once an account exists`);
    }
    expect(oauthFromEnv({ BOTNOTE_PUBLIC_URL: "https://Notes.Example.com/" }).config).toMatchObject({
      issuer: HTTPS,
      resource: `${HTTPS}/mcp`
    });
    expect(oauthFromEnv({ BOTNOTE_PUBLIC_URL: "https://notes.example.com:8443" }).config).toMatchObject({
      issuer: "https://notes.example.com:8443",
      resource: "https://notes.example.com:8443/mcp"
    });
  });

  it("offers nothing, and says nothing, on an instance without such an address", () => {
    for (const url of [
      undefined,
      "",
      "http://localhost:4280",
      "http://127.0.0.1:4280",
      "http://botnote.localhost:4280",
      "http://192.168.1.20:4280",
      "http://notes.example.com",
      "not a url",
      "ftp://notes.example.com"
    ]) {
      expect(oauthFromEnv(url === undefined ? {} : { BOTNOTE_PUBLIC_URL: url }), String(url)).toEqual({
        config: null,
        note: null
      });
    }
  });

  it("says why an https address will not do", () => {
    for (const url of ["https://notes.example.com/botnote", "https://notes.example.com/?x=1", "https://user:pw@notes.example.com"]) {
      expect(oauthFromEnv({ BOTNOTE_PUBLIC_URL: url }), url).toEqual({
        config: null,
        note: "oauth: off (BOTNOTE_PUBLIC_URL must be the root of the site, with no path)"
      });
    }
  });

  it("is switched off by name, quietly", () => {
    for (const value of ["0", "false", "off", "OFF", "no", " 0 "]) {
      expect(oauthFromEnv({ BOTNOTE_OAUTH: value, BOTNOTE_PUBLIC_URL: HTTPS }), value).toEqual({ config: null, note: null });
    }
  });

  it("stays off, and says so, for a value it does not understand", () => {
    for (const value of ["disabled", "maybe", "2", "nope"]) {
      for (const url of [HTTPS, "http://localhost:7999", undefined]) {
        expect(
          oauthFromEnv({ BOTNOTE_OAUTH: value, ...(url ? { BOTNOTE_PUBLIC_URL: url } : {}) }),
          `${value} ${String(url)}`
        ).toEqual({ config: null, note: "oauth: off (BOTNOTE_OAUTH is neither 0 nor 1)" });
      }
    }
  });

  it("asked for by name, is also offered at an http address of this machine", () => {
    const on = (url?: string) => oauthFromEnv({ BOTNOTE_OAUTH: "1", ...(url ? { BOTNOTE_PUBLIC_URL: url } : {}) });
    expect(on("http://localhost:7999").config).toMatchObject({
      issuer: "http://localhost:7999",
      resource: "http://localhost:7999/mcp"
    });
    expect(on("http://127.0.0.1:7999").config?.issuer).toBe("http://127.0.0.1:7999");
    expect(on(HTTPS).config?.issuer).toBe(HTTPS);
    for (const value of ["true", "TRUE", "on", "yes"]) {
      expect(oauthFromEnv({ BOTNOTE_OAUTH: value, BOTNOTE_PUBLIC_URL: "http://localhost:7999" }).config, value).not.toBeNull();
    }
  });

  it("asked for by name, reports whatever stands in the way", () => {
    for (const url of [undefined, ...UNUSABLE]) {
      const result = oauthFromEnv({ BOTNOTE_OAUTH: "1", ...(url ? { BOTNOTE_PUBLIC_URL: url } : {}) });
      expect(result.config, String(url)).toBeNull();
      expect(result.note, String(url)).toMatch(/^oauth: off \(BOTNOTE_OAUTH is set, but BOTNOTE_PUBLIC_URL /);
    }
  });
});

describe("addressGroup", () => {
  it("keeps an IPv4 address and reduces an IPv6 address to its /64", () => {
    const cases: Array<[string, string]> = [
      ["198.51.100.7", "198.51.100.7"],
      ["::ffff:198.51.100.7", "198.51.100.7"],
      ["::FFFF:198.51.100.7", "198.51.100.7"],
      ["::ffff:c633:6407", "198.51.100.7"],
      ["0:0:0:0:0:ffff:c633:6407", "198.51.100.7"],
      ["2001:DB8:1:2::9", "2001:db8:1:2::/64"],
      ["2001:db8:1:2:3:4:5:6", "2001:db8:1:2::/64"],
      ["2001:0DB8:0001:0002::", "2001:db8:1:2::/64"],
      ["2001:db8:1:2::9", "2001:db8:1:2::/64"],
      ["2001:db8::1", "2001:db8:0:0::/64"],
      ["::1", "0:0:0:0::/64"],
      ["::", "0:0:0:0::/64"],
      ["fe80::1%eth0", "fe80:0:0:0::/64"],
      ["::ffff:198.51.100.7%eth0", "198.51.100.7"],
      ["64:ff9b::198.51.100.7", "64:ff9b:0:0::/64"],
      ["unknown", "unknown"],
      ["", ""]
    ];
    for (const [input, expected] of cases) expect(addressGroup(input), input).toBe(expected);
  });
});

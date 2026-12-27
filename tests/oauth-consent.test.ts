import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { DEFAULT_WORKSPACE_ID, oauthClients, oauthCodes, tokens, users, workspaceMembers } from "../src/db/schema.js";
import type { AuthConfig } from "../src/rest/auth.js";
import { OAUTH_CONSENT_ROUTES, OAUTH_ROUTES } from "../src/rest/oauth.js";
import { buildServer } from "../src/rest/server.js";
import { EmbeddingService } from "../src/service/embedding.js";
import type { OAuthConfig } from "../src/service/oauth.js";
import { scopeFor } from "../src/service/scope.js";
import { createSession } from "../src/service/sessions.js";
import { createToken } from "../src/service/tokens.js";
import { createTestDb } from "./test_db.js";

const { db, pool } = createTestDb();
const embedding = new EmbeddingService(db);

const ISSUER = "https://notes.example.com";
const oauth: OAuthConfig = { issuer: ISSUER, resource: `${ISSUER}/mcp` };
const auth: AuthConfig = { required: true, trustLocalhost: true, trustedProxies: ["loopback"] };
const LAN = "198.51.100.7";
const LOOPBACK = "127.0.0.1";
const OWNER = { email: "owner@example.com", name: "Owner", password: "correct horse battery" };
const CALLBACK = "https://chat.example.com/api/mcp/auth_callback";

const webDist = mkdtempSync(path.join(tmpdir(), "botnote-consent-web-"));
writeFileSync(path.join(webDist, "index.html"), "<!doctype html><title>botnote</title>");
mkdirSync(path.join(webDist, "assets"));
writeFileSync(path.join(webDist, "assets", "app.js"), "export {};");

let server: FastifyInstance;

async function reset() {
  await db.execute(sql`
    TRUNCATE users, tokens, sessions, oauth_clients, oauth_codes, entities, edges, projects
    RESTART IDENTITY CASCADE
  `);
}

interface Caller {
  bearer?: string;
  cookie?: string;
  from?: string;
  headers?: Record<string, string>;
}

function call(method: "GET" | "POST", url: string, who: Caller = {}, payload?: unknown) {
  return server.inject({
    method,
    url,
    remoteAddress: who.from ?? LAN,
    headers: {
      ...(who.bearer === undefined ? {} : { authorization: `Bearer ${who.bearer}` }),
      ...who.headers
    },
    ...(who.cookie ? { cookies: { botnote_session: who.cookie } } : {}),
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> })
  });
}

type Reply = Awaited<ReturnType<typeof call>>;

async function boot(opts: { oauth?: OAuthConfig | null; account?: boolean; swagger?: boolean } = {}) {
  await server?.close();
  await reset();
  server = await buildServer({
    db,
    embedding,
    logLevel: "silent",
    auth,
    webDist,
    swagger: opts.swagger ?? false,
    oauth: opts.oauth === undefined ? oauth : opts.oauth
  });
  await server.ready();
  if (opts.account === false) return;
  const res = await call("POST", "/v1/auth/setup", {}, OWNER);
  expect(res.statusCode, res.body).toBe(200);
}

async function ownerCookie(): Promise<string> {
  const res = await call("POST", "/v1/auth/login", {}, { email: OWNER.email, password: OWNER.password });
  expect(res.statusCode, res.body).toBe(200);
  return res.cookies.find((c) => c.name === "botnote_session")!.value;
}

/** A second person with a browser session of their own. */
async function memberCookie(email: string): Promise<string> {
  const [user] = await db.insert(users).values({ email, name: email.split("@")[0]! }).returning();
  await db.insert(workspaceMembers).values({ workspaceId: DEFAULT_WORKSPACE_ID, userId: user!.id, role: "member" });
  const scope = scopeFor(DEFAULT_WORKSPACE_ID, { userId: user!.id, role: "member" });
  return (await createSession(scope, db, { userId: user!.id })).plaintext;
}

async function registerClient(redirectUris = [CALLBACK], name = "Chat"): Promise<string> {
  const res = await call("POST", OAUTH_ROUTES.register, {}, { client_name: name, redirect_uris: redirectUris });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().client_id as string;
}

interface Asked {
  params: Record<string, string>;
  verifier: string;
}

/** The authorization request a client would send a person here with. */
function requestFor(clientId: string, overrides: Record<string, string | undefined> = {}): Asked {
  const verifier = randomBytes(32).toString("base64url");
  const params: Record<string, string | undefined> = {
    response_type: "code",
    client_id: clientId,
    redirect_uri: CALLBACK,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    state: "st-1",
    resource: oauth.resource,
    ...overrides
  };
  const sent = Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined)) as Record<string, string>;
  return { params: sent, verifier };
}

/** What the page sends on Approve: the request, the account it showed (the
 *  one the cookie belongs to) and the app's name as it showed it. */
async function asShown(cookie: string, params: Record<string, string>, app = "Chat"): Promise<Record<string, string>> {
  const who = await call("GET", "/v1/auth/whoami", { cookie });
  expect(who.statusCode, who.body).toBe(200);
  return { ...params, account: who.json().user.id as string, app };
}

function approve(who: Caller, body: unknown) {
  return call("POST", OAUTH_CONSENT_ROUTES.approve, who, body);
}

function describeUrl(params: Record<string, string>): string {
  return `${OAUTH_CONSENT_ROUTES.describe}?${new URLSearchParams(params).toString()}`;
}

async function codeCount(): Promise<number> {
  return (await db.select({ id: oauthCodes.id }).from(oauthCodes)).length;
}

function exchange(clientId: string, code: string, verifier: string) {
  return server.inject({
    method: "POST",
    url: OAUTH_ROUTES.token,
    remoteAddress: LAN,
    headers: { "content-type": "application/x-www-form-urlencoded" },
    payload: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      client_id: clientId,
      redirect_uri: CALLBACK
    }).toString()
  });
}

function contextOf(accessToken: string) {
  return call(
    "POST",
    "/mcp",
    { bearer: accessToken, headers: { accept: "application/json, text/event-stream" } },
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "context", arguments: {} } }
  );
}

/** Asserts the answer sends the browser to the client's redirect URI and
 *  returns the parameters it carries. */
function redirectOf(res: Reply, status: number): URLSearchParams {
  expect(res.statusCode, res.body).toBe(status);
  const to = new URL(res.json().redirectTo as string);
  expect(`${to.origin}${to.pathname}`).toBe(CALLBACK);
  expect(to.searchParams.get("iss")).toBe(ISSUER);
  return to.searchParams;
}

function expectSessionRequired(res: Reply) {
  expect(res.statusCode, res.body).toBe(403);
  expect(res.json().error).toBe("session_required");
}

afterEach(async () => {
  await server?.close();
});

afterAll(async () => {
  await reset();
  await pool.end();
  rmSync(webDist, { recursive: true, force: true });
});

describe("describing a connection request", () => {
  it("tells the signed-in person who is asking and where the answer goes", async () => {
    await boot();
    const cookie = await ownerCookie();
    const { params } = requestFor(await registerClient());

    const res = await call("GET", describeUrl(params), { cookie });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const [owner] = await db.select().from(users);
    expect(res.json()).toEqual({
      client: { name: "Chat", publisher: null },
      redirectUri: CALLBACK,
      scope: "botnote",
      resource: oauth.resource,
      account: { id: owner!.id, name: "Owner", email: OWNER.email }
    });
    expect(await codeCount()).toBe(0);
  });

  it("answers a browser session only", async () => {
    await boot();
    const { params } = requestFor(await registerClient());
    const owner = scopeFor(DEFAULT_WORKSPACE_ID, { userId: (await db.select().from(users))[0]!.id, role: "owner" });
    const apiToken = (await createToken(owner, db, { name: "laptop" })).plaintext;

    const anonymous = await call("GET", describeUrl(params));
    expect(anonymous.statusCode, anonymous.body).toBe(401);
    expectSessionRequired(await call("GET", describeUrl(params), { from: LOOPBACK }));
    expectSessionRequired(await call("GET", describeUrl(params), { bearer: apiToken }));
    // Refused before the request is looked at: what is wrong with it, or
    // whether the client exists, is not for this caller to learn.
    for (const probe of [{ client_id: "bncl_unknown" }, { client_id: params.client_id!, response_type: "token" }]) {
      expectSessionRequired(await call("GET", describeUrl(probe), { bearer: apiToken }));
    }
    expectSessionRequired(
      await call("GET", `${describeUrl(params)}&state=again`, { bearer: apiToken })
    );
  });

  it("names no way back when the app is unknown or the address is not one it registered", async () => {
    await boot();
    const cookie = await ownerCookie();
    const clientId = await registerClient();

    for (const [overrides, error] of [
      [{ client_id: "bncl_unknown" }, "invalid_client"],
      [{ client_id: undefined }, "invalid_client"],
      [{ redirect_uri: "https://evil.example.org/steal" }, "invalid_redirect_uri"],
      [{ redirect_uri: `${CALLBACK}/` }, "invalid_redirect_uri"],
      [{ redirect_uri: undefined }, "invalid_redirect_uri"]
    ] as const) {
      const res = await call("GET", describeUrl(requestFor(clientId, overrides).params), { cookie });
      expect(res.statusCode, res.body).toBe(400);
      expect(res.json().error, JSON.stringify(overrides)).toBe(error);
      expect(res.json().message).toBeTypeOf("string");
      expect(res.json().redirectTo).toBeNull();
      expect(res.headers["cache-control"]).toBe("no-store");
    }
  });

  it("names the way back to the app for every other fault", async () => {
    await boot();
    const cookie = await ownerCookie();
    const clientId = await registerClient();

    for (const [overrides, error] of [
      [{ response_type: "token" }, "unsupported_response_type"],
      [{ code_challenge: undefined }, "invalid_request"],
      [{ code_challenge_method: "plain" }, "invalid_request"],
      [{ code_challenge_method: undefined }, "invalid_request"],
      [{ resource: "https://other.example.com/mcp" }, "invalid_target"]
    ] as const) {
      const res = await call("GET", describeUrl(requestFor(clientId, overrides).params), { cookie });
      const sent = redirectOf(res, 400);
      expect(res.json().error, JSON.stringify(overrides)).toBe(error);
      expect(sent.get("error")).toBe(error);
      expect(sent.get("error_description")).toBe(res.json().message);
      expect(sent.get("state")).toBe("st-1");
      expect(sent.get("code")).toBeNull();
      expect(res.headers["cache-control"]).toBe("no-store");
    }
    expect(await codeCount()).toBe(0);
  });

  it("refuses a parameter sent twice", async () => {
    await boot();
    const cookie = await ownerCookie();
    const { params } = requestFor(await registerClient());
    const res = await call("GET", `${describeUrl(params)}&redirect_uri=${encodeURIComponent("https://evil.example.org/x")}`, {
      cookie
    });
    expect(res.statusCode, res.body).toBe(400);
    expect(res.json().redirectTo).toBeUndefined();
  });

  it("is not there while OAuth is off, whatever the request looks like", async () => {
    await boot({ oauth: null });
    const cookie = await ownerCookie();
    const form = { cookie, headers: { "content-type": "application/x-www-form-urlencoded" } };
    for (const res of [
      await call("GET", describeUrl({ client_id: "bncl_x" }), { cookie }),
      await call("GET", `${describeUrl({ client_id: "bncl_x" })}&client_id=bncl_y`, { cookie }),
      await approve({ cookie }, { client_id: "bncl_x", account: "x", app: "x" }),
      await approve({ cookie }, { state: ["a", "b"] }),
      await approve(form, "client_id=bncl_x"),
      await call("POST", OAUTH_CONSENT_ROUTES.deny, { cookie }, { client_id: "bncl_x" }),
      await call("POST", OAUTH_CONSENT_ROUTES.deny, form, "client_id=bncl_x")
    ]) {
      expect(res.statusCode, res.body).toBe(404);
      expect(res.json().error).toBe("not_found");
    }
  });

  it("is not there before the first account exists", async () => {
    await boot({ account: false });
    for (const res of [
      await call("GET", describeUrl({ client_id: "bncl_x" }), { from: LOOPBACK }),
      await approve({ from: LOOPBACK }, { client_id: "bncl_x", account: "x", app: "x" }),
      await call("POST", OAUTH_CONSENT_ROUTES.deny, { from: LOOPBACK }, { client_id: "bncl_x" })
    ]) {
      expect(res.statusCode, res.body).toBe(403);
      expect(res.json().error).toBe("setup_required");
    }
  });

  it("slows down a caller that keeps asking", async () => {
    await boot();
    const cookie = await ownerCookie();
    const url = describeUrl(requestFor(await registerClient()).params);
    for (let i = 0; i < 30; i++) {
      expect((await call("GET", url, { cookie })).statusCode, `request ${i + 1}`).toBe(200);
    }
    const limited = await call("GET", url, { cookie });
    expect(limited.statusCode, limited.body).toBe(429);
    expect(limited.json().error).toBe("rate_limited");
  });
});

describe("approving", () => {
  it("hands the app a code that becomes a connection acting as the approver", async () => {
    await boot();
    const cookie = await ownerCookie();
    const clientId = await registerClient();
    const { params, verifier } = requestFor(clientId);

    const approved = await approve({ cookie }, await asShown(cookie, params));
    expect(approved.headers["cache-control"]).toBe("no-store");
    const sent = redirectOf(approved, 200);
    expect(sent.get("state")).toBe("st-1");
    expect(sent.get("error")).toBeNull();
    const code = sent.get("code")!;
    expect(code).toMatch(/^bnc_/);

    const exchanged = await exchange(clientId, code, verifier);
    expect(exchanged.statusCode, exchanged.body).toBe(200);
    const context = await contextOf(exchanged.json().access_token as string);
    expect(context.statusCode, context.body).toBe(200);
    expect(context.body).toContain("acting as: Owner (owner) · connection: Chat");

    const listed = await call("GET", "/v1/tokens", { cookie });
    expect(listed.json()).toEqual([expect.objectContaining({ name: "Chat", kind: "oauth", prefix: "oauth" })]);
  });

  it("acts as whoever is signed in, not as the owner", async () => {
    await boot();
    const cookie = await memberCookie("ben@example.com");
    const clientId = await registerClient([CALLBACK], "Ben's chat");
    const { params, verifier } = requestFor(clientId);

    const [ben] = await db.select().from(users).where(eq(users.email, "ben@example.com"));
    const described = await call("GET", describeUrl(params), { cookie });
    expect(described.json().account).toEqual({ id: ben!.id, name: "ben", email: "ben@example.com" });

    const shown = { ...params, account: ben!.id, app: "Ben's chat" };
    const code = redirectOf(await approve({ cookie }, shown), 200).get("code")!;
    const exchanged = await exchange(clientId, code, verifier);
    const context = await contextOf(exchanged.json().access_token as string);
    expect(context.body).toContain("acting as: ben (member) · connection: Ben's chat");

    const [connection] = await db.select().from(tokens).where(eq(tokens.kind, "oauth"));
    expect(connection!.userId).toBe(ben!.id);
  });

  it("approves only as the account the page showed", async () => {
    await boot();
    const ann = await ownerCookie();
    const ben = await memberCookie("ben@example.com");
    const { params } = requestFor(await registerClient());
    const shownToAnn = await asShown(ann, params);

    // Ben signed in to the same browser after the page was drawn for Ann.
    const asBen = await approve({ cookie: ben }, shownToAnn);
    expect(asBen.statusCode, asBen.body).toBe(409);
    expect(asBen.json().error).toBe("account_changed");
    expect(asBen.json().redirectTo).toBeUndefined();

    const unnamed = await approve({ cookie: ann }, params);
    expect(unnamed.statusCode, unnamed.body).toBe(400);
    expect(await codeCount()).toBe(0);

    expect(redirectOf(await approve({ cookie: ann }, shownToAnn), 200).get("code")).toMatch(/^bnc_/);
  });

  it("approves only the app the page named", async () => {
    await boot();
    const cookie = await ownerCookie();
    const clientId = await registerClient();
    const { params } = requestFor(clientId);
    const shown = await asShown(cookie, params);

    await db.update(oauthClients).set({ clientName: "Bank login helper" }).where(eq(oauthClients.clientId, clientId));
    const renamed = await approve({ cookie }, shown);
    expect(renamed.statusCode, renamed.body).toBe(409);
    expect(renamed.json().error).toBe("request_changed");
    expect(renamed.json().redirectTo).toBeUndefined();

    const { app: _app, ...unnamed } = shown;
    expect((await approve({ cookie }, unnamed)).statusCode).toBe(400);
    expect(await codeCount()).toBe(0);

    const again = await asShown(cookie, params, "Bank login helper");
    expect(redirectOf(await approve({ cookie }, again), 200).get("code")).toMatch(/^bnc_/);
  });

  it("leaves state out of the answer when the app sent none", async () => {
    await boot();
    const cookie = await ownerCookie();
    const { params } = requestFor(await registerClient(), { state: undefined });
    const sent = redirectOf(await approve({ cookie }, await asShown(cookie, params)), 200);
    expect(sent.get("code")).toMatch(/^bnc_/);
    expect(sent.has("state")).toBe(false);
  });

  it("is something only a browser session can do", async () => {
    await boot();
    const cookie = await ownerCookie();
    const clientId = await registerClient();
    const { params, verifier } = requestFor(clientId);
    const owner = scopeFor(DEFAULT_WORKSPACE_ID, { userId: (await db.select().from(users))[0]!.id, role: "owner" });
    const apiToken = (await createToken(owner, db, { name: "laptop" })).plaintext;

    // An existing connection cannot approve another one either.
    const body = await asShown(cookie, params);
    const first = redirectOf(await approve({ cookie }, body), 200);
    const accessToken = (await exchange(clientId, first.get("code")!, verifier)).json().access_token as string;
    const codesBefore = await codeCount();

    const anonymous = await approve({}, body);
    expect(anonymous.statusCode, anonymous.body).toBe(401);
    expectSessionRequired(await approve({ from: LOOPBACK }, body));
    expectSessionRequired(await approve({ bearer: apiToken }, body));
    // Before the body is looked at, as for describing.
    expectSessionRequired(await approve({ bearer: apiToken }, { state: ["a", "b"] }));
    const byConnection = await approve({ bearer: accessToken }, body);
    expect(byConnection.statusCode, byConnection.body).toBe(401);
    expect(byConnection.json().message).toContain("works on /mcp only");

    expect(await codeCount()).toBe(codesBefore);
  });

  it("is refused from a page on another origin, even with the person's cookie", async () => {
    await boot();
    const cookie = await ownerCookie();
    const body = await asShown(cookie, requestFor(await registerClient()).params);

    for (const route of [OAUTH_CONSENT_ROUTES.approve, OAUTH_CONSENT_ROUTES.deny]) {
      for (const origin of ["https://evil.example.org", "null"]) {
        const res = await call("POST", route, { cookie, headers: { origin } }, body);
        expect(res.statusCode, res.body).toBe(403);
        expect(res.json().error).toBe("cross_origin_request");
      }
    }
    expect(await codeCount()).toBe(0);

    const own = await approve({ cookie, headers: { origin: "http://localhost:80", host: "localhost" } }, body);
    expect(redirectOf(own, 200).get("code")).toMatch(/^bnc_/);
  });

  it("checks the request again instead of trusting what the page sends", async () => {
    await boot();
    const cookie = await ownerCookie();
    const clientId = await registerClient();

    const elsewhere = await approve(
      { cookie },
      await asShown(cookie, requestFor(clientId, { redirect_uri: "https://evil.example.org/steal" }).params)
    );
    expect(elsewhere.statusCode, elsewhere.body).toBe(400);
    expect(elsewhere.json()).toMatchObject({ error: "invalid_redirect_uri", redirectTo: null });

    const noPkce = await approve(
      { cookie },
      await asShown(cookie, requestFor(clientId, { code_challenge: undefined }).params)
    );
    const sent = redirectOf(noPkce, 400);
    expect(sent.get("error")).toBe("invalid_request");
    expect(sent.get("code")).toBeNull();

    const twice = await approve({ cookie }, { ...(await asShown(cookie, requestFor(clientId).params)), state: ["a", "b"] });
    expect(twice.statusCode, twice.body).toBe(400);
    expect(await codeCount()).toBe(0);
  });
});

describe("denying", () => {
  it("tells the app the person said no, and connects nothing", async () => {
    await boot();
    const cookie = await ownerCookie();
    const { params } = requestFor(await registerClient());

    const denied = await call("POST", OAUTH_CONSENT_ROUTES.deny, { cookie }, params);
    expect(denied.headers["cache-control"]).toBe("no-store");
    const sent = redirectOf(denied, 200);
    expect(sent.get("error")).toBe("access_denied");
    expect(sent.get("state")).toBe("st-1");
    expect(sent.get("code")).toBeNull();
    expect(await codeCount()).toBe(0);
    expect(await db.select().from(tokens)).toHaveLength(0);
  });

  it("is something only a browser session can do, and only for a request that checks out", async () => {
    await boot();
    const cookie = await ownerCookie();
    const clientId = await registerClient();
    const { params } = requestFor(clientId);

    expect((await call("POST", OAUTH_CONSENT_ROUTES.deny, {}, params)).statusCode).toBe(401);
    expectSessionRequired(await call("POST", OAUTH_CONSENT_ROUTES.deny, { from: LOOPBACK }, params));
    expectSessionRequired(await call("POST", OAUTH_CONSENT_ROUTES.deny, { from: LOOPBACK }, { state: ["a", "b"] }));
    const elsewhere = await call(
      "POST",
      OAUTH_CONSENT_ROUTES.deny,
      { cookie },
      requestFor(clientId, { redirect_uri: "https://evil.example.org/steal" }).params
    );
    expect(elsewhere.statusCode, elsewhere.body).toBe(400);
    expect(elsewhere.json().redirectTo).toBeNull();
  });
});

describe("pages of the web UI", () => {
  it("may not be shown inside another site's page", async () => {
    await boot();
    for (const method of ["GET", "HEAD"] as const) {
      for (const url of [
        "/",
        "/oauth/authorize?client_id=bncl_x",
        "/device?code=ABCD-EFGH",
        "/login",
        "/index.html",
        "/projects/BOT/tasks/12",
        "/%6Fauth/authorize"
      ]) {
        const res = await server.inject({ method, url, remoteAddress: LAN });
        expect(res.statusCode, url).toBe(200);
        expect(res.headers["content-type"], url).toContain("text/html");
        expect(res.headers["content-security-policy"], url).toBe("frame-ancestors 'none'");
        expect(res.headers["x-frame-options"], url).toBe("DENY");
      }
    }
  });

  it("covers the API reference too, which is a page like any other", async () => {
    await boot({ swagger: true });
    const cookie = await ownerCookie();
    const res = await call("GET", "/docs/", { cookie });
    expect(res.statusCode, res.body.slice(0, 200)).toBe(200);
    expect(res.headers["content-type"]).toContain("text/html");
    expect(res.headers["content-security-policy"]).toBe("frame-ancestors 'none'");
    expect(res.headers["x-frame-options"]).toBe("DENY");
  });

  it("leaves everything that is not a page alone", async () => {
    await boot();
    for (const url of ["/health", "/v1/auth/status", "/assets/app.js", OAUTH_ROUTES.authorizationServer, "/v1/projects"]) {
      const res = await call("GET", url);
      expect(res.headers["content-security-policy"], url).toBeUndefined();
      expect(res.headers["x-frame-options"], url).toBeUndefined();
    }
  });
});

describe("the list of tokens", () => {
  it("tells a connected app from an API token", async () => {
    await boot();
    const cookie = await ownerCookie();
    const clientId = await registerClient();
    const { params, verifier } = requestFor(clientId);
    const code = redirectOf(await approve({ cookie }, await asShown(cookie, params)), 200).get("code")!;
    await exchange(clientId, code, verifier);
    const created = await call("POST", "/v1/tokens", { cookie, headers: { origin: "http://localhost:80", host: "localhost" } }, { name: "laptop" });
    expect(created.statusCode, created.body).toBe(200);
    expect(created.json().kind).toBe("api");

    const listed = (await call("GET", "/v1/tokens", { cookie })).json() as Array<{ name: string; kind: string }>;
    expect(listed.map((t) => [t.name, t.kind]).sort()).toEqual([
      ["Chat", "oauth"],
      ["laptop", "api"]
    ]);

    const whoami = await call("GET", "/v1/auth/whoami", { bearer: created.json().plaintext });
    expect(whoami.json().identity.token).toMatchObject({ name: "laptop", kind: "api" });
  });
});

import { createHash, randomBytes } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { extractWWWAuthenticateParams } from "@modelcontextprotocol/sdk/client/auth.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { eq, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { DEFAULT_WORKSPACE_ID, tokens, users, workspaceMembers } from "../src/db/schema.js";
import type { AuthConfig } from "../src/rest/auth.js";
import { mcpChallenge, OAUTH_ROUTES } from "../src/rest/oauth.js";
import { buildServer } from "../src/rest/server.js";
import { EmbeddingService } from "../src/service/embedding.js";
import { removeMember } from "../src/service/members.js";
import { issueAuthorizationCode, validateAuthorizationRequest, type OAuthConfig } from "../src/service/oauth.js";
import { scopeFor, type Scope } from "../src/service/scope.js";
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
const METADATA_URL = `${ISSUER}/.well-known/oauth-protected-resource/mcp`;
const NO_TOKEN_CHALLENGE = `Bearer resource_metadata="${METADATA_URL}", scope="botnote"`;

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

function call(method: "GET" | "HEAD" | "POST" | "DELETE", url: string, who: Caller = {}, payload?: unknown) {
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

function tool(name: string, args: Record<string, unknown>, who: Caller = {}) {
  return call(
    "POST",
    "/mcp",
    { ...who, headers: { accept: "application/json, text/event-stream", ...who.headers } },
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }
  );
}

function toolText(res: Reply): string {
  expect(res.statusCode, res.body).toBe(200);
  const result = res.json().result as { isError?: boolean; content: Array<{ text: string }> };
  const text = result.content.map((c) => c.text).join("\n");
  expect(result.isError, text).toBeFalsy();
  return text;
}

/** Starts a server on the database as it is. `fresh` empties it first and
 *  creates the owner. */
async function boot(opts: { oauth?: OAuthConfig | null; fresh?: boolean; withOwner?: boolean } = {}) {
  await server?.close();
  const fresh = opts.fresh ?? true;
  if (fresh) await reset();
  server = await buildServer({
    db,
    embedding,
    logLevel: "silent",
    auth,
    oauth: opts.oauth === undefined ? oauth : opts.oauth
  });
  await server.ready();
  if (fresh && (opts.withOwner ?? true)) {
    const res = await call("POST", "/v1/auth/setup", {}, OWNER);
    expect(res.statusCode, res.body).toBe(200);
  }
}

async function ownerScope(): Promise<Scope> {
  const [owner] = await db.select().from(users).where(eq(users.email, OWNER.email));
  return scopeFor(DEFAULT_WORKSPACE_ID, { userId: owner!.id, role: "owner" });
}

async function addMember(email: string): Promise<Scope> {
  const [user] = await db.insert(users).values({ email, name: email.split("@")[0]! }).returning();
  await db.insert(workspaceMembers).values({ workspaceId: DEFAULT_WORKSPACE_ID, userId: user!.id, role: "member" });
  return scopeFor(DEFAULT_WORKSPACE_ID, { userId: user!.id, role: "member" });
}

async function ownerCookie(): Promise<string> {
  const res = await call("POST", "/v1/auth/login", {}, { email: OWNER.email, password: OWNER.password });
  expect(res.statusCode, res.body).toBe(200);
  return res.cookies.find((c) => c.name === "botnote_session")!.value;
}

interface Connection {
  clientId: string;
  accessToken: string;
  refreshToken: string;
  /** The `tokens` row that stands for the connection. */
  tokenId: string;
}

/** Registers a client, stands in for the consent page (the person approves),
 *  and exchanges the code. */
async function connect(person?: Scope, clientName = "Chat"): Promise<Connection> {
  const registered = await call("POST", OAUTH_ROUTES.register, {}, { client_name: clientName, redirect_uris: [CALLBACK] });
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
  const { code } = await issueAuthorizationCode(person ?? (await ownerScope()), db, request);
  const before = new Set((await db.select({ id: tokens.id }).from(tokens)).map((t) => t.id));
  const exchanged = await server.inject({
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
  expect(exchanged.statusCode, exchanged.body).toBe(200);
  const body = exchanged.json() as { access_token: string; refresh_token: string };
  const created = (await db.select().from(tokens)).filter((t) => !before.has(t.id));
  expect(created).toHaveLength(1);
  expect(created[0]!.kind).toBe("oauth");
  return { clientId, accessToken: body.access_token, refreshToken: body.refresh_token, tokenId: created[0]!.id };
}

function refresh(connection: Connection) {
  return server.inject({
    method: "POST",
    url: OAUTH_ROUTES.token,
    remoteAddress: LAN,
    headers: { "content-type": "application/x-www-form-urlencoded" },
    payload: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: connection.refreshToken,
      client_id: connection.clientId
    }).toString()
  });
}

/** A 401 that tells the client its token no longer works and where to get a
 *  new one. */
function expectInvalidToken(res: Reply) {
  expect(res.statusCode, res.body).toBe(401);
  expect(res.json().error).toBe("invalid_token");
  const challenge = res.headers["www-authenticate"] as string;
  expect(challenge).toMatch(/^Bearer error="invalid_token", error_description="[^"]+", /);
  expect(challenge).toContain(`resource_metadata="${METADATA_URL}"`);
  expect(challenge).toContain(`scope="botnote"`);
}

/** A 401 for a token that is not looked at because of where it was sent. */
function expectNotForHere(res: Reply) {
  expect(res.statusCode, res.body).toBe(401);
  expect(res.json().error).toBe("unauthenticated");
  expect(res.json().message).toContain("works on /mcp only");
  expect(res.headers["www-authenticate"]).toBeUndefined();
}

async function createProject(key: string, visibility: "private" | "shared" = "shared"): Promise<string> {
  const res = await call("POST", "/v1/projects", { from: LOOPBACK }, { key, name: `project ${key}`, visibility });
  expect(res.statusCode, res.body).toBe(200);
  return res.json().id as string;
}

afterEach(async () => {
  await server?.close();
});

afterAll(async () => {
  await reset();
  await pool.end();
});

describe("an OAuth access token on /mcp", () => {
  it("runs tools as the person who approved, from any address", async () => {
    await boot();
    const connection = await connect();
    const who = { bearer: connection.accessToken };

    expect(toolText(await tool("context", {}, who))).toContain("acting as: Owner (owner) · connection: Chat");
    expect(toolText(await tool("list_projects", {}, { ...who, from: LOOPBACK }))).toBeTypeOf("string");
    const proxied = await tool("list_projects", {}, {
      ...who,
      from: LOOPBACK,
      headers: { "cf-connecting-ip": "203.0.113.9", host: "notes.example.com" }
    });
    toolText(proxied);

    const [row] = await db.select().from(tokens).where(eq(tokens.id, connection.tokenId));
    expect(Date.now() - row!.lastUsedAt!.getTime()).toBeLessThan(60_000);
  });

  it("attributes what a tool writes to the connection", async () => {
    await boot();
    const projectId = await createProject("GATE");
    const connection = await connect();

    const created = await tool(
      "create_task",
      { title: "Written through OAuth", projectId, idempotencyKey: "oauth-gate-attribution" },
      { bearer: connection.accessToken }
    );
    expect(toolText(created)).toContain("GATE-1");

    const task = await call("GET", "/v1/projects/by-key/GATE/entities/by-seq/1", { from: LOOPBACK });
    expect(task.json()).toMatchObject({
      title: "Written through OAuth",
      actorTokenId: connection.tokenId,
      actor: { label: "Owner", token: "Chat" }
    });
  });

  it("sees only what its person may see", async () => {
    await boot();
    await createProject("PRIV", "private");
    await createProject("OPEN");
    const ben = await connect(await addMember("ben@example.com"), "Ben's chat");

    const listed = toolText(await tool("list_projects", {}, { bearer: ben.accessToken }));
    expect(listed).toContain("OPEN");
    expect(listed).not.toContain("PRIV");
    expect(toolText(await tool("context", {}, { bearer: ben.accessToken }))).toContain(
      "acting as: ben (member) · connection: Ben's chat"
    );
  });

  it("works for the reference client over a real connection, and still not on the REST API", async () => {
    await boot();
    const connection = await connect();
    await server.listen({ port: 0, host: LOOPBACK });
    const { port } = server.server.address() as { port: number };
    const base = `http://${LOOPBACK}:${port}`;
    const authorization = `Bearer ${connection.accessToken}`;

    const client = new Client({ name: "oauth-gate-test", version: "0.0.1" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization } } })
    );
    try {
      // Direct REST calls, one after another for as long as tool calls are
      // being served: a tool's own REST calls are let through, and a direct
      // one that arrives in the middle of them is not.
      let serving = true;
      const tools = Promise.all(
        Array.from({ length: 8 }, () => client.callTool({ name: "list_projects", arguments: {} }))
      ).finally(() => {
        serving = false;
      });
      const direct: Response[] = [];
      while (serving && direct.length < 5000) {
        direct.push(await fetch(`${base}/v1/projects`, { headers: { authorization } }));
      }
      for (const result of await tools) expect(result.isError).toBeFalsy();
      expect(direct.length).toBeGreaterThan(3);
      for (const res of direct) {
        expect(res.status).toBe(401);
        expect(((await res.json()) as { message: string }).message).toContain("works on /mcp only");
      }
    } finally {
      await client.close();
    }
  });

  it("lets a tool's REST calls through while refusing direct ones made in the middle of them", async () => {
    await boot();
    const connection = await connect();
    const who = { bearer: connection.accessToken };
    let serving = true;
    const tools = Promise.all(
      Array.from({ length: 8 }, () => tool("list_projects", {}, who).then((res) => res))
    ).finally(() => {
      serving = false;
    });
    const direct: Reply[] = [];
    while (serving && direct.length < 5000) {
      direct.push(await call("GET", "/v1/projects", who));
      // A refused call does no I/O. Without this the loop would never let
      // the tool calls' database round trips complete.
      await new Promise((resolve) => setImmediate(resolve));
    }
    for (const res of await tools) toolText(res);
    expect(direct.length).toBeGreaterThan(3);
    for (const res of direct) expectNotForHere(res);
  });

  it("is accepted with the scheme in any letter case, and from a page on another origin", async () => {
    await boot();
    const connection = await connect();
    const lowercase = { authorization: `bearer ${connection.accessToken}` };
    expect(toolText(await tool("context", {}, { headers: lowercase }))).toContain("· connection: Chat");
    // From this machine too it acts as the connection, not as the owner the
    // trusted connection would make it.
    expect(toolText(await tool("context", {}, { from: LOOPBACK, headers: lowercase }))).toContain("· connection: Chat");

    const crossSite = await tool("list_projects", {}, {
      bearer: connection.accessToken,
      headers: { origin: "https://elsewhere.example.org" }
    });
    toolText(crossSite);
  });
});

describe("an OAuth access token anywhere else", () => {
  it("is refused on the REST API, whatever else the request carries", async () => {
    await boot();
    const connection = await connect();
    const cookie = await ownerCookie();
    const bearer = connection.accessToken;

    expectNotForHere(await call("GET", "/v1/projects", { bearer }));
    expectNotForHere(await call("GET", "/v1/auth/whoami", { bearer }));
    expectNotForHere(await call("POST", "/v1/tokens", { bearer }, { name: "escape hatch" }));
    expectNotForHere(await call("DELETE", `/v1/tokens/${connection.tokenId}`, { bearer }));
    // A request that would be let in without the token is not let in with it.
    expectNotForHere(await call("GET", "/v1/projects", { bearer, from: LOOPBACK }));
    expectNotForHere(await call("GET", "/v1/projects", { bearer, cookie }));
    // Paths no route matches.
    expectNotForHere(await call("GET", "/v1/no-such-route", { bearer }));
    expectNotForHere(await call("POST", "/mcp/extra", { bearer }));

    expect(await db.select().from(tokens).where(eq(tokens.kind, "api"))).toHaveLength(0);
    expect((await call("GET", "/v1/projects", { cookie })).statusCode).toBe(200);
  });

  it("is refused on the REST API however the path or the scheme is spelled", async () => {
    await boot();
    const connection = await connect();
    const bearer = connection.accessToken;
    for (const path of ["/%761/projects", "/v1/%70rojects", "/v1/projects/", "/v1/projects?x=/mcp", "/mcp/../v1/projects"]) {
      const res = await call("GET", path, { bearer });
      expect(res.statusCode, `${path}: ${res.body}`).toBe(401);
      expect(res.json().message, path).toContain("works on /mcp only");
    }
    expectNotForHere(await call("GET", "/v1/projects", { headers: { authorization: `bearer ${bearer}` } }));
    expectNotForHere(await call("GET", "/v1/projects", { from: LOOPBACK, headers: { authorization: `BEARER ${bearer}` } }));
  });

  it("changes nothing on the public routes", async () => {
    await boot();
    const connection = await connect();
    const bearer = connection.accessToken;
    expect((await call("GET", "/health", { bearer })).statusCode).toBe(200);
    expect((await call("GET", "/v1/auth/status", { bearer })).statusCode).toBe(200);
    expect((await call("GET", OAUTH_ROUTES.protectedResourceOfMcp, { bearer })).statusCode).toBe(200);
  });
});

describe("an OAuth access token that no longer works", () => {
  it("is refused once it expires, and the refreshed one works", async () => {
    await boot();
    const connection = await connect();
    const who = { bearer: connection.accessToken };
    toolText(await tool("list_projects", {}, who));

    await db.execute(sql`UPDATE oauth_tokens SET expires_at = now() - interval '1 second' WHERE kind = 'access'`);
    expectInvalidToken(await tool("list_projects", {}, who));

    const refreshed = await refresh(connection);
    expect(refreshed.statusCode, refreshed.body).toBe(200);
    toolText(await tool("list_projects", {}, { bearer: refreshed.json().access_token as string }));
    expectInvalidToken(await tool("list_projects", {}, who));
  });

  it("is refused without trying the cookie or the trusted connection the request also has", async () => {
    await boot();
    const cookie = await ownerCookie();
    const unknown = `bno_${randomBytes(24).toString("hex")}`;

    expectInvalidToken(await tool("list_projects", {}, { bearer: unknown }));
    expectInvalidToken(await tool("list_projects", {}, { bearer: unknown, from: LOOPBACK }));
    expectInvalidToken(await tool("list_projects", {}, { bearer: unknown, cookie }));
    expectInvalidToken(await call("GET", "/mcp", { bearer: unknown }));
    expectInvalidToken(await tool("list_projects", {}, { bearer: "bno_" }));
    expectInvalidToken(
      await tool("list_projects", {}, { from: LOOPBACK, headers: { authorization: `bearer ${unknown}` } })
    );

    // The same requests without the token are let in.
    toolText(await tool("list_projects", {}, { from: LOOPBACK }));
    toolText(await tool("list_projects", {}, { cookie }));
  });

  it("is refused once its person is removed or is no longer a member", async () => {
    await boot();
    const owner = await ownerScope();
    const ben = await addMember("ben@example.com");
    const cat = await addMember("cat@example.com");
    const bens = await connect(ben, "Ben's chat");
    const cats = await connect(cat, "Cat's chat");
    const owners = await connect();
    toolText(await tool("list_projects", {}, { bearer: bens.accessToken }));
    toolText(await tool("list_projects", {}, { bearer: cats.accessToken }));

    await removeMember(owner, db, ben.userId!);
    expectInvalidToken(await tool("list_projects", {}, { bearer: bens.accessToken }));

    // The connection is still there; only the membership is gone.
    await db.execute(sql`DELETE FROM workspace_members WHERE user_id = ${cat.userId}`);
    expect(await db.select().from(tokens).where(eq(tokens.id, cats.tokenId))).toHaveLength(1);
    expectInvalidToken(await tool("list_projects", {}, { bearer: cats.accessToken }));

    await db.execute(sql`UPDATE users SET disabled_at = now() WHERE id = ${owner.userId}`);
    expectInvalidToken(await tool("list_projects", {}, { bearer: owners.accessToken }));
    await db.execute(sql`UPDATE users SET disabled_at = NULL WHERE id = ${owner.userId}`);
    toolText(await tool("list_projects", {}, { bearer: owners.accessToken }));

    // A connection that names no person acts for nobody, not for everybody.
    await db.execute(sql`UPDATE tokens SET user_id = NULL WHERE id = ${owners.tokenId}`);
    expectInvalidToken(await tool("list_projects", {}, { bearer: owners.accessToken }));
  });

  it("is refused the moment the connection is revoked in Settings", async () => {
    await boot();
    const cookie = await ownerCookie();
    const connection = await connect();
    const other = await connect(undefined, "Other app");
    toolText(await tool("list_projects", {}, { bearer: connection.accessToken }));

    const revoked = await call("DELETE", `/v1/tokens/${connection.tokenId}`, {
      cookie,
      headers: { origin: "http://localhost:80", host: "localhost" }
    });
    expect(revoked.statusCode, revoked.body).toBe(204);

    expectInvalidToken(await tool("list_projects", {}, { bearer: connection.accessToken }));
    expect((await refresh(connection)).statusCode).toBe(400);
    toolText(await tool("list_projects", {}, { bearer: other.accessToken }));
  });

  it("is refused once the client disconnects", async () => {
    await boot();
    const connection = await connect();
    const revoked = await server.inject({
      method: "POST",
      url: OAUTH_ROUTES.revoke,
      remoteAddress: LAN,
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({ token: connection.refreshToken, client_id: connection.clientId }).toString()
    });
    expect(revoked.statusCode, revoked.body).toBe(200);
    expectInvalidToken(await tool("list_projects", {}, { bearer: connection.accessToken }));
  });

  it("is refused after the server's address changed, and the client is sent back to sign-in", async () => {
    await boot();
    const connection = await connect();
    const moved = "https://moved.example.com";
    await boot({ fresh: false, oauth: { issuer: moved, resource: `${moved}/mcp` } });
    await db.execute(sql`UPDATE tokens SET last_used_at = now() - interval '1 day' WHERE id = ${connection.tokenId}`);

    const res = await tool("list_projects", {}, { bearer: connection.accessToken });
    expect(res.statusCode, res.body).toBe(401);
    expect(res.json().error).toBe("invalid_token");
    const [row] = await db.select().from(tokens).where(eq(tokens.id, connection.tokenId));
    expect(Date.now() - row!.lastUsedAt!.getTime()).toBeGreaterThan(3_600_000);
    expect(res.headers["www-authenticate"]).toContain(
      `resource_metadata="${moved}/.well-known/oauth-protected-resource/mcp"`
    );
    const refreshed = await refresh(connection);
    expect(refreshed.statusCode, refreshed.body).toBe(400);
    expect(refreshed.json().error).toBe("invalid_grant");

    await boot({ fresh: false });
    toolText(await tool("list_projects", {}, { bearer: connection.accessToken }));
  });

  it("treats a refresh token sent in its place as a token it does not know", async () => {
    await boot();
    const connection = await connect();
    const res = await tool("list_projects", {}, { bearer: connection.refreshToken });
    expect(res.statusCode, res.body).toBe(401);
    expect(res.json().error).toBe("unauthenticated");
    toolText(await tool("list_projects", {}, { bearer: connection.refreshToken, from: LOOPBACK }));
  });
});

describe("the 401 from /mcp", () => {
  it("tells a client without a token where to sign in", async () => {
    await boot();
    for (const res of [
      await tool("list_projects", {}),
      await call("GET", "/mcp"),
      await call("HEAD", "/mcp"),
      await call("DELETE", "/mcp"),
      await tool("list_projects", {}, { from: LOOPBACK, headers: { "cf-connecting-ip": "203.0.113.9" } })
    ]) {
      expect(res.statusCode, res.body).toBe(401);
      expect(res.headers["www-authenticate"]).toBe(NO_TOKEN_CHALLENGE);
    }
    const body = (await tool("list_projects", {})).json();
    expect(body.error).toBe("unauthenticated");
    expect(body.message).toContain("Sign in from your MCP client");
    expect(body.message).toContain("API token");
  });

  it("points at a document this server serves, in a form the reference client reads", async () => {
    await boot();
    const res = await tool("list_projects", {});
    const parsed = extractWWWAuthenticateParams(
      new Response(null, { status: 401, headers: { "www-authenticate": res.headers["www-authenticate"] as string } })
    );
    expect(parsed.resourceMetadataUrl?.href).toBe(METADATA_URL);
    expect(parsed.scope).toBe("botnote");
    expect(parsed.error).toBeUndefined();

    const metadata = await call("GET", parsed.resourceMetadataUrl!.pathname);
    expect(metadata.statusCode, metadata.body).toBe(200);
    expect(metadata.json()).toMatchObject({ resource: oauth.resource, authorization_servers: [ISSUER] });

    const rejected = await tool("list_projects", {}, { bearer: `bno_${"0".repeat(48)}` });
    const reparsed = extractWWWAuthenticateParams(
      new Response(null, {
        status: 401,
        headers: { "www-authenticate": rejected.headers["www-authenticate"] as string }
      })
    );
    expect(reparsed.error).toBe("invalid_token");
    expect(reparsed.resourceMetadataUrl?.href).toBe(METADATA_URL);
    expect(reparsed.scope).toBe("botnote");
  });

  it("says a token was not valid when one was sent", async () => {
    await boot();
    const res = await tool("list_projects", {}, { bearer: "bn_not_a_real_token" });
    expect(res.statusCode, res.body).toBe(401);
    expect(res.json().error).toBe("unauthenticated");
    expect(res.headers["www-authenticate"]).toBe(
      `Bearer error="invalid_token", error_description="The token is not valid.", resource_metadata="${METADATA_URL}", scope="botnote"`
    );
  });

  it("keeps a quote or backslash in the description inside its quoted string", () => {
    expect(mcpChallenge(oauth, 'a "b" \\ c')).toBe(
      `Bearer error="invalid_token", error_description="a \\"b\\" \\\\ c", resource_metadata="${METADATA_URL}", scope="botnote"`
    );
    expect(mcpChallenge(oauth)).toBe(NO_TOKEN_CHALLENGE);
  });

  it("is not what a page on another origin gets: that is refused before anything else", async () => {
    await boot();
    const cookie = await ownerCookie();
    const origin = { origin: "https://elsewhere.example.org" };
    for (const res of [
      await tool("list_projects", {}, { headers: origin }),
      await tool("list_projects", {}, { from: LOOPBACK, headers: origin }),
      await tool("list_projects", {}, { cookie, headers: origin }),
      await tool("list_projects", {}, { bearer: "bn_not_a_real_token", cookie, headers: origin })
    ]) {
      expect(res.statusCode, res.body).toBe(403);
      expect(res.json().error).toBe("cross_origin_request");
      expect(res.headers["www-authenticate"]).toBeUndefined();
    }
  });

  it("carries no challenge on the REST API", async () => {
    await boot();
    for (const res of [
      await call("GET", "/v1/projects"),
      await call("GET", "/v1/projects", { bearer: "bn_not_a_real_token" }),
      await call("GET", "/v1/no-such-route"),
      await call("POST", "/mcp/extra")
    ]) {
      expect(res.statusCode, res.body).toBe(401);
      expect(res.headers["www-authenticate"]).toBeUndefined();
    }
  });

  it("carries no challenge while OAuth is off or nobody has an account", async () => {
    await boot({ oauth: null });
    const off = await tool("list_projects", {});
    expect(off.statusCode, off.body).toBe(401);
    expect(off.headers["www-authenticate"]).toBeUndefined();
    expect(off.json().message).toMatch(/^Send a botnote API token/);

    await boot({ withOwner: false });
    const nobody = await tool("list_projects", {});
    expect(nobody.statusCode, nobody.body).toBe(401);
    expect(nobody.headers["www-authenticate"]).toBeUndefined();
    expect(nobody.json().message).toMatch(/^Send a botnote API token/);

    // Nobody can have a connection yet, so what looks like an access token
    // is an unknown token: the rest of the request decides.
    const looksLikeOne = { bearer: `bno_${"0".repeat(48)}` };
    const lan = await tool("list_projects", {}, looksLikeOne);
    expect(lan.statusCode, lan.body).toBe(401);
    expect(lan.json().error).toBe("unauthenticated");
    expect(lan.headers["www-authenticate"]).toBeUndefined();
    expect((await call("GET", "/v1/projects", looksLikeOne)).json()).toEqual({ error: "unauthenticated" });
    toolText(await tool("list_projects", {}, { ...looksLikeOne, from: LOOPBACK }));
    expect((await call("GET", "/v1/projects", { ...looksLikeOne, from: LOOPBACK })).statusCode).toBe(200);
  });
});

describe("with OAuth off", () => {
  it("treats an access token like any token it does not know", async () => {
    await boot();
    const connection = await connect();
    await boot({ fresh: false, oauth: null });
    const who = { bearer: connection.accessToken };

    const lan = await tool("list_projects", {}, who);
    expect(lan.statusCode, lan.body).toBe(401);
    expect(lan.json().error).toBe("unauthenticated");
    expect(lan.headers["www-authenticate"]).toBeUndefined();
    const rest = await call("GET", "/v1/projects", who);
    expect(rest.statusCode, rest.body).toBe(401);
    expect(rest.json()).toEqual({ error: "unauthenticated" });

    // As for an unknown API token, the trusted connection still answers, as
    // the owner and not as the connection.
    const projectId = await createProject("OFF");
    const local = await tool(
      "create_task",
      { title: "Local, not OAuth", projectId, idempotencyKey: "oauth-off-local" },
      { ...who, from: LOOPBACK }
    );
    expect(toolText(local)).toContain("OFF-1");
    const task = await call("GET", "/v1/projects/by-key/OFF/entities/by-seq/1", { from: LOOPBACK });
    expect(task.json().actorTokenId).toBeNull();
  });
});

describe("API tokens with OAuth on", () => {
  it("work on /mcp and on the REST API as before", async () => {
    await boot();
    const owner = await ownerScope();
    const { plaintext, token } = await createToken(owner, db, { name: "laptop" });
    const projectId = await createProject("API");
    const who = { bearer: plaintext };

    expect((await call("GET", "/v1/projects", who)).statusCode).toBe(200);
    expect((await call("GET", "/v1/auth/whoami", who)).json()).toMatchObject({ via: "bearer" });
    const lowercase = await call("GET", "/v1/auth/whoami", { headers: { authorization: `bearer ${plaintext}` } });
    expect(lowercase.json()).toMatchObject({ via: "bearer", identity: { token: { name: "laptop" } } });
    expect(toolText(await tool("context", {}, who))).toContain("acting as: Owner (owner) · token: laptop");
    const created = await tool("create_task", { title: "By API token", projectId, idempotencyKey: "api-on" }, who);
    expect(toolText(created)).toContain("API-1");
    const task = await call("GET", "/v1/projects/by-key/API/entities/by-seq/1", who);
    expect(task.json()).toMatchObject({ actorTokenId: token.id, actor: { label: "Owner", token: "laptop" } });

    // A write from a page on another origin: a bearer token is not something
    // a browser attaches, so the origin does not matter.
    const crossSite = await call(
      "POST",
      "/v1/projects",
      { ...who, headers: { origin: "https://elsewhere.example.org" } },
      { key: "XS", name: "cross-site" }
    );
    expect(crossSite.statusCode, crossSite.body).toBe(200);
  });

  it("are passed over when unknown, so the rest of the request still counts", async () => {
    await boot();
    const cookie = await ownerCookie();
    const who = { bearer: "bn_not_a_real_token" };

    expect((await call("GET", "/v1/projects", who)).statusCode).toBe(401);
    expect((await tool("list_projects", {}, who)).statusCode).toBe(401);
    expect((await call("GET", "/v1/projects", { ...who, from: LOOPBACK })).statusCode).toBe(200);
    expect((await call("GET", "/v1/projects", { ...who, cookie })).statusCode).toBe(200);
    toolText(await tool("list_projects", {}, { ...who, from: LOOPBACK }));
    toolText(await tool("list_projects", {}, { ...who, cookie }));
  });
});

import { sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  authConfigFromEnv,
  sessionCookieSecure,
  clientIp,
  isTrustedProxy,
  requestOrigin,
  type AuthConfig
} from "../src/rest/auth.js";
import { buildServer } from "../src/rest/server.js";
import { EmbeddingService } from "../src/service/embedding.js";
import { createToken } from "../src/service/tokens.js";
import { DEFAULT_SCOPE as S } from "../src/service/scope.js";
import { createTestDb } from "./test_db.js";

const { db, pool } = createTestDb();
const embedding = new EmbeddingService(db);

const LAN_PEER = "192.168.1.20";
const PUBLIC_CLIENT = "203.0.113.9";
const PASSWORD = "auth-test-password";

const enforcing: AuthConfig = { required: true, trustLocalhost: true, trustedProxies: ["loopback"] };

let server: FastifyInstance;
let bearer: string;
let bearerTokenId: string;

function fakeReq(remoteAddress: string, headers: Record<string, string> = {}) {
  return { headers: { host: "127.0.0.1:4280", ...headers }, socket: { remoteAddress }, ip: remoteAddress };
}

beforeAll(async () => {
  await db.execute(sql`TRUNCATE users, tokens, sessions RESTART IDENTITY CASCADE`);
  process.env.BOTNOTE_PASSWORD = PASSWORD;
  server = await buildServer({ db, embedding, logLevel: "silent", auth: enforcing });
  await server.ready();
  const created = await createToken(S, db, { name: "auth-test" });
  bearer = created.plaintext;
  bearerTokenId = created.token.id;
});

afterAll(async () => {
  delete process.env.BOTNOTE_PASSWORD;
  await server?.close();
  await pool.end();
});

describe("auth config from environment", () => {
  it("defaults to enforcing when a password is configured and the flag is unset", () => {
    expect(authConfigFromEnv({ BOTNOTE_PASSWORD: "x" }).required).toBe(true);
    expect(authConfigFromEnv({}).required).toBe(false);
    expect(authConfigFromEnv({ BOTNOTE_PASSWORD: "x", BOTNOTE_REQUIRE_AUTH: "0" }).required).toBe(false);
    expect(authConfigFromEnv({ BOTNOTE_REQUIRE_AUTH: "1" }).required).toBe(true);
  });

  it("reads an empty flag as unset", () => {
    expect(authConfigFromEnv({ BOTNOTE_PASSWORD: "x", BOTNOTE_REQUIRE_AUTH: "" }).required).toBe(true);
    expect(authConfigFromEnv({ BOTNOTE_REQUIRE_AUTH: "" }).required).toBe(false);
    expect(authConfigFromEnv({ BOTNOTE_CLIENT_IP_HEADER: "" }).clientIpHeader).toBe("auto");
  });

  it("trusts loopback by default and honours overrides", () => {
    const cfg = authConfigFromEnv({});
    expect(cfg.trustLocalhost).toBe(true);
    expect(cfg.trustedProxies).toEqual(["loopback"]);
    const custom = authConfigFromEnv({
      BOTNOTE_TRUST_LOCALHOST: "0",
      BOTNOTE_TRUST_PROXY: "loopback, 10.0.0.5, 172.16.0.0/12"
    });
    expect(custom.trustLocalhost).toBe(false);
    expect(custom.trustedProxies).toEqual(["loopback", "10.0.0.5", "172.16.0.0/12"]);
  });
});

describe("docker-compose.yml out of the box (I-6)", () => {
  const compose = readFileSync(new URL("../docker-compose.yml", import.meta.url), "utf8");
  const fallback = (name: string): string => {
    const match = new RegExp(`^\\s+${name}: \\$\\{${name}:-([^}]*)\\}$`, "m").exec(compose);
    if (!match) throw new Error(`docker-compose.yml no longer sets a fallback for ${name}`);
    return match[1]!;
  };
  const outOfTheBox = authConfigFromEnv({
    BOTNOTE_TRUST_PROXY: fallback("BOTNOTE_TRUST_PROXY"),
    BOTNOTE_CLIENT_IP_HEADER: fallback("BOTNOTE_CLIENT_IP_HEADER")
  });
  const bridgePeers = ["172.18.0.1", "172.18.0.3", "10.0.0.7", "192.168.65.1"];

  it("believes no forwarded header from a Docker or LAN peer", () => {
    for (const peer of bridgePeers) {
      expect(isTrustedProxy(peer, outOfTheBox.trustedProxies), peer).toBe(false);
      const forged = fakeReq(peer, { "x-forwarded-for": PUBLIC_CLIENT, "cf-connecting-ip": PUBLIC_CLIENT });
      expect(clientIp(forged, outOfTheBox), peer).toBe(peer);
      expect(requestOrigin(forged, outOfTheBox), peer).toBe("direct");
    }
  });

  it("believes the proxy an operator names, and still nobody else", () => {
    const configured = authConfigFromEnv({
      BOTNOTE_TRUST_PROXY: "172.18.0.1",
      BOTNOTE_CLIENT_IP_HEADER: fallback("BOTNOTE_CLIENT_IP_HEADER")
    });
    const viaProxy = fakeReq("172.18.0.1", { "x-forwarded-for": PUBLIC_CLIENT });
    expect(clientIp(viaProxy, configured)).toBe(PUBLIC_CLIENT);
    expect(clientIp(fakeReq("172.18.0.3", { "x-forwarded-for": PUBLIC_CLIENT }), configured)).toBe("172.18.0.3");
  });
});

describe("deployments behind a container network or reverse proxy", () => {
  const dockerPeer = "172.18.0.3";
  const behindProxy = authConfigFromEnv({
    BOTNOTE_PASSWORD: "x",
    BOTNOTE_TRUST_PROXY: "172.18.0.0/16",
    BOTNOTE_CLIENT_IP_HEADER: "x-forwarded-for"
  });

  it("never treats a proxy or bridge peer as the trusted local machine", () => {
    expect(requestOrigin(fakeReq(dockerPeer), behindProxy)).toBe("direct");
    expect(requestOrigin(fakeReq(dockerPeer, { "x-forwarded-for": "127.0.0.1" }), behindProxy)).toBe("proxied");
  });

  it("takes the client from the hop the proxy wrote, not from a forgeable header", () => {
    expect(
      clientIp(fakeReq(dockerPeer, { "x-forwarded-for": PUBLIC_CLIENT, "cf-connecting-ip": "1.2.3.4" }), behindProxy)
    ).toBe(PUBLIC_CLIENT);
    expect(
      clientIp(fakeReq(dockerPeer, { "x-forwarded-for": `1.2.3.4, ${PUBLIC_CLIENT}` }), behindProxy)
    ).toBe(PUBLIC_CLIENT);
    const cloudflare = { ...behindProxy, clientIpHeader: "cf-connecting-ip" as const };
    expect(
      clientIp(fakeReq(dockerPeer, { "x-forwarded-for": "1.2.3.4", "cf-connecting-ip": PUBLIC_CLIENT }), cloudflare)
    ).toBe(PUBLIC_CLIENT);
    expect(clientIp(fakeReq(dockerPeer, { "x-forwarded-for": "1.2.3.4" }), cloudflare)).toBe(dockerPeer);
  });

  it("rejects an unknown client ip header", () => {
    expect(() => authConfigFromEnv({ BOTNOTE_CLIENT_IP_HEADER: "x-real-ip" })).toThrow(/BOTNOTE_CLIENT_IP_HEADER/);
  });

  it("enforces auth for a public URL without being asked", () => {
    expect(authConfigFromEnv({ BOTNOTE_PUBLIC_URL: "https://notes.example.com" }).required).toBe(true);
    expect(
      authConfigFromEnv({ BOTNOTE_PUBLIC_URL: "https://notes.example.com", BOTNOTE_REQUIRE_AUTH: "0" }).required
    ).toBe(false);
    expect(authConfigFromEnv({ BOTNOTE_PUBLIC_URL: "http://127.0.0.1:4280" }).required).toBe(false);
    expect(authConfigFromEnv({ BOTNOTE_PUBLIC_URL: "http://localhost:4280" }).required).toBe(false);
    expect(authConfigFromEnv({ BOTNOTE_PUBLIC_URL: "not a url" }).required).toBe(false);
  });

  it("marks the session cookie Secure only when the browser uses https", () => {
    expect(sessionCookieSecure("http", { BOTNOTE_PUBLIC_URL: "https://notes.example.com" })).toBe(true);
    expect(sessionCookieSecure("https", { BOTNOTE_PUBLIC_URL: "http://192.168.1.10:4280" })).toBe(false);
    expect(sessionCookieSecure("https", {})).toBe(true);
    expect(sessionCookieSecure("http", { NODE_ENV: "production" })).toBe(false);
  });
});

describe("peer classification", () => {
  it("matches loopback in IPv4, IPv6 and v4-mapped forms", () => {
    for (const a of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) {
      expect(isTrustedProxy(a, ["loopback"])).toBe(true);
    }
    expect(isTrustedProxy(LAN_PEER, ["loopback"])).toBe(false);
  });

  it("matches exact addresses and IPv4 CIDRs", () => {
    expect(isTrustedProxy("10.0.0.5", ["10.0.0.5"])).toBe(true);
    expect(isTrustedProxy("172.20.3.4", ["172.16.0.0/12"])).toBe(true);
    expect(isTrustedProxy("172.32.0.1", ["172.16.0.0/12"])).toBe(false);
    expect(isTrustedProxy("::ffff:10.0.0.5", ["10.0.0.5"])).toBe(true);
  });

  it("only believes forwarded headers from a trusted proxy", () => {
    expect(clientIp(fakeReq("127.0.0.1", { "cf-connecting-ip": PUBLIC_CLIENT }), enforcing)).toBe(PUBLIC_CLIENT);
    expect(clientIp(fakeReq("127.0.0.1", { "x-forwarded-for": PUBLIC_CLIENT }), enforcing)).toBe(PUBLIC_CLIENT);
    expect(clientIp(fakeReq(LAN_PEER, { "x-forwarded-for": "127.0.0.1" }), enforcing)).toBe(LAN_PEER);
    expect(clientIp(fakeReq(LAN_PEER, { "cf-connecting-ip": "127.0.0.1" }), enforcing)).toBe(LAN_PEER);
    expect(clientIp(fakeReq("127.0.0.1"), enforcing)).toBe("127.0.0.1");
  });

  it("takes the rightmost x-forwarded-for hop that is not a trusted proxy", () => {
    const viaLoopback = (xff: string, cfg: AuthConfig = enforcing) =>
      clientIp(fakeReq("127.0.0.1", { "x-forwarded-for": xff }), cfg);
    // The proxy appended the real client; what the client put in front is noise.
    expect(viaLoopback(`1.2.3.4, ${PUBLIC_CLIENT}`)).toBe(PUBLIC_CLIENT);
    expect(viaLoopback(`127.0.0.1, 10.9.9.9, ${PUBLIC_CLIENT}`)).toBe(PUBLIC_CLIENT);
    // A chain of trusted proxies is skipped from the right.
    const chained: AuthConfig = { ...enforcing, trustedProxies: ["loopback", "10.0.0.0/8"] };
    expect(viaLoopback(`1.2.3.4, ${PUBLIC_CLIENT}, 10.0.0.7`, chained)).toBe(PUBLIC_CLIENT);
    expect(viaLoopback("10.0.0.7, 127.0.0.1", chained)).toBe("10.0.0.7");
    const named: AuthConfig = { ...chained, clientIpHeader: "x-forwarded-for" };
    expect(viaLoopback(`1.2.3.4, ${PUBLIC_CLIENT}, 10.0.0.7`, named)).toBe(PUBLIC_CLIENT);
  });

  it("gives each spoofed x-forwarded-for prefix the same rate-limit bucket", () => {
    const buckets = new Set(
      ["1.1.1.1", "2.2.2.2", "3.3.3.3"].map((spoofed) =>
        clientIp(fakeReq("127.0.0.1", { "x-forwarded-for": `${spoofed}, ${PUBLIC_CLIENT}` }), enforcing)
      )
    );
    expect([...buckets]).toEqual([PUBLIC_CLIENT]);
  });

  it("classifies local, proxied and direct origins", () => {
    expect(requestOrigin(fakeReq("127.0.0.1"), enforcing)).toBe("local");
    expect(requestOrigin(fakeReq("127.0.0.1", { "x-forwarded-for": PUBLIC_CLIENT }), enforcing)).toBe("proxied");
    expect(requestOrigin(fakeReq(LAN_PEER), enforcing)).toBe("direct");
    expect(requestOrigin(fakeReq(LAN_PEER, { "x-forwarded-for": "127.0.0.1" }), enforcing)).toBe("direct");
  });
});

describe("auth gate on /v1 (enforcing, loopback trusted)", () => {
  it("lets a direct loopback request through without a credential", async () => {
    const res = await server.inject({ method: "GET", url: "/v1/projects", remoteAddress: "127.0.0.1" });
    expect(res.statusCode).toBe(200);
    const who = await server.inject({ method: "GET", url: "/v1/auth/whoami", remoteAddress: "127.0.0.1" });
    expect(who.json()).toMatchObject({ authenticated: true, via: "trusted_origin", origin: "local" });
  });

  it("rejects a direct LAN request without a credential", async () => {
    const res = await server.inject({ method: "GET", url: "/v1/projects", remoteAddress: LAN_PEER });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: "unauthenticated" });
  });

  it("does not let a LAN client forge loopback through x-forwarded-for", async () => {
    const res = await server.inject({
      method: "GET",
      url: "/v1/projects",
      remoteAddress: LAN_PEER,
      headers: { "x-forwarded-for": "127.0.0.1", "cf-connecting-ip": "127.0.0.1" }
    });
    expect(res.statusCode).toBe(401);
  });

  it("rejects a proxied request without a credential", async () => {
    const res = await server.inject({
      method: "GET",
      url: "/v1/projects",
      remoteAddress: "127.0.0.1",
      headers: { "cf-connecting-ip": PUBLIC_CLIENT, "x-forwarded-for": PUBLIC_CLIENT }
    });
    expect(res.statusCode).toBe(401);
  });

  it("accepts a bearer token from LAN and from behind the proxy", async () => {
    for (const remoteAddress of [LAN_PEER, "127.0.0.1"]) {
      const res = await server.inject({
        method: "GET",
        url: "/v1/auth/whoami",
        remoteAddress,
        headers: { authorization: `Bearer ${bearer}`, "x-forwarded-for": PUBLIC_CLIENT }
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ authenticated: true, via: "bearer" });
    }
  });

  it("names a token that has no person behind it", async () => {
    const who = await server.inject({
      method: "GET",
      url: "/v1/auth/whoami",
      remoteAddress: LAN_PEER,
      headers: { authorization: `Bearer ${bearer}` }
    });
    expect(who.json().user).toBeNull();
    expect(who.json().identity).toEqual({
      user: null,
      token: { name: "auth-test", prefix: bearer.slice(0, 11), kind: "api" }
    });

    const unknown = await server.inject({
      method: "GET",
      url: "/v1/auth/whoami",
      remoteAddress: "127.0.0.1",
      headers: { authorization: "Bearer bn_not_a_real_token" }
    });
    expect(unknown.json()).toMatchObject({ via: "trusted_origin", user: null, identity: null });

    const context = await server.inject({
      method: "GET",
      url: "/v1/context",
      remoteAddress: LAN_PEER,
      headers: { authorization: `Bearer ${bearer}` }
    });
    expect(context.json().identityLine).toBe("token: auth-test (not linked to a member)");

    const brief = await server.inject({
      method: "POST",
      url: "/v1/opening-brief",
      remoteAddress: LAN_PEER,
      headers: { authorization: `Bearer ${bearer}` },
      payload: {}
    });
    expect(brief.json().markdown).toContain("_Acting as: token: auth-test (not linked to a member)_");

    const anonymous = await server.inject({ method: "POST", url: "/v1/opening-brief", remoteAddress: "127.0.0.1", payload: {} });
    expect(anonymous.json().identity).toBeNull();
    expect(anonymous.json().markdown).not.toContain("Acting as");
  });

  it("rejects a bearer token it does not know", async () => {
    const bad = await server.inject({
      method: "GET",
      url: "/v1/projects",
      remoteAddress: LAN_PEER,
      headers: { authorization: "Bearer bn_not_a_real_token" }
    });
    expect(bad.statusCode).toBe(401);
  });

  it("accepts a session cookie obtained from the master-password login", async () => {
    const login = await server.inject({
      method: "POST",
      url: "/v1/auth/login",
      remoteAddress: LAN_PEER,
      payload: { password: PASSWORD }
    });
    expect(login.statusCode).toBe(200);
    const cookie = login.cookies.find((c) => c.name === "botnote_session");
    expect(cookie).toBeDefined();

    const res = await server.inject({
      method: "GET",
      url: "/v1/auth/whoami",
      remoteAddress: LAN_PEER,
      cookies: { botnote_session: cookie!.value }
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ authenticated: true, via: "cookie", origin: "direct" });

    const wrong = await server.inject({
      method: "POST",
      url: "/v1/auth/login",
      remoteAddress: LAN_PEER,
      payload: { password: "nope" }
    });
    expect(wrong.statusCode).toBe(401);
  });

  it("leaves /health and the web root open", async () => {
    const res = await server.inject({ method: "GET", url: "/health", remoteAddress: LAN_PEER });
    expect(res.statusCode).toBe(200);
  });
});

describe("auth gate variants", () => {
  it("requires a credential from loopback when BOTNOTE_TRUST_LOCALHOST=0", async () => {
    const strict = await buildServer({
      db,
      embedding,
      logLevel: "silent",
      auth: { required: true, trustLocalhost: false, trustedProxies: ["loopback"] }
    });
    try {
      const anon = await strict.inject({ method: "GET", url: "/v1/projects", remoteAddress: "127.0.0.1" });
      expect(anon.statusCode).toBe(401);
      const withToken = await strict.inject({
        method: "GET",
        url: "/v1/projects",
        remoteAddress: "127.0.0.1",
        headers: { authorization: `Bearer ${bearer}` }
      });
      expect(withToken.statusCode).toBe(200);
    } finally {
      await strict.close();
    }
  });

  it("reports auth_disabled and lets everything through when not required", async () => {
    const open = await buildServer({
      db,
      embedding,
      logLevel: "silent",
      auth: { required: false, trustLocalhost: true, trustedProxies: ["loopback"] }
    });
    try {
      const res = await open.inject({ method: "GET", url: "/v1/auth/whoami", remoteAddress: LAN_PEER });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ authenticated: true, via: "auth_disabled", origin: "direct" });

      // Attribution does not depend on enforcement: a presented token still names the author.
      const task = await open.inject({
        method: "POST",
        url: "/v1/tasks",
        remoteAddress: LAN_PEER,
        headers: { authorization: `Bearer ${bearer}` },
        payload: { title: "written with auth off", actorKind: "agent" }
      });
      expect(task.statusCode).toBe(200);
      expect(task.json()).toMatchObject({
        actorTokenId: bearerTokenId,
        actor: { kind: "agent", label: "auth-test" }
      });
    } finally {
      await open.close();
    }
  });
});

describe("write attribution", () => {
  it("records the bearer token on tasks, worklog entries and feedback and labels them by token name", async () => {
    const headers = { authorization: `Bearer ${bearer}` };
    const task = await server.inject({
      method: "POST",
      url: "/v1/tasks",
      remoteAddress: "127.0.0.1",
      headers,
      payload: { title: "attributed via loopback + token", actorKind: "agent" }
    });
    expect(task.statusCode).toBe(200);
    expect(task.json()).toMatchObject({
      actorKind: "agent",
      actorTokenId: bearerTokenId,
      actor: { kind: "agent", label: "auth-test" }
    });
    const taskId = task.json().id as string;

    const entry = await server.inject({
      method: "POST",
      url: `/v1/entities/${taskId}/worklog`,
      remoteAddress: LAN_PEER,
      headers,
      payload: { body: "progress", actorKind: "agent" }
    });
    expect(entry.statusCode).toBe(200);
    expect(entry.json()).toMatchObject({
      actorTokenId: bearerTokenId,
      actor: { kind: "agent", label: "auth-test" }
    });

    const feedback = await server.inject({
      method: "POST",
      url: "/v1/feedback",
      remoteAddress: LAN_PEER,
      headers,
      payload: { category: "friction", title: "attributed feedback" }
    });
    expect(feedback.statusCode).toBe(200);
    expect(feedback.json()).toMatchObject({
      actorTokenId: bearerTokenId,
      actor: { label: "auth-test" }
    });

    // Reads resolve the same label, including nested entities.
    const listed = await server.inject({
      method: "GET",
      url: `/v1/entities/${taskId}/worklog`,
      remoteAddress: "127.0.0.1"
    });
    expect(listed.json()[0]).toMatchObject({ actor: { label: "auth-test" } });
    const fetched = await server.inject({
      method: "GET",
      url: `/v1/entities/${taskId}`,
      remoteAddress: "127.0.0.1"
    });
    expect(fetched.json()).toMatchObject({ actor: { kind: "agent", label: "auth-test" } });
  });

  it("attributes revisions to the bearer token and serves them with labels", async () => {
    const headers = { authorization: `Bearer ${bearer}` };
    const created = await server.inject({
      method: "POST",
      url: "/v1/tasks",
      remoteAddress: "127.0.0.1",
      payload: { title: "before edit", body: "v1" }
    });
    const taskId = created.json().id as string;

    const patched = await server.inject({
      method: "PATCH",
      url: `/v1/entities/${taskId}`,
      remoteAddress: LAN_PEER,
      headers,
      payload: { title: "after edit", body: "v2" }
    });
    expect(patched.statusCode).toBe(200);

    const revisions = await server.inject({
      method: "GET",
      url: `/v1/entities/${taskId}/revisions`,
      remoteAddress: "127.0.0.1"
    });
    expect(revisions.statusCode).toBe(200);
    expect(revisions.json()).toHaveLength(1);
    expect(revisions.json()[0]).toMatchObject({
      revision: 1,
      title: "before edit",
      body: "v1",
      actorKind: "agent",
      actorTokenId: bearerTokenId,
      actor: { kind: "agent", label: "auth-test" }
    });

    const missing = await server.inject({
      method: "GET",
      url: "/v1/entities/00000000-0000-0000-0000-000000000000/revisions",
      remoteAddress: "127.0.0.1"
    });
    expect(missing.statusCode).toBe(404);
  });

  it("falls back to the actor kind for session and trusted-loopback writes and ignores a spoofed actorTokenId", async () => {
    const loopback = await server.inject({
      method: "POST",
      url: "/v1/tasks",
      remoteAddress: "127.0.0.1",
      payload: { title: "no credential", actorKind: "human", actorTokenId: bearerTokenId }
    });
    expect(loopback.statusCode).toBe(200);
    expect(loopback.json()).toMatchObject({
      actorTokenId: null,
      actor: { kind: "human", label: "human" }
    });

    const login = await server.inject({
      method: "POST",
      url: "/v1/auth/login",
      remoteAddress: LAN_PEER,
      payload: { password: PASSWORD }
    });
    const cookie = login.cookies.find((c) => c.name === "botnote_session");
    const viaSession = await server.inject({
      method: "POST",
      url: "/v1/tasks",
      remoteAddress: LAN_PEER,
      cookies: { botnote_session: cookie!.value },
      payload: { title: "from the browser", actorKind: "human" }
    });
    expect(viaSession.statusCode).toBe(200);
    expect(viaSession.json()).toMatchObject({ actorTokenId: null, actor: { label: "human" } });
  });

  it("shows the token name on the opening brief worklog line", async () => {
    const headers = { authorization: `Bearer ${bearer}` };
    const task = await server.inject({
      method: "POST",
      url: "/v1/tasks",
      remoteAddress: LAN_PEER,
      headers,
      payload: { title: "brief attribution", status: "in_progress", actorKind: "agent" }
    });
    const taskId = task.json().id as string;
    await server.inject({
      method: "POST",
      url: `/v1/entities/${taskId}/worklog`,
      remoteAddress: LAN_PEER,
      headers,
      payload: { body: "stopped at the migration", actorKind: "agent" }
    });
    const brief = await server.inject({
      method: "POST",
      url: "/v1/opening-brief",
      remoteAddress: LAN_PEER,
      headers,
      payload: {}
    });
    expect(brief.statusCode).toBe(200);
    expect(brief.json().markdown).toContain("by auth-test: stopped at the migration");
    expect(brief.json().latestWorklog[0]).toMatchObject({ actor: { label: "auth-test" } });
  });
});

function mcpRequest(
  remoteAddress: string,
  headers: Record<string, string>,
  tool: string,
  args: Record<string, unknown>
) {
  return server.inject({
    method: "POST",
    url: "/mcp",
    remoteAddress,
    headers: { accept: "application/json, text/event-stream", ...headers },
    payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } }
  });
}

function mcpResult(payload: string): { isError?: boolean; content: Array<{ text: string }> } {
  return JSON.parse(payload).result;
}

describe("auth gate on /mcp (enforcing, loopback trusted)", () => {
  it("rejects a LAN or proxied caller without a credential before any tool runs", async () => {
    const lan = await mcpRequest(LAN_PEER, {}, "list_projects", {});
    expect(lan.statusCode).toBe(401);
    expect(lan.json().error).toBe("unauthenticated");

    const forged = await mcpRequest(
      LAN_PEER,
      { "x-forwarded-for": "127.0.0.1", "cf-connecting-ip": "127.0.0.1" },
      "list_projects",
      {}
    );
    expect(forged.statusCode).toBe(401);

    const proxied = await mcpRequest("127.0.0.1", { "cf-connecting-ip": PUBLIC_CLIENT }, "list_projects", {});
    expect(proxied.statusCode).toBe(401);

    const badToken = await mcpRequest(LAN_PEER, { authorization: "Bearer bn_not-a-token" }, "list_projects", {});
    expect(badToken.statusCode).toBe(401);
  });

  it("runs tools for a bearer token from LAN and from behind the proxy", async () => {
    const headers = { authorization: `Bearer ${bearer}` };
    const lan = await mcpRequest(LAN_PEER, headers, "list_projects", {});
    expect(lan.statusCode).toBe(200);
    expect(mcpResult(lan.payload).isError).toBeFalsy();

    const proxied = await mcpRequest(
      "127.0.0.1",
      { ...headers, "cf-connecting-ip": PUBLIC_CLIENT },
      "list_projects",
      {}
    );
    expect(proxied.statusCode).toBe(200);
    expect(mcpResult(proxied.payload).isError).toBeFalsy();
  });

  it("attributes writes made through /mcp to the caller's token", async () => {
    const project = await server.inject({
      method: "POST",
      url: "/v1/projects",
      remoteAddress: "127.0.0.1",
      payload: { key: "MCPH", name: "mcp http" }
    });
    const res = await mcpRequest(LAN_PEER, { authorization: `Bearer ${bearer}` }, "create_task", {
      title: "Created over HTTP MCP",
      projectId: project.json().id,
      idempotencyKey: "mcp-http-attribution"
    });
    expect(res.statusCode).toBe(200);
    const text = mcpResult(res.payload).content[0]!.text;
    expect(text).toContain("MCPH-1");

    const task = await server.inject({
      method: "GET",
      url: "/v1/projects/by-key/MCPH/entities/by-seq/1",
      remoteAddress: "127.0.0.1"
    });
    expect(task.json()).toMatchObject({ actorTokenId: bearerTokenId, actor: { label: "auth-test" } });
  });

  it("lets a direct loopback caller through without a credential", async () => {
    const res = await mcpRequest("127.0.0.1", {}, "list_projects", {});
    expect(res.statusCode).toBe(200);
    expect(mcpResult(res.payload).isError).toBeFalsy();
  });

  it("answers non-POST methods with 405 and, with OAuth off, 404 JSON for OAuth discovery", async () => {
    const get = await server.inject({ method: "GET", url: "/mcp", remoteAddress: "127.0.0.1" });
    expect(get.statusCode).toBe(405);
    const discovery = await server.inject({
      method: "GET",
      url: "/.well-known/oauth-authorization-server",
      remoteAddress: LAN_PEER
    });
    expect(discovery.statusCode).toBe(404);
    expect(discovery.headers["content-type"]).toContain("application/json");
  });
});

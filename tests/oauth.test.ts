import { createHash, randomBytes } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_WORKSPACE_ID,
  oauthClients,
  oauthCodes,
  oauthGrants,
  oauthTokens,
  tokens,
  users,
  workspaceMembers,
  type MemberRole,
  type OAuthClient
} from "../src/db/schema.js";
import {
  ACCESS_TOKEN_PREFIX,
  ACCESS_TOKEN_TTL_SECONDS,
  AUTHORIZATION_CODE_TTL_SECONDS,
  AuthorizationRequestError,
  DEFAULT_CLIENT_NAME,
  MAX_CLIENT_NAME_LENGTH,
  MAX_REDIRECT_URIS,
  OAuthError,
  REFRESH_REUSE_GRACE_SECONDS,
  REFRESH_TOKEN_PREFIX,
  authorizationResponseUrl,
  consumeAccessToken,
  exchangeAuthorizationCode,
  findClient,
  grantedScope,
  issueAuthorizationCode,
  normalizeResource,
  pruneExpiredOAuth,
  redirectUriAllowed,
  redirectUriProblem,
  refreshTokens,
  registerClient,
  revokeConnectionByToken,
  validateAuthorizationRequest,
  type AuthorizationRequestInput,
  type IssuedTokens,
  type OAuthConfig
} from "../src/service/oauth.js";
import { removeMember } from "../src/service/members.js";
import { scopeFor, type Scope } from "../src/service/scope.js";
import { consumeToken, createToken, listTokens, revokeToken } from "../src/service/tokens.js";
import { createTestDb } from "./test_db.js";

const { db, pool } = createTestDb();

const config: OAuthConfig = {
  issuer: "https://notes.example.com",
  resource: "https://notes.example.com/mcp"
};
const WEB_CALLBACK = "https://chat.example.com/api/mcp/auth_callback";
const NATIVE_CALLBACK = "http://localhost/callback";

async function reset() {
  await db.execute(sql`TRUNCATE users, tokens, sessions, oauth_clients, oauth_codes RESTART IDENTITY CASCADE`);
}

async function addMember(email: string, role: MemberRole): Promise<Scope> {
  const [user] = await db.insert(users).values({ email, name: email.split("@")[0]! }).returning();
  await db.insert(workspaceMembers).values({ workspaceId: DEFAULT_WORKSPACE_ID, userId: user!.id, role });
  return scopeFor(DEFAULT_WORKSPACE_ID, { userId: user!.id, role });
}

function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

function requestFor(
  client: OAuthClient,
  challenge: string,
  overrides: Partial<AuthorizationRequestInput> = {}
): AuthorizationRequestInput {
  return {
    responseType: "code",
    clientId: client.clientId,
    redirectUri: client.redirectUris[0],
    codeChallenge: challenge,
    codeChallengeMethod: "S256",
    state: "st-1",
    resource: config.resource,
    ...overrides
  };
}

async function approve(person: Scope, client: OAuthClient, redirectUri = client.redirectUris[0]!) {
  const { verifier, challenge } = pkce();
  const request = await validateAuthorizationRequest(db, config, requestFor(client, challenge, { redirectUri }));
  const { code } = await issueAuthorizationCode(person, db, request);
  return { code, verifier, redirectUri };
}

interface Connection extends IssuedTokens {
  client: OAuthClient;
}

async function connect(person: Scope, client?: OAuthClient): Promise<Connection> {
  const used = client ?? (await registerClient(db, { clientName: "Chat", redirectUris: [WEB_CALLBACK] }));
  const { code, verifier } = await approve(person, used);
  const issued = await exchangeAuthorizationCode(db, config, { code, codeVerifier: verifier, clientId: used.clientId });
  return { ...issued, client: used };
}

async function failure(promise: Promise<unknown>): Promise<OAuthError> {
  const err = await promise.then(
    () => null,
    (e: unknown) => e
  );
  expect(err).toBeInstanceOf(OAuthError);
  return err as OAuthError;
}

async function connectionCount(): Promise<number> {
  return (await db.select().from(tokens).where(eq(tokens.kind, "oauth"))).length;
}

let ann: Scope;

beforeEach(async () => {
  await reset();
  ann = await addMember("ann@example.com", "owner");
});

afterAll(async () => {
  await reset();
  await pool.end();
});

describe("redirect URIs", () => {
  it("accepts https, a loopback http address and a native app's own scheme", () => {
    for (const uri of [
      WEB_CALLBACK,
      "https://chat.example.com/cb?tenant=1",
      "http://localhost/callback",
      "http://localhost:8787/callback",
      "http://127.0.0.1:6274/oauth/callback",
      "http://[::1]/callback",
      "cursor://anysphere.cursor-mcp/oauth/callback",
      "com.example.app:/oauth2redirect"
    ]) {
      expect(redirectUriProblem(uri), uri).toBeNull();
    }
  });

  it("refuses anything a browser would run, plain http elsewhere, and ambiguous forms", () => {
    for (const uri of [
      "",
      "/callback",
      "http://chat.example.com/callback",
      "http://192.168.1.5/callback",
      "http://localhost.example.com/callback",
      "https://chat.example.com/cb#frag",
      "https://user:pw@chat.example.com/cb",
      "https://chat.example.com/a b",
      "https://chat.example.com/cb\n",
      "https://chat.example.com/\ud800",
      "javascript:alert(1)",
      "javascript://chat.example.com/%0aalert(1)",
      "data:text/html,<script>alert(1)</script>",
      "file:///etc/passwd",
      "blob:https://chat.example.com/1",
      `https://chat.example.com/${"a".repeat(2000)}`
    ]) {
      expect(redirectUriProblem(uri), uri).not.toBeNull();
    }
  });

  it("refuses a scheme that only hands a web address to a browser, or runs a system tool", () => {
    for (const uri of [
      "x-safari-https://evil.example/cb",
      "x-safari-http://evil.example/cb",
      "googlechromes://evil.example/cb",
      "googlechrome://evil.example/cb",
      "microsoft-edge:https://evil.example/cb",
      "microsoft-edge-https://evil.example/cb",
      "firefox://open-url?url=https://evil.example/cb",
      "opera-https://evil.example/cb",
      "brave://open-url?url=https://evil.example/cb",
      "X-Safari-Https://evil.example/cb",
      "ms-msdt:/id%20PCWDiagnostic",
      "search-ms:query=x&crumb=location:%5C%5Cevil.example%5Cshare",
      "ms-officecmd:%7B%7D"
    ]) {
      expect(redirectUriProblem(uri), uri).toMatch(/^must not use the .+: scheme$/);
    }
  });

  it("matches exactly, ignoring only the port of a loopback address", () => {
    const registered = [WEB_CALLBACK, "http://localhost/callback", "http://127.0.0.1:3000/cb?x=1"];
    expect(redirectUriAllowed(registered, WEB_CALLBACK)).toBe(true);
    expect(redirectUriAllowed(registered, "http://localhost:54321/callback")).toBe(true);
    expect(redirectUriAllowed(registered, "http://127.0.0.1:9/cb?x=1")).toBe(true);

    expect(redirectUriAllowed(registered, `${WEB_CALLBACK}/`)).toBe(false);
    expect(redirectUriAllowed(registered, `${WEB_CALLBACK}?next=1`)).toBe(false);
    expect(redirectUriAllowed(registered, "https://chat.example.com:8443/api/mcp/auth_callback")).toBe(false);
    expect(redirectUriAllowed(registered, "http://localhost:54321/other")).toBe(false);
    expect(redirectUriAllowed(registered, "http://127.0.0.1:54321/callback")).toBe(false);
    expect(redirectUriAllowed(registered, "http://127.0.0.1:9/cb?x=2")).toBe(false);
    expect(redirectUriAllowed(registered, "http://localhost:54321/callback#f")).toBe(false);
    expect(redirectUriAllowed(registered, "https://localhost:54321/callback")).toBe(false);
  });
});

describe("scope and resource", () => {
  it("grants the one scope whatever is asked, and echoes offline_access", () => {
    expect(grantedScope(undefined)).toBe("botnote");
    expect(grantedScope("")).toBe("botnote");
    expect(grantedScope("read write something:else")).toBe("botnote");
    expect(grantedScope("botnote offline_access")).toBe("botnote offline_access");
    expect(grantedScope("offline_access")).toBe("botnote offline_access");
  });

  it("compares resources without a trailing slash and in lower case", () => {
    expect(normalizeResource("https://notes.example.com/mcp")).toBe(config.resource);
    expect(normalizeResource("https://notes.example.com/mcp/")).toBe(config.resource);
    expect(normalizeResource("HTTPS://Notes.Example.com:443/mcp")).toBe(config.resource);
    expect(normalizeResource("https://notes.example.com")).toBe("https://notes.example.com");
    expect(normalizeResource("https://notes.example.com/mcp?x=1")).toBeNull();
    expect(normalizeResource("https://notes.example.com/mcp#x")).toBeNull();
    expect(normalizeResource("not a url")).toBeNull();
    expect(normalizeResource("urn:example:mcp")).toBeNull();
  });
});

describe("client registration", () => {
  it("stores a public client under a generated id", async () => {
    const client = await registerClient(db, {
      clientName: "  Chat  ",
      redirectUris: [WEB_CALLBACK, NATIVE_CALLBACK, WEB_CALLBACK],
      clientUri: "https://chat.example.com",
      requesterIp: "198.51.100.7"
    });
    expect(client.clientId).toMatch(/^bncl_[0-9a-f]{32}$/);
    expect(client).toMatchObject({
      source: "dcr",
      clientName: "Chat",
      redirectUris: [WEB_CALLBACK, NATIVE_CALLBACK],
      clientUri: "https://chat.example.com/",
      requesterIp: "198.51.100.7",
      expiresAt: null
    });
    expect(await findClient(db, client.clientId)).toMatchObject({ id: client.id });
    expect(await findClient(db, "bncl_unknown")).toBeNull();
  });

  it("no longer knows a client whose cached metadata has expired", async () => {
    const client = await registerClient(db, { clientName: "Chat", redirectUris: [WEB_CALLBACK] });
    await db.execute(sql`UPDATE oauth_clients SET expires_at = now() + interval '1 minute'`);
    expect(await findClient(db, client.clientId)).not.toBeNull();
    await db.execute(sql`UPDATE oauth_clients SET expires_at = now() - interval '1 second'`);
    expect(await findClient(db, client.clientId)).toBeNull();
    const err = await failure(validateAuthorizationRequest(db, config, requestFor(client, pkce().challenge)));
    expect(err).toMatchObject({ code: "invalid_client", redirectUri: null });
  });

  it("names a client that gave no name, and drops a client_uri it would not link to", async () => {
    const client = await registerClient(db, { redirectUris: [WEB_CALLBACK], clientUri: "javascript:alert(1)" });
    expect(client.clientName).toBe(DEFAULT_CLIENT_NAME);
    expect(client.clientUri).toBeNull();
    const http = await registerClient(db, { redirectUris: [WEB_CALLBACK], clientUri: "http://chat.example.com" });
    expect(http.clientUri).toBeNull();
  });

  it("takes a name nobody could see as no name", async () => {
    for (const clientName of ["\u3164", "\u2800\u2800", "\u115f", " \uffa0 \u3164 ", "\u00a0", "\u200b"]) {
      const client = await registerClient(db, { clientName, redirectUris: [WEB_CALLBACK] });
      expect(client.clientName, JSON.stringify(clientName)).toBe(DEFAULT_CLIENT_NAME);
    }
    const mixed = await registerClient(db, { clientName: "A\u3164B", redirectUris: [WEB_CALLBACK] });
    expect(mixed.clientName).toBe("A\u3164B");
  });

  it("refuses names that would mislead on the consent page", async () => {
    for (const clientName of ["Chat\u202egnp.exe", "Chat\nApproved by admin", "a".repeat(MAX_CLIENT_NAME_LENGTH + 1)]) {
      const err = await failure(registerClient(db, { clientName, redirectUris: [WEB_CALLBACK] }));
      expect(err.code).toBe("invalid_client_metadata");
    }
  });

  it("refuses an empty, oversized or unusable list of redirect URIs", async () => {
    const tooMany = Array.from({ length: MAX_REDIRECT_URIS + 1 }, (_, i) => `https://chat.example.com/cb/${i}`);
    for (const redirectUris of [[], tooMany, [WEB_CALLBACK, "http://chat.example.com/cb"], ["javascript:alert(1)"]]) {
      const err = await failure(registerClient(db, { redirectUris }));
      expect(err.code).toBe("invalid_redirect_uri");
      expect(err.statusCode).toBe(400);
    }
    expect(await db.select().from(oauthClients)).toHaveLength(0);
  });

  it("when full, drops the oldest unused client of the address that holds the most", async () => {
    const limits = { maxClients: 4 };
    const register = (name: string, requesterIp: string) =>
      registerClient(db, { clientName: name, redirectUris: [WEB_CALLBACK], requesterIp }, limits);
    const quiet = await register("quiet", "198.51.100.1");
    const flood1 = await register("flood-1", "203.0.113.50");
    const flood2 = await register("flood-2", "203.0.113.50");
    const inUse = await register("in-use", "203.0.113.50");
    await db.execute(sql`
      UPDATE oauth_clients SET created_at = now() - interval '1 hour' WHERE id = ${inUse.id}`);
    await db.execute(sql`
      UPDATE oauth_clients SET created_at = now() - interval '30 minutes' WHERE id = ${flood1.id}`);
    await connect(ann, inUse);

    const newcomer = await register("newcomer", "192.0.2.9");
    const left = (await db.select().from(oauthClients)).map((c) => c.clientName).sort();
    expect(left).toEqual(["flood-2", "in-use", "newcomer", "quiet"]);
    expect(await findClient(db, flood1.clientId)).toBeNull();
    expect(await findClient(db, quiet.clientId)).not.toBeNull();
    expect(await findClient(db, flood2.clientId)).not.toBeNull();
    expect(newcomer.clientName).toBe("newcomer");
  });

  it("displaces a client nobody approved before one that was connected once", async () => {
    const limits = { maxClients: 2 };
    const once = await registerClient(db, { clientName: "once", redirectUris: [WEB_CALLBACK] }, limits);
    const never = await registerClient(db, { clientName: "never", redirectUris: [WEB_CALLBACK] }, limits);
    const connection = await connect(ann, once);
    await revokeConnectionByToken(db, { token: connection.accessToken, clientId: once.clientId });
    await db.execute(sql`UPDATE oauth_codes SET expires_at = now() - interval '1 second'`);
    await db.execute(sql`UPDATE oauth_clients SET created_at = now() - interval '1 hour' WHERE id = ${once.id}`);

    await registerClient(db, { clientName: "third", redirectUris: [WEB_CALLBACK] }, limits);
    expect(await findClient(db, once.clientId)).not.toBeNull();
    expect(await findClient(db, never.clientId)).toBeNull();

    await registerClient(db, { clientName: "fourth", redirectUris: [WEB_CALLBACK] }, limits);
    expect(await findClient(db, once.clientId)).not.toBeNull();
    await db.execute(sql`UPDATE oauth_clients SET last_used_at = now() WHERE client_name = 'fourth'`);
    await registerClient(db, { clientName: "fifth", redirectUris: [WEB_CALLBACK] }, limits);
    expect(await findClient(db, once.clientId)).toBeNull();
  });

  it("holds the ceiling when registrations arrive together, without refusing any", async () => {
    const limits = { maxClients: 3 };
    for (const name of ["a", "b", "c"]) {
      await registerClient(db, { clientName: name, redirectUris: [WEB_CALLBACK] }, limits);
    }
    const arrivals = await Promise.all(
      ["d", "e", "f", "g", "h"].map((name) =>
        registerClient(db, { clientName: name, redirectUris: [WEB_CALLBACK] }, limits)
      )
    );
    expect(new Set(arrivals.map((c) => c.clientId)).size).toBe(5);
    expect(await db.select().from(oauthClients)).toHaveLength(3);
  });

  it("keeps a client whose code is still waiting, and refuses when every client is in use", async () => {
    const limits = { maxClients: 2 };
    const connected = await registerClient(db, { clientName: "connected", redirectUris: [WEB_CALLBACK] }, limits);
    const waiting = await registerClient(db, { clientName: "waiting", redirectUris: [WEB_CALLBACK] }, limits);
    await connect(ann, connected);
    await approve(ann, waiting);

    const err = await failure(registerClient(db, { clientName: "late", redirectUris: [WEB_CALLBACK] }, limits));
    expect(err.code).toBe("temporarily_unavailable");
    expect(err.statusCode).toBe(503);
    expect(await db.select().from(oauthClients)).toHaveLength(2);
  });
});

describe("authorization request", () => {
  let client: OAuthClient;
  const { challenge } = pkce();

  beforeEach(async () => {
    client = await registerClient(db, { clientName: "Chat", redirectUris: [WEB_CALLBACK, NATIVE_CALLBACK] });
  });

  async function refused(overrides: Partial<AuthorizationRequestInput>): Promise<AuthorizationRequestError> {
    const err = await failure(validateAuthorizationRequest(db, config, requestFor(client, challenge, overrides)));
    expect(err).toBeInstanceOf(AuthorizationRequestError);
    return err as AuthorizationRequestError;
  }

  it("accepts a complete request and fills in what the client may leave out", async () => {
    const full = await validateAuthorizationRequest(db, config, requestFor(client, challenge, { scope: "x offline_access" }));
    expect(full).toMatchObject({
      redirectUri: WEB_CALLBACK,
      codeChallenge: challenge,
      scope: "botnote offline_access",
      resource: config.resource,
      state: "st-1"
    });
    expect(full.client.id).toBe(client.id);

    const bare = await validateAuthorizationRequest(
      db,
      config,
      requestFor(client, challenge, { state: undefined, resource: undefined, scope: undefined })
    );
    expect(bare).toMatchObject({ scope: "botnote", resource: config.resource, state: null });

    const native = await validateAuthorizationRequest(
      db,
      config,
      requestFor(client, challenge, { redirectUri: "http://localhost:61234/callback", resource: `${config.resource}/` })
    );
    expect(native.redirectUri).toBe("http://localhost:61234/callback");
  });

  it("never names a redirect target until the client and its redirect URI check out", async () => {
    const unknown = await refused({ clientId: "bncl_nobody" });
    expect(unknown).toMatchObject({ code: "invalid_client", redirectUri: null, state: null });

    const noClient = await refused({ clientId: undefined });
    expect(noClient).toMatchObject({ code: "invalid_client", redirectUri: null });

    for (const redirectUri of [undefined, "https://evil.example.net/cb", `${WEB_CALLBACK}/extra`]) {
      const err = await refused({ redirectUri });
      expect(err).toMatchObject({ code: "invalid_redirect_uri", redirectUri: null, state: null });
    }
  });

  it("reports every other problem back to the client", async () => {
    const cases: Array<[Partial<AuthorizationRequestInput>, string]> = [
      [{ responseType: "token" }, "unsupported_response_type"],
      [{ responseType: undefined }, "unsupported_response_type"],
      [{ codeChallenge: undefined }, "invalid_request"],
      [{ codeChallenge: "too-short" }, "invalid_request"],
      [{ codeChallengeMethod: "plain" }, "invalid_request"],
      [{ codeChallengeMethod: undefined }, "invalid_request"],
      [{ resource: "https://other.example.com/mcp" }, "invalid_target"],
      [{ resource: "https://notes.example.com/v1" }, "invalid_target"],
      [{ resource: "" }, "invalid_target"]
    ];
    for (const [overrides, code] of cases) {
      const err = await refused(overrides);
      expect(err, JSON.stringify(overrides)).toMatchObject({ code, redirectUri: WEB_CALLBACK, state: "st-1" });
    }
    const longState = await refused({ state: "s".repeat(2001) });
    expect(longState).toMatchObject({ code: "invalid_request", redirectUri: WEB_CALLBACK, state: null });
  });

  it("builds the redirect back to the client with code or error, state and iss", () => {
    const ok = new URL(authorizationResponseUrl(config, "https://chat.example.com/cb?tenant=7", { code: "bnc_x" }, "st 1"));
    expect(ok.origin + ok.pathname).toBe("https://chat.example.com/cb");
    expect(Object.fromEntries(ok.searchParams)).toEqual({
      tenant: "7",
      code: "bnc_x",
      state: "st 1",
      iss: config.issuer
    });

    const denied = new URL(
      authorizationResponseUrl(
        config,
        "cursor://anysphere.cursor-mcp/oauth/callback",
        { error: "access_denied", errorDescription: "The request was denied." },
        null
      )
    );
    expect(denied.protocol).toBe("cursor:");
    expect(Object.fromEntries(denied.searchParams)).toEqual({
      error: "access_denied",
      error_description: "The request was denied.",
      iss: config.issuer
    });
  });
});

describe("authorization code", () => {
  let client: OAuthClient;

  beforeEach(async () => {
    client = await registerClient(db, { clientName: "Chat", redirectUris: [WEB_CALLBACK, NATIVE_CALLBACK] });
  });

  function exchange(code: string, codeVerifier: string, extra: { clientId?: string; redirectUri?: string; resource?: string } = {}) {
    return exchangeAuthorizationCode(db, config, { code, codeVerifier, clientId: client.clientId, ...extra });
  }

  it("turns an approved request into a connection that acts as the approver", async () => {
    const { code, verifier, redirectUri } = await approve(ann, client);
    expect(code).toMatch(/^bnc_[0-9a-f]{64}$/);
    const [stored] = await db.select().from(oauthCodes);
    expect(stored!.codeHash).toBe(createHash("sha256").update(code).digest("hex"));
    expect(stored!.expiresAt.getTime() - Date.now()).toBeGreaterThan((AUTHORIZATION_CODE_TTL_SECONDS - 5) * 1000);

    const issued = await exchange(code, verifier, { redirectUri, resource: `${config.resource}/` });
    expect(issued.accessToken).toMatch(/^bno_[0-9a-f]{64}$/);
    expect(issued.refreshToken).toMatch(/^bnr_[0-9a-f]{64}$/);
    expect(issued).toMatchObject({ expiresIn: ACCESS_TOKEN_TTL_SECONDS, scope: "botnote" });

    const [connection] = await db.select().from(tokens);
    expect(connection).toMatchObject({
      kind: "oauth",
      name: "Chat",
      prefix: "oauth",
      tokenHash: null,
      userId: ann.userId,
      workspaceId: DEFAULT_WORKSPACE_ID,
      lastUsedAt: null
    });

    const access = await consumeAccessToken(db, config, issued.accessToken);
    expect(access).toEqual({
      tokenId: connection!.id,
      workspaceId: DEFAULT_WORKSPACE_ID,
      userId: ann.userId,
      clientId: client.clientId
    });
    const [used] = await db.select().from(tokens);
    expect(used!.lastUsedAt).not.toBeNull();

    const stored2 = await db.select().from(oauthTokens);
    expect(stored2.map((t) => t.kind).sort()).toEqual(["access", "refresh"]);
    expect(stored2.map((t) => t.tokenHash)).not.toContain(issued.accessToken);
    const [clientRow] = await db.select().from(oauthClients);
    expect(clientRow!.lastUsedAt).not.toBeNull();
  });

  it("lets only a signed-in person approve", async () => {
    const { challenge } = pkce();
    const request = await validateAuthorizationRequest(db, config, requestFor(client, challenge));
    const err = await failure(issueAuthorizationCode(scopeFor(DEFAULT_WORKSPACE_ID), db, request));
    expect(err).toMatchObject({ code: "session_required", statusCode: 403 });
    expect(await db.select().from(oauthCodes)).toHaveLength(0);
  });

  it("issues a shorter-lived access token when configured to", async () => {
    const { code, verifier } = await approve(ann, client);
    const issued = await exchangeAuthorizationCode(
      db,
      { ...config, accessTokenTtlSeconds: 30 },
      { code, codeVerifier: verifier, clientId: client.clientId }
    );
    expect(issued.expiresIn).toBe(30);
    const [access] = await db.select().from(oauthTokens).where(eq(oauthTokens.kind, "access"));
    expect(access!.expiresAt.getTime() - Date.now()).toBeLessThan(31_000);
  });

  it("refuses a wrong verifier, client, redirect URI or resource without spending the code", async () => {
    const { code, verifier } = await approve(ann, client);
    const other = await registerClient(db, { clientName: "Other", redirectUris: [WEB_CALLBACK] });

    expect((await failure(exchange(code, pkce().verifier))).code).toBe("invalid_grant");
    expect((await failure(exchange(code, "short"))).code).toBe("invalid_grant");
    expect((await failure(exchange(code, verifier, { clientId: other.clientId }))).code).toBe("invalid_grant");
    expect((await failure(exchange(code, verifier, { redirectUri: NATIVE_CALLBACK }))).code).toBe("invalid_grant");
    expect((await failure(exchange(code, verifier, { resource: "https://other.example.com/mcp" }))).code).toBe(
      "invalid_target"
    );
    expect((await failure(exchange("bnc_unknown", verifier))).code).toBe("invalid_grant");
    expect(await connectionCount()).toBe(0);

    expect((await exchange(code, verifier)).accessToken).toMatch(/^bno_/);
  });

  it("refuses a code made out to an address the server no longer has, without spending it", async () => {
    const moved: OAuthConfig = { issuer: "https://moved.example.com", resource: "https://moved.example.com/mcp" };
    const { code, verifier } = await approve(ann, client);
    const input = { code, codeVerifier: verifier, clientId: client.clientId };
    const err = await failure(exchangeAuthorizationCode(db, moved, input));
    expect(err.code).toBe("invalid_grant");
    expect(err.message).toContain("address has changed");
    expect(await connectionCount()).toBe(0);
    expect((await exchangeAuthorizationCode(db, config, input)).accessToken).toMatch(/^bno_/);
  });

  it("refuses an expired code", async () => {
    const { code, verifier } = await approve(ann, client);
    await db.execute(sql`UPDATE oauth_codes SET expires_at = now() - interval '1 second'`);
    expect((await failure(exchange(code, verifier))).code).toBe("invalid_grant");
    expect(await connectionCount()).toBe(0);
  });

  it("ends the connection when its code is presented a second time", async () => {
    const { code, verifier } = await approve(ann, client);
    const issued = await exchange(code, verifier);
    expect(await consumeAccessToken(db, config, issued.accessToken)).not.toBeNull();

    expect((await failure(exchange(code, verifier))).code).toBe("invalid_grant");
    expect(await consumeAccessToken(db, config, issued.accessToken)).toBeNull();
    expect(await connectionCount()).toBe(0);
    expect(await db.select().from(oauthTokens)).toHaveLength(0);
  });

  it("does not let another client end a connection by presenting its used code", async () => {
    const other = await registerClient(db, { clientName: "Other", redirectUris: [WEB_CALLBACK] });
    const { code, verifier } = await approve(ann, client);
    const issued = await exchange(code, verifier);
    expect((await failure(exchange(code, verifier, { clientId: other.clientId }))).code).toBe("invalid_grant");
    expect(await consumeAccessToken(db, config, issued.accessToken)).not.toBeNull();
    expect(await connectionCount()).toBe(1);
  });

  it("lets one of two simultaneous exchanges win, then treats the other as a second use", async () => {
    const { code, verifier } = await approve(ann, client);
    const results = await Promise.allSettled([exchange(code, verifier), exchange(code, verifier)]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({ code: "invalid_grant" });
    expect(await connectionCount()).toBe(0);
  });

  it("refuses the exchange once the approver is no longer a member", async () => {
    const ben = await addMember("ben@example.com", "member");
    const { code, verifier } = await approve(ben, client);
    await removeMember(ann, db, ben.userId!);
    expect((await failure(exchange(code, verifier))).code).toBe("invalid_grant");
    expect(await connectionCount()).toBe(0);
  });

  it("gives each approval its own connection, also for the same client", async () => {
    const first = await connect(ann, client);
    const second = await connect(ann, client);
    expect(await connectionCount()).toBe(2);
    const a = await consumeAccessToken(db, config, first.accessToken);
    const b = await consumeAccessToken(db, config, second.accessToken);
    expect(a!.tokenId).not.toBe(b!.tokenId);
  });
});

describe("refresh", () => {
  let connection: Connection;

  beforeEach(async () => {
    connection = await connect(ann);
  });

  function refresh(refreshToken: string, extra: { clientId?: string; resource?: string } = {}) {
    return refreshTokens(db, config, { refreshToken, clientId: connection.client.clientId, ...extra });
  }

  async function outlastGrace() {
    await db.execute(sql`
      UPDATE oauth_tokens
         SET superseded_at = superseded_at - make_interval(secs => ${REFRESH_REUSE_GRACE_SECONDS + 1})
       WHERE superseded_at IS NOT NULL`);
  }

  it("hands out a new pair and keeps the access token already issued working", async () => {
    const next = await refresh(connection.refreshToken, { resource: config.resource });
    expect(next.accessToken).toMatch(/^bno_/);
    expect(next.refreshToken).toMatch(/^bnr_/);
    expect(next.accessToken).not.toBe(connection.accessToken);
    expect(next.refreshToken).not.toBe(connection.refreshToken);
    expect(next).toMatchObject({ expiresIn: ACCESS_TOKEN_TTL_SECONDS, scope: "botnote" });

    const fresh = await consumeAccessToken(db, config, next.accessToken);
    const earlier = await consumeAccessToken(db, config, connection.accessToken);
    expect(fresh).not.toBeNull();
    expect(earlier!.tokenId).toBe(fresh!.tokenId);
    expect(await connectionCount()).toBe(1);

    const again = await refresh(next.refreshToken);
    expect(await consumeAccessToken(db, config, again.accessToken)).not.toBeNull();
  });

  it("accepts a retried refresh within the grace period", async () => {
    const first = await refresh(connection.refreshToken);
    const retry = await refresh(connection.refreshToken);
    expect(retry.refreshToken).not.toBe(first.refreshToken);
    expect(await consumeAccessToken(db, config, first.accessToken)).not.toBeNull();
    expect(await consumeAccessToken(db, config, retry.accessToken)).not.toBeNull();
    expect((await refresh(first.refreshToken)).accessToken).toMatch(/^bno_/);
    expect((await refresh(retry.refreshToken)).accessToken).toMatch(/^bno_/);
  });

  it("gives two simultaneous refreshes a working pair each", async () => {
    const [a, b] = await Promise.all([refresh(connection.refreshToken), refresh(connection.refreshToken)]);
    expect(a.refreshToken).not.toBe(b.refreshToken);
    expect(await consumeAccessToken(db, config, a.accessToken)).not.toBeNull();
    expect(await consumeAccessToken(db, config, b.accessToken)).not.toBeNull();
    expect(await connectionCount()).toBe(1);
  });

  it("ends the connection when a retired refresh token comes back after the grace period", async () => {
    const next = await refresh(connection.refreshToken);
    await outlastGrace();

    const err = await failure(refresh(connection.refreshToken));
    expect(err.code).toBe("invalid_grant");
    expect(await connectionCount()).toBe(0);
    expect(await consumeAccessToken(db, config, next.accessToken)).toBeNull();
    expect(await consumeAccessToken(db, config, connection.accessToken)).toBeNull();
    expect((await failure(refresh(next.refreshToken))).code).toBe("invalid_grant");
  });

  it("refuses another client's refresh token without touching the connection", async () => {
    const other = await registerClient(db, { clientName: "Other", redirectUris: [WEB_CALLBACK] });
    expect((await failure(refresh(connection.refreshToken, { clientId: other.clientId }))).code).toBe("invalid_grant");
    expect((await refresh(connection.refreshToken)).accessToken).toMatch(/^bno_/);
  });

  it("refuses an access token, an unknown token, an expired token and a wrong resource", async () => {
    expect((await failure(refresh(connection.accessToken))).code).toBe("invalid_grant");
    expect((await failure(refresh("bnr_unknown"))).code).toBe("invalid_grant");
    expect((await failure(refresh(connection.refreshToken, { resource: "https://other.example.com/mcp" }))).code).toBe(
      "invalid_target"
    );
    await db.execute(sql`UPDATE oauth_tokens SET expires_at = now() - interval '1 second' WHERE kind = 'refresh'`);
    expect((await failure(refresh(connection.refreshToken))).code).toBe("invalid_grant");
    expect(await connectionCount()).toBe(1);
  });

  it("refuses a refresh for a person whose account is disabled or no longer a member", async () => {
    const ben = await addMember("ben@example.com", "member");
    const bens = await connect(ben);
    const refreshBens = (token: string) =>
      refreshTokens(db, config, { refreshToken: token, clientId: bens.client.clientId });

    await db.execute(sql`UPDATE users SET disabled_at = now() WHERE id = ${ben.userId}`);
    expect((await failure(refreshBens(bens.refreshToken))).code).toBe("invalid_grant");
    await db.execute(sql`UPDATE users SET disabled_at = NULL WHERE id = ${ben.userId}`);
    await db.execute(sql`DELETE FROM workspace_members WHERE user_id = ${ben.userId}`);
    expect((await failure(refreshBens(bens.refreshToken))).code).toBe("invalid_grant");

    await db.insert(workspaceMembers).values({ workspaceId: DEFAULT_WORKSPACE_ID, userId: ben.userId!, role: "member" });
    expect((await refreshBens(bens.refreshToken)).accessToken).toMatch(/^bno_/);
  });

  it("refuses a refresh once the connection has been ended", async () => {
    await revokeConnectionByToken(db, { token: connection.accessToken, clientId: connection.client.clientId });
    expect((await failure(refresh(connection.refreshToken))).code).toBe("invalid_grant");
  });

  it("refuses tokens made out to an address the server no longer has, until it has it again", async () => {
    const moved: OAuthConfig = { issuer: "https://moved.example.com", resource: "https://moved.example.com/mcp" };
    await db.execute(sql`UPDATE tokens SET last_used_at = now() - interval '1 day'`);
    expect(await consumeAccessToken(db, moved, connection.accessToken)).toBeNull();
    const [row] = await db.select().from(tokens);
    expect(Date.now() - row!.lastUsedAt!.getTime()).toBeGreaterThan(3_600_000);

    const input = { refreshToken: connection.refreshToken, clientId: connection.client.clientId };
    const err = await failure(refreshTokens(db, moved, input));
    expect(err.code).toBe("invalid_grant");
    expect(err.message).toContain("address has changed");
    expect(await connectionCount()).toBe(1);

    expect(await consumeAccessToken(db, config, connection.accessToken)).not.toBeNull();
    expect((await refreshTokens(db, config, input)).accessToken).toMatch(/^bno_/);
  });

  it("notes that the client is still in use", async () => {
    await db.execute(sql`UPDATE oauth_clients SET last_used_at = now() - interval '2 years'`);
    await refresh(connection.refreshToken);
    const [client] = await db.select().from(oauthClients);
    expect(Date.now() - client!.lastUsedAt!.getTime()).toBeLessThan(60_000);
  });

  it("stops working for a person who was removed", async () => {
    const ben = await addMember("ben@example.com", "member");
    const bens = await connect(ben);
    await removeMember(ann, db, ben.userId!);
    expect(await consumeAccessToken(db, config, bens.accessToken)).toBeNull();
    const err = await failure(refreshTokens(db, config, { refreshToken: bens.refreshToken, clientId: bens.client.clientId }));
    expect(err.code).toBe("invalid_grant");
    expect(await consumeAccessToken(db, config, connection.accessToken)).not.toBeNull();
  });
});

describe("access tokens", () => {
  it("are refused once expired, and are not interchangeable with other tokens", async () => {
    const connection = await connect(ann);
    const api = await createToken(ann, db, { name: "laptop" });

    expect(await consumeAccessToken(db, config, connection.refreshToken)).toBeNull();
    expect(await consumeAccessToken(db, config, api.plaintext)).toBeNull();
    expect(await consumeAccessToken(db, config, `${ACCESS_TOKEN_PREFIX}${"0".repeat(64)}`)).toBeNull();
    expect(await consumeAccessToken(db, config, "")).toBeNull();
    expect(await consumeToken(db, connection.accessToken)).toBeNull();
    expect(await consumeToken(db, connection.refreshToken)).toBeNull();

    await db.execute(sql`UPDATE oauth_tokens SET expires_at = now() - interval '1 second' WHERE kind = 'access'`);
    expect(await consumeAccessToken(db, config, connection.accessToken)).toBeNull();
    const renewed = await refreshTokens(db, config, {
      refreshToken: connection.refreshToken,
      clientId: connection.client.clientId
    });
    expect(await consumeAccessToken(db, config, renewed.accessToken)).not.toBeNull();
  });

  it("leave API tokens working as before", async () => {
    await connect(ann);
    const api = await createToken(ann, db, { name: "laptop" });
    expect(api.plaintext).toMatch(/^bn_[0-9a-f]{48}$/);
    expect(api.token).toMatchObject({ kind: "api", prefix: api.plaintext.slice(0, 11) });
    expect(await consumeToken(db, api.plaintext)).toMatchObject({ id: api.token.id, userId: ann.userId });

    const listed = await listTokens(ann, db);
    expect(listed.map((t) => t.kind).sort()).toEqual(["api", "oauth"]);
    expect(await revokeToken(ann, db, api.token.id)).toBe(true);
    expect(await consumeToken(db, api.plaintext)).toBeNull();
    expect(await connectionCount()).toBe(1);
  });
});

describe("ending a connection", () => {
  it("ends it when the client revokes either of its tokens", async () => {
    for (const pick of ["accessToken", "refreshToken"] as const) {
      const connection = await connect(ann);
      expect(await revokeConnectionByToken(db, { token: connection[pick], clientId: connection.client.clientId })).toBe(
        true
      );
      expect(await consumeAccessToken(db, config, connection.accessToken)).toBeNull();
      const err = await failure(
        refreshTokens(db, config, { refreshToken: connection.refreshToken, clientId: connection.client.clientId })
      );
      expect(err.code).toBe("invalid_grant");
    }
    expect(await connectionCount()).toBe(0);
  });

  it("ignores a revocation from another client or for an unknown token", async () => {
    const connection = await connect(ann);
    const other = await registerClient(db, { clientName: "Other", redirectUris: [WEB_CALLBACK] });
    expect(await revokeConnectionByToken(db, { token: connection.accessToken, clientId: other.clientId })).toBe(false);
    expect(await revokeConnectionByToken(db, { token: "bno_unknown", clientId: connection.client.clientId })).toBe(false);
    expect(await consumeAccessToken(db, config, connection.accessToken)).not.toBeNull();
  });

  it("ends it when the person revokes it in the token list", async () => {
    const connection = await connect(ann);
    const [listed] = await listTokens(ann, db);
    expect(listed).toMatchObject({ kind: "oauth", name: "Chat" });
    expect(await revokeToken(ann, db, listed!.id)).toBe(true);
    expect(await consumeAccessToken(db, config, connection.accessToken)).toBeNull();
    expect(await db.select().from(oauthTokens)).toHaveLength(0);
  });

  it("does not let one member revoke another member's connection", async () => {
    const ben = await addMember("ben@example.com", "member");
    const connection = await connect(ann);
    const [row] = await db.select().from(tokens);
    expect(await revokeToken(ben, db, row!.id)).toBe(false);
    expect(await listTokens(ben, db)).toHaveLength(0);
    expect(await consumeAccessToken(db, config, connection.accessToken)).not.toBeNull();
  });
});

describe("pruning", () => {
  it("drops what has expired and keeps what is live", async () => {
    const idle = await connect(ann);
    const live = await connect(ann);
    const refreshed = await refreshTokens(db, config, {
      refreshToken: live.refreshToken,
      clientId: live.client.clientId
    });
    await db.execute(sql`
      UPDATE oauth_tokens o SET expires_at = now() - interval '1 second'
        FROM oauth_grants g
       WHERE g.id = o.grant_id AND g.client_id = ${idle.client.clientId}`);
    await db.execute(sql`
      UPDATE oauth_tokens SET expires_at = now() - interval '1 second'
       WHERE token_hash = ${createHash("sha256").update(live.accessToken).digest("hex")}`);

    const pendingClient = await registerClient(db, { clientName: "Pending", redirectUris: [WEB_CALLBACK] });
    const pending = await approve(ann, pendingClient);
    const staleClient = await registerClient(db, { clientName: "Stale", redirectUris: [WEB_CALLBACK] });
    await approve(ann, staleClient);
    await db.execute(sql`
      UPDATE oauth_codes SET expires_at = now() - interval '2 hours' WHERE client_id = ${staleClient.clientId}`);
    const youngClient = await registerClient(db, { clientName: "Young", redirectUris: [WEB_CALLBACK] });
    await registerClient(db, { clientName: "Never approved", redirectUris: [WEB_CALLBACK] });
    await db.execute(sql`
      UPDATE oauth_clients SET created_at = now() - interval '31 days'
       WHERE client_id <> ${youngClient.clientId}`);
    const longAgo = await registerClient(db, { clientName: "Long ago", redirectUris: [WEB_CALLBACK] });
    const longAgoLive = await registerClient(db, { clientName: "Long ago, connected", redirectUris: [WEB_CALLBACK] });
    await connect(ann, longAgoLive);
    await db.execute(sql`
      UPDATE oauth_clients SET last_used_at = now() - interval '366 days'
       WHERE client_id IN (${longAgo.clientId}, ${longAgoLive.clientId})`);

    expect(await pruneExpiredOAuth(db)).toBe(1);

    expect(await connectionCount()).toBe(2);
    expect(await consumeAccessToken(db, config, refreshed.accessToken)).not.toBeNull();
    expect(await consumeAccessToken(db, config, idle.accessToken)).toBeNull();
    const kept = await db
      .select({ kind: oauthTokens.kind })
      .from(oauthTokens)
      .innerJoin(oauthGrants, eq(oauthGrants.id, oauthTokens.grantId))
      .where(eq(oauthGrants.clientId, live.client.clientId));
    expect(kept.filter((t) => t.kind === "access")).toHaveLength(1);
    expect(kept.filter((t) => t.kind === "refresh")).toHaveLength(2);

    // A client that was approved at least once keeps its registration after
    // its connection ends: the app may have stored the id.
    const clients = (await db.select().from(oauthClients)).map((c) => c.clientName).sort();
    expect(clients).toEqual(["Chat", "Chat", "Long ago, connected", "Pending", "Stale", "Young"]);
    expect(await db.select().from(oauthCodes)).toHaveLength(4);

    const issued = await exchangeAuthorizationCode(db, config, {
      code: pending.code,
      codeVerifier: pending.verifier,
      clientId: pendingClient.clientId
    });
    expect(issued.refreshToken.startsWith(REFRESH_TOKEN_PREFIX)).toBe(true);
    expect(await pruneExpiredOAuth(db)).toBe(0);
    expect(await connectionCount()).toBe(3);
  });
});

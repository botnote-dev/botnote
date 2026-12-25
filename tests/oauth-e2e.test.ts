import https from "node:https";
import type { AddressInfo } from "node:net";
import {
  UnauthorizedError,
  type OAuthClientProvider
} from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { oauthClients } from "../src/db/schema.js";
import type { AuthConfig } from "../src/rest/auth.js";
import { OAUTH_AUTHORIZE_PATH, OAUTH_CONSENT_ROUTES } from "../src/rest/oauth.js";
import { buildServer } from "../src/rest/server.js";
import { createClientMetadataFetcher } from "../src/rest/cimd_fetch.js";
import { EmbeddingService } from "../src/service/embedding.js";
import type { OAuthConfig } from "../src/service/oauth.js";
import { selfSignedCertificate } from "./self_signed.js";
import { createTestDb } from "./test_db.js";

/**
 * The whole sign-in as a client outside this repository sees it: the official
 * MCP SDK client finds the authorization server from a 401, gets a client_id,
 * sends the person to approve, exchanges the code, calls a tool and refreshes.
 * The daemon listens on a real port and the test plays the person's browser.
 */

const { db, pool } = createTestDb();
// Nothing is trusted for coming from this machine, as on a public server.
const auth: AuthConfig = { required: true, trustLocalhost: false, trustedProxies: [] };
const OWNER = { email: "owner@example.com", name: "Owner", password: "correct horse battery" };
const CALLBACK = "http://localhost:8765/callback";
const CLIENT_HOST = "client.example.test";
const tls = selfSignedCertificate(CLIENT_HOST);

let server: FastifyInstance;
let base: string;
let site: https.Server;
let documentUrl: string;
let documentRequests = 0;
const open: Client[] = [];

/** What an app keeps between runs. */
class Stored implements OAuthClientProvider {
  info: OAuthClientInformationMixed | undefined;
  saved: OAuthTokens | undefined;
  verifier = "";
  authorizationUrl: URL | undefined;
  tokenSaves = 0;
  clientMetadataUrl?: string;

  constructor(clientMetadataUrl?: string) {
    if (clientMetadataUrl) this.clientMetadataUrl = clientMetadataUrl;
  }

  get redirectUrl() {
    return CALLBACK;
  }
  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: "E2E client",
      redirect_uris: [CALLBACK],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none"
    };
  }
  clientInformation() {
    return this.info;
  }
  saveClientInformation(info: OAuthClientInformationMixed) {
    this.info = info;
  }
  tokens() {
    return this.saved;
  }
  saveTokens(tokens: OAuthTokens) {
    this.saved = tokens;
    this.tokenSaves++;
  }
  redirectToAuthorization(url: URL) {
    this.authorizationUrl = url;
  }
  saveCodeVerifier(verifier: string) {
    this.verifier = verifier;
  }
  codeVerifier() {
    return this.verifier;
  }
  // The client calls this when the server no longer accepts what is stored.
  invalidateCredentials(what: "all" | "client" | "tokens" | "verifier" | "discovery") {
    if (what === "all" || what === "tokens") this.saved = undefined;
    if (what === "all" || what === "client") this.info = undefined;
  }
}

function connect(provider: OAuthClientProvider): { client: Client; transport: StreamableHTTPClientTransport } {
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { authProvider: provider });
  const client = new Client({ name: "botnote-oauth-e2e", version: "0.0.1" });
  open.push(client);
  return { client, transport };
}

function textOf(result: unknown): string {
  return (result as { content: Array<{ text: string }> }).content.map((c) => c.text).join("\n");
}

interface Person {
  cookie: string;
  account: string;
}

async function signIn(): Promise<Person> {
  const res = await fetch(`${base}/v1/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({ email: OWNER.email, password: OWNER.password })
  });
  expect(res.status).toBe(200);
  const cookie = /botnote_session=[^;]+/.exec(res.headers.get("set-cookie") ?? "")?.[0];
  if (!cookie) throw new Error("login set no session cookie");
  const who = await fetch(`${base}/v1/auth/whoami`, { headers: { cookie } });
  return { cookie, account: ((await who.json()) as { user: { id: string } }).user.id };
}

const SENT_BACK = [
  "response_type",
  "client_id",
  "redirect_uri",
  "code_challenge",
  "code_challenge_method",
  "scope",
  "state",
  "resource"
];

/** What the consent page does when the person presses Approve. Returns the
 *  code from the address the browser would be sent to. */
async function approve(person: Person, authorizationUrl: URL): Promise<{ code: string; described: any }> {
  expect(`${authorizationUrl.origin}${authorizationUrl.pathname}`).toBe(`${base}${OAUTH_AUTHORIZE_PATH}`);
  const described = await fetch(`${base}${OAUTH_CONSENT_ROUTES.describe}${authorizationUrl.search}`, {
    headers: { cookie: person.cookie }
  });
  expect(described.status, await described.clone().text()).toBe(200);
  const shown = (await described.json()) as { client: { name: string } };

  const sent: Record<string, string> = { account: person.account, app: shown.client.name };
  for (const name of SENT_BACK) {
    const value = authorizationUrl.searchParams.get(name);
    if (value !== null) sent[name] = value;
  }
  const approved = await fetch(`${base}${OAUTH_CONSENT_ROUTES.approve}`, {
    method: "POST",
    headers: { cookie: person.cookie, "content-type": "application/json", origin: base },
    body: JSON.stringify(sent)
  });
  expect(approved.status, await approved.clone().text()).toBe(200);
  const to = new URL(((await approved.json()) as { redirectTo: string }).redirectTo);
  expect(`${to.origin}${to.pathname}`).toBe(CALLBACK);
  expect(to.searchParams.get("iss")).toBe(base);
  expect(to.searchParams.get("state")).toBe(authorizationUrl.searchParams.get("state"));
  return { code: to.searchParams.get("code")!, described: shown };
}

async function expireAccessTokens() {
  await db.execute(sql`UPDATE oauth_tokens SET expires_at = now() - interval '1 second' WHERE kind = 'access'`);
}

beforeAll(async () => {
  await db.execute(sql`
    TRUNCATE users, tokens, sessions, oauth_clients, oauth_codes, entities, edges, projects
    RESTART IDENTITY CASCADE
  `);

  site = https.createServer({ cert: tls.cert, key: tls.key }, (req, res) => {
    documentRequests++;
    res.writeHead(200, { "content-type": "application/json", "cache-control": "max-age=3600" });
    res.end(
      JSON.stringify({
        client_id: `https://${CLIENT_HOST}:${(site.address() as AddressInfo).port}${req.url}`,
        client_name: "Published client",
        redirect_uris: [CALLBACK],
        token_endpoint_auth_method: "none"
      })
    );
  });
  await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
  documentUrl = `https://${CLIENT_HOST}:${(site.address() as AddressInfo).port}/oauth/client.json`;

  // The address is known only once the daemon listens, and the settings are
  // read on every request, so they are filled in then.
  const oauth: OAuthConfig = {
    issuer: "",
    resource: "",
    clientMetadata: createClientMetadataFetcher({
      resolve: async () => [{ address: "127.0.0.1", family: 4 }],
      allowAddress: () => true,
      ca: tls.cert
    })
  };
  server = await buildServer({ db, embedding: new EmbeddingService(db), logLevel: "silent", auth, oauth });
  await server.listen({ port: 0, host: "127.0.0.1" });
  base = `http://127.0.0.1:${(server.server.address() as AddressInfo).port}`;
  oauth.issuer = base;
  oauth.resource = `${base}/mcp`;

  const setup = await fetch(`${base}/v1/auth/setup`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify(OWNER)
  });
  expect(setup.status, await setup.clone().text()).toBe(200);
}, 30000);

afterEach(async () => {
  await Promise.all(open.splice(0).map((client) => client.close().catch(() => {})));
});

afterAll(async () => {
  await server?.close();
  site?.closeAllConnections();
  await new Promise((resolve) => site.close(resolve));
  await db.execute(sql`
    TRUNCATE users, tokens, sessions, oauth_clients, oauth_codes, entities, edges, projects
    RESTART IDENTITY CASCADE
  `);
  await pool.end();
}, 15000);

describe("signing in with the official MCP client", () => {
  it("registers, has the person approve, calls a tool, refreshes, and stops when disconnected", async () => {
    const stored = new Stored();
    const first = connect(stored);
    await expect(first.client.connect(first.transport)).rejects.toBeInstanceOf(UnauthorizedError);

    const asked = stored.authorizationUrl!;
    expect(asked.searchParams.get("response_type")).toBe("code");
    expect(asked.searchParams.get("code_challenge_method")).toBe("S256");
    expect(asked.searchParams.get("resource")).toBe(`${base}/mcp`);
    expect(stored.info?.client_id).toMatch(/^bncl_/);

    const person = await signIn();
    const { code, described } = await approve(person, asked);
    expect(described.client).toEqual({ name: "E2E client", publisher: null });
    await first.transport.finishAuth(code);
    expect(stored.saved?.access_token).toMatch(/^bno_/);
    expect(stored.saved?.refresh_token).toMatch(/^bnr_/);
    expect(stored.tokenSaves).toBe(1);

    const second = connect(stored);
    await second.client.connect(second.transport);
    expect(second.client.getInstructions()).toContain("botnote is the user's task + memory system");
    const context = await second.client.callTool({ name: "context", arguments: {} });
    expect(textOf(context)).toContain("acting as: Owner (owner) · connection: E2E client");
    const made = await second.client.callTool({ name: "create_project", arguments: { key: "EEE", name: "e2e" } });
    expect(made.isError).toBeFalsy();

    // The access token runs out: the client refreshes without the person.
    const before = stored.saved!.access_token;
    await expireAccessTokens();
    const again = await second.client.callTool({ name: "context", arguments: {} });
    expect(textOf(again)).toContain("connection: E2E client");
    expect(stored.tokenSaves).toBe(2);
    expect(stored.saved!.access_token).not.toBe(before);
    expect(stored.authorizationUrl).toBe(asked);

    // An app started later with what was stored needs nobody either.
    const later = connect(stored);
    await later.client.connect(later.transport);
    expect(textOf(await later.client.callTool({ name: "context", arguments: {} }))).toContain("E2E client");

    // Disconnected in Settings: the next call fails and the client is sent
    // back to ask the person.
    const listed = (await (await fetch(`${base}/v1/tokens`, { headers: { cookie: person.cookie } })).json()) as Array<{
      id: string;
      kind: string;
    }>;
    expect(listed.map((t) => t.kind)).toEqual(["oauth"]);
    const removed = await fetch(`${base}/v1/tokens/${listed[0]!.id}`, {
      method: "DELETE",
      headers: { cookie: person.cookie, origin: base }
    });
    expect(removed.status).toBe(204);
    await expect(later.client.callTool({ name: "context", arguments: {} })).rejects.toBeInstanceOf(UnauthorizedError);
    expect(stored.saved).toBeUndefined();
    expect(stored.authorizationUrl).not.toBe(asked);
    // It asks as the client it already is: its registration still stands.
    expect(stored.authorizationUrl!.searchParams.get("client_id")).toBe(asked.searchParams.get("client_id"));
  }, 30000);

  it("is known by its metadata document when it has one, without registering", async () => {
    const stored = new Stored(documentUrl);
    const first = connect(stored);
    await expect(first.client.connect(first.transport)).rejects.toBeInstanceOf(UnauthorizedError);

    const asked = stored.authorizationUrl!;
    expect(asked.searchParams.get("client_id")).toBe(documentUrl);
    const registeredBefore = (await db.select().from(oauthClients)).filter((c) => c.source === "dcr").length;

    const person = await signIn();
    const { code, described } = await approve(person, asked);
    expect(described.client).toEqual({ name: "Published client", publisher: new URL(documentUrl).host });
    await first.transport.finishAuth(code);

    const second = connect(stored);
    await second.client.connect(second.transport);
    const context = await second.client.callTool({ name: "context", arguments: {} });
    expect(textOf(context)).toContain("acting as: Owner (owner) · connection: Published client");

    await expireAccessTokens();
    expect(textOf(await second.client.callTool({ name: "context", arguments: {} }))).toContain("Published client");
    expect(stored.tokenSaves).toBe(2);

    const clients = await db.select().from(oauthClients);
    expect(clients.filter((c) => c.source === "dcr")).toHaveLength(registeredBefore);
    expect(clients.filter((c) => c.source === "cimd").map((c) => c.clientId)).toEqual([documentUrl]);
    expect(documentRequests).toBe(1);
  }, 30000);

  it("leaves a client that carries an API token alone", async () => {
    const person = await signIn();
    const created = await fetch(`${base}/v1/tokens`, {
      method: "POST",
      headers: { cookie: person.cookie, "content-type": "application/json", origin: base },
      body: JSON.stringify({ name: "laptop" })
    });
    const { plaintext } = (await created.json()) as { plaintext: string };
    expect(plaintext).toMatch(/^bn_/);

    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${plaintext}` } }
    });
    const client = new Client({ name: "botnote-oauth-e2e", version: "0.0.1" });
    open.push(client);
    await client.connect(transport);
    const context = await client.callTool({ name: "context", arguments: {} });
    expect(textOf(context)).toContain("acting as: Owner (owner) · token: laptop");
  }, 30000);
});

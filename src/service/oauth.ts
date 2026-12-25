import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { and, eq, gt, isNull, lt, sql } from "drizzle-orm";
import type { Database, Executor } from "../db/client.js";
import {
  oauthClients,
  oauthCodes,
  oauthGrants,
  oauthTokens,
  tokens,
  type OAuthClient
} from "../db/schema.js";
import {
  ClientMetadataError,
  hostForDisplay,
  clientIdUrl,
  looksLikeClientIdUrl,
  type ClientMetadataFetcher
} from "./cimd.js";
import { holdMember, resolveMember } from "./members.js";
import type { Scope } from "./scope.js";
import { createConnectionToken, deleteConnectionToken, resetTokenLabelCache } from "./tokens.js";

/**
 * OAuth 2.1 authorization server for the one protected resource this daemon
 * has, its MCP endpoint. A client (claude.ai, ChatGPT, a desktop agent) sends
 * a person to sign in and approve, and gets tokens that act as that person.
 *
 * Clients are public: there are no client secrets, so PKCE (S256) is required
 * and every refresh rotates the refresh token.
 *
 * A connection is one `tokens` row of kind 'oauth' plus its grant. All
 * credentials are random strings stored as sha256, like API tokens and
 * sessions, so ending a connection takes effect at once.
 *
 * Several access and refresh tokens of one connection can be live together.
 * A client that retries a refresh whose answer was lost, or two processes
 * that share stored tokens and refresh at the same moment, each get a working
 * pair. A refresh token seen again after the grace period is treated as
 * stolen, and the whole connection ends.
 */

export const ACCESS_TOKEN_TTL_SECONDS = 60 * 60;
/** Counted from the last refresh, so a connection in use never expires. */
export const REFRESH_TOKEN_TTL_SECONDS = 90 * 24 * 60 * 60;
export const AUTHORIZATION_CODE_TTL_SECONDS = 5 * 60;
export const REFRESH_REUSE_GRACE_SECONDS = 60;

/** The one permission there is: act as the person through MCP. */
export const OAUTH_SCOPE = "botnote";
/** Accepted and echoed for clients that ask for it. A refresh token is issued
 *  either way. */
export const OFFLINE_ACCESS_SCOPE = "offline_access";

export const ACCESS_TOKEN_PREFIX = "bno_";
export const REFRESH_TOKEN_PREFIX = "bnr_";
const CODE_PREFIX = "bnc_";
const CLIENT_ID_PREFIX = "bncl_";

export const MAX_REDIRECT_URIS = 10;
export const MAX_REDIRECT_URI_LENGTH = 2000;
export const MAX_CLIENT_NAME_LENGTH = 100;
export const DEFAULT_CLIENT_NAME = "MCP client";
/** Registration is open to anyone, so the table has a ceiling. See evictIdleClients. */
export const MAX_REGISTERED_CLIENTS = 2000;
/** Metadata documents kept at once. They are copies that can be fetched
 *  again, so past this the ones closest to expiring are dropped. */
export const MAX_KEPT_METADATA_DOCUMENTS = 500;

// A registered client that nobody ever approved is dropped after this long.
const NEVER_USED_CLIENT_RETENTION_SECONDS = 30 * 24 * 60 * 60;
// One that was approved at some point may have its id stored in an app, so it
// is kept much longer after its last connection ended.
const IDLE_CLIENT_RETENTION_SECONDS = 365 * 24 * 60 * 60;
// Serialises registrations, so the ceiling holds and two of them never pick
// the same client to displace.
const REGISTRATION_LOCK_KEY = 4280_0048;
// A used or expired code stays this long, so a replay is still recognised.
const SPENT_CODE_RETENTION_MS = 60 * 60 * 1000;

export interface OAuthConfig {
  /** This authorization server's identifier: the origin of the public URL. */
  issuer: string;
  /** The MCP endpoint tokens are issued for, with no trailing slash. */
  resource: string;
  /** Shorter in tests of refresh; ACCESS_TOKEN_TTL_SECONDS otherwise. */
  accessTokenTtlSeconds?: number;
  /**
   * Reads the metadata document of a client whose client_id is a URL. Left
   * out or null, such clients are not accepted and only registered ones are.
   */
  clientMetadata?: ClientMetadataFetcher | null;
}

export type OAuthErrorCode =
  | "invalid_request"
  | "invalid_client"
  | "invalid_grant"
  | "invalid_target"
  | "unsupported_response_type"
  | "unsupported_grant_type"
  | "invalid_redirect_uri"
  | "invalid_client_metadata"
  | "temporarily_unavailable"
  | "session_required";

export class OAuthError extends Error {
  constructor(
    public code: OAuthErrorCode,
    public statusCode: number,
    message: string
  ) {
    super(message);
    this.name = "OAuthError";
  }
}

/**
 * An authorization request that cannot go ahead. `redirectUri` is set only
 * when the client and its redirect URI checked out, which is the one case in
 * which the client may be told. Otherwise the error is for the person at the
 * browser and nothing is sent anywhere.
 */
export class AuthorizationRequestError extends OAuthError {
  constructor(
    code: OAuthErrorCode,
    message: string,
    public redirectUri: string | null,
    public state: string | null
  ) {
    super(code, 400, message);
    this.name = "AuthorizationRequestError";
  }
}

function sha256(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

function newSecret(prefix: string): string {
  return `${prefix}${randomBytes(32).toString("hex")}`;
}

function constantTimeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

function invalidGrant(message: string): OAuthError {
  return new OAuthError("invalid_grant", 400, message);
}

// For a code or refresh token made out to an address this server no longer
// has. Tokens issued from it would be refused like the ones before them, so
// the client is sent back to sign-in instead of round in circles.
function addressChanged(): OAuthError {
  return invalidGrant("This server's address has changed since you connected. Connect again.");
}

// ----- redirect URIs -----

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

// Schemes a browser runs or resolves itself. A redirect is a navigation the
// consent page performs, so these must never be registered. Any other
// non-http scheme is taken as a native app's own (RFC 8252 section 7.1).
const FORBIDDEN_REDIRECT_SCHEMES = new Set([
  "javascript",
  "data",
  "vbscript",
  "blob",
  "file",
  "filesystem",
  "about",
  "view-source",
  "ftp",
  "ws",
  "wss",
  "mailto",
  "tel",
  "sms",
  "intent",
  // Handed to another browser, which opens the address that follows the
  // scheme: a website again, under a name that shows as an app's.
  "googlechrome",
  "googlechromes",
  "googlechrome-x-callback",
  "firefox",
  "firefox-focus",
  "microsoft-edge",
  "brave",
  "opera",
  "vivaldi",
  "duckduckgo",
  "x-web-search",
  // Windows handlers that run a tool with what the address carries.
  "ms-msdt",
  "ms-officecmd",
  "ms-search",
  "search-ms"
]);

// x-safari-https, microsoft-edge-http, opera-https and the like: a browser
// under another name, as above.
function wrapsWebAddress(scheme: string): boolean {
  return scheme.includes("http");
}

/** Why a redirect URI may not be registered, or null when it may. */
export function redirectUriProblem(uri: string): string | null {
  if (uri.length === 0) return "is empty";
  if (uri.length > MAX_REDIRECT_URI_LENGTH) return `is longer than ${MAX_REDIRECT_URI_LENGTH} characters`;
  // The URL parser drops tabs and line breaks silently, so the stored string
  // and the parsed one would differ.
  if (/[\u0000-\u0020\u007f]/.test(uri)) return "contains whitespace or control characters";
  // Half of a surrogate pair is not text; the database refuses to store it.
  if (/\p{Cs}/u.test(uri)) return "contains characters that are not valid text";
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return "is not an absolute URI";
  }
  if (uri.includes("#")) return "must not contain a fragment";
  if (url.username || url.password) return "must not contain credentials";
  const scheme = url.protocol.slice(0, -1);
  if (scheme === "https") return null;
  if (scheme === "http") {
    return LOOPBACK_HOSTS.has(url.hostname)
      ? null
      : "must use https unless it points at the user's own machine (localhost, 127.0.0.1 or [::1])";
  }
  if (FORBIDDEN_REDIRECT_SCHEMES.has(scheme) || wrapsWebAddress(scheme)) {
    return `must not use the ${scheme}: scheme`;
  }
  return null;
}

function loopbackParts(uri: string): { hostname: string; pathname: string; search: string } | null {
  if (redirectUriProblem(uri) !== null) return null;
  const url = new URL(uri);
  if (url.protocol !== "http:" || !LOOPBACK_HOSTS.has(url.hostname)) return null;
  return { hostname: url.hostname, pathname: url.pathname, search: url.search };
}

/**
 * Whether `requested` is one of the client's redirect URIs. The match is
 * exact, except that a native app listening on the user's own machine picks a
 * free port each time, so the port of a loopback URI is ignored.
 */
export function redirectUriAllowed(registered: readonly string[], requested: string): boolean {
  if (registered.includes(requested)) return true;
  const want = loopbackParts(requested);
  if (!want) return false;
  return registered.some((candidate) => {
    const have = loopbackParts(candidate);
    return (
      have !== null &&
      have.hostname === want.hostname &&
      have.pathname === want.pathname &&
      have.search === want.search
    );
  });
}

// ----- scope and resource -----

/** Everything grants the same access. Unknown scope names are ignored rather
 *  than refused, because clients ask for names of their own. */
export function grantedScope(requested: string | null | undefined): string {
  const asked = (requested ?? "").split(/\s+/);
  return asked.includes(OFFLINE_ACCESS_SCOPE) ? `${OAUTH_SCOPE} ${OFFLINE_ACCESS_SCOPE}` : OAUTH_SCOPE;
}

/** A resource indicator in the form it is compared in: no trailing slash,
 *  lower-case scheme and host. Null when it is not a usable resource URI. */
export function normalizeResource(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.hash || raw.includes("#") || url.search || url.username || url.password) return null;
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

function resourceMatches(config: OAuthConfig, requested: string): boolean {
  return normalizeResource(requested) === config.resource;
}

// ----- clients -----

export interface ClientRegistration {
  redirectUris: readonly string[];
  clientName?: string | null;
  clientUri?: string | null;
  requesterIp?: string | null;
}

// Characters that take up room or none and draw nothing: white space, the
// fillers Unicode says to ignore, and the blank braille cell.
const DRAWS_NOTHING = /[\p{White_Space}\p{Default_Ignorable_Code_Point}\u2800]/gu;

function clientNameFrom(raw: string | null | undefined): string {
  const name = (raw ?? "").trim();
  // A name nobody can see would leave the consent page asking about nothing.
  if (!name.replace(DRAWS_NOTHING, "")) return DEFAULT_CLIENT_NAME;
  if (name.length > MAX_CLIENT_NAME_LENGTH) {
    throw new OAuthError(
      "invalid_client_metadata",
      400,
      `client_name is longer than ${MAX_CLIENT_NAME_LENGTH} characters.`
    );
  }
  // Shown to the person who approves, and later as an author name.
  if (/[\p{Cc}\p{Cf}\p{Cs}]/u.test(name)) {
    throw new OAuthError("invalid_client_metadata", 400, "client_name must not contain control characters.");
  }
  return name;
}

/** Shown as a link on the consent page, so anything but a plain https URL is
 *  dropped. It is optional and not worth failing a registration over. */
function clientUriFrom(raw: string | null | undefined): string | null {
  if (!raw || raw.length > MAX_REDIRECT_URI_LENGTH) return null;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && !url.username && !url.password ? url.toString() : null;
  } catch {
    return null;
  }
}

function redirectUrisFrom(raw: readonly string[]): string[] {
  const uris = [...new Set(raw)];
  if (uris.length === 0) {
    throw new OAuthError("invalid_redirect_uri", 400, "redirect_uris must list at least one URI.");
  }
  if (uris.length > MAX_REDIRECT_URIS) {
    throw new OAuthError("invalid_redirect_uri", 400, `redirect_uris may list at most ${MAX_REDIRECT_URIS} URIs.`);
  }
  for (const uri of uris) {
    const problem = redirectUriProblem(uri);
    if (problem) throw new OAuthError("invalid_redirect_uri", 400, `Redirect URI ${problem}: ${uri.slice(0, 200)}`);
  }
  return uris;
}

// A client is idle unless someone is connected with it right now, or a code
// issued to it is still waiting to be exchanged.
const CLIENT_IDLE = sql`
  NOT EXISTS (SELECT 1 FROM oauth_grants g WHERE g.client_id = c.client_id)
  AND NOT EXISTS (
    SELECT 1 FROM oauth_codes k
     WHERE k.client_id = c.client_id AND k.used_at IS NULL AND k.expires_at > now()
  )`;

/**
 * Makes room when the table is full. Registration carries no credential, so
 * refusing at the ceiling would let a flood of registrations lock every new
 * client out. Instead the newcomer displaces an idle client. Ones nobody ever
 * approved go first, and among those the oldest of whichever address holds
 * the most, so an address that fills the table loses its own registrations
 * before anyone else's. Returns how many were dropped. Clients known by a
 * metadata document are neither counted nor displaced here: they are kept
 * under a ceiling of their own.
 */
async function evictIdleClients(db: Executor, count: number): Promise<number> {
  const result = await db.execute(sql`
    DELETE FROM oauth_clients
     WHERE id IN (
       SELECT c.id
         FROM oauth_clients c
         JOIN (
           SELECT COALESCE(c.requester_ip, '') AS address, count(*) AS held
             FROM oauth_clients c
            WHERE c.source = 'dcr' AND ${CLIENT_IDLE}
            GROUP BY 1
         ) a ON a.address = COALESCE(c.requester_ip, '')
        WHERE c.source = 'dcr' AND ${CLIENT_IDLE}
        ORDER BY (c.last_used_at IS NOT NULL), a.held DESC, c.created_at ASC, c.id ASC
        LIMIT ${count}
     )
  `);
  return (result as unknown as { rowCount?: number }).rowCount ?? 0;
}

/** Dynamic client registration (RFC 7591) for a public client. */
export async function registerClient(
  db: Database["db"],
  input: ClientRegistration,
  limits: { maxClients: number } = { maxClients: MAX_REGISTERED_CLIENTS }
): Promise<OAuthClient> {
  const redirectUris = redirectUrisFrom(input.redirectUris);
  const clientName = clientNameFrom(input.clientName);
  const clientUri = clientUriFrom(input.clientUri);

  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${REGISTRATION_LOCK_KEY})`);
    const [counts] = await tx
      .select({ total: sql<number>`count(*)::int` })
      .from(oauthClients)
      .where(eq(oauthClients.source, "dcr"));
    const overflow = (counts?.total ?? 0) - limits.maxClients + 1;
    if (overflow > 0 && (await evictIdleClients(tx, overflow)) < overflow) {
      throw new OAuthError(
        "temporarily_unavailable",
        503,
        "This server cannot register another client right now."
      );
    }
    const [row] = await tx
      .insert(oauthClients)
      .values({
        clientId: `${CLIENT_ID_PREFIX}${randomBytes(16).toString("hex")}`,
        source: "dcr",
        clientName,
        redirectUris,
        clientUri,
        requesterIp: input.requesterIp ?? null
      })
      .returning();
    if (!row) throw new Error("client insert returned no row");
    return row;
  });
}

export async function findClient(db: Executor, clientId: string): Promise<OAuthClient | null> {
  const [row] = await db.select().from(oauthClients).where(eq(oauthClients.clientId, clientId)).limit(1);
  if (!row) return null;
  if (row.expiresAt && row.expiresAt <= new Date()) return null;
  return row;
}

// ----- clients known by a metadata document -----

// Ways of signing in that need a secret shared with this server. A document
// is public, so it cannot hold one (and the draft forbids these).
const SHARED_SECRET_METHODS = new Set(["client_secret_basic", "client_secret_post", "client_secret_jwt"]);

/** What this server keeps of a client's metadata document, or why the
 *  document cannot be used. The reason is shown to a person, so it never
 *  repeats what the document says: its author chose those words. */
export function clientFromMetadataDocument(
  clientId: string,
  document: Record<string, unknown>
): { clientName: string; redirectUris: string[]; clientUri: string | null } {
  // The document must name the address it was fetched from, or anyone could
  // point at someone else's document and borrow its name.
  if (document.client_id !== clientId) throw new ClientMetadataError("the document names a different client");
  if ("client_secret" in document || "client_secret_expires_at" in document) {
    throw new ClientMetadataError("the document carries a client secret");
  }
  const method = document.token_endpoint_auth_method;
  if (typeof method === "string" && SHARED_SECRET_METHODS.has(method)) {
    throw new ClientMetadataError("the document asks to sign in with a client secret");
  }
  const name = document.client_name;
  if (typeof name !== "string" || !name.replace(DRAWS_NOTHING, "")) {
    throw new ClientMetadataError("the document gives no client_name");
  }
  const uris = document.redirect_uris;
  if (!Array.isArray(uris) || !uris.every((uri): uri is string => typeof uri === "string")) {
    throw new ClientMetadataError("the document lists no redirect_uris");
  }
  for (const [field, needed] of [
    ["grant_types", "authorization_code"],
    ["response_types", "code"]
  ] as const) {
    const listed = document[field];
    if (Array.isArray(listed) && !listed.includes(needed)) {
      throw new ClientMetadataError(`the document's ${field} leave out ${needed}`);
    }
  }
  try {
    return {
      clientName: clientNameFrom(name),
      redirectUris: redirectUrisFrom(uris),
      clientUri: clientUriFrom(typeof document.client_uri === "string" ? document.client_uri : null)
    };
  } catch (err) {
    if (!(err instanceof OAuthError)) throw err;
    throw new ClientMetadataError(
      err.code === "invalid_redirect_uri"
        ? "the document's redirect_uris are not ones a client may use"
        : "the document's client_name cannot be shown"
    );
  }
}

async function dropDocumentsOverCeiling(db: Executor, keep: string): Promise<void> {
  await db.execute(sql`
    DELETE FROM oauth_clients
     WHERE id IN (
       SELECT id FROM oauth_clients
        WHERE source = 'cimd' AND client_id <> ${keep}
        ORDER BY expires_at DESC NULLS LAST, id
        OFFSET ${MAX_KEPT_METADATA_DOCUMENTS - 1}
     )
  `);
}

/**
 * The client a client_id stands for, or null when there is none. A client_id
 * that is a URL is read as the address of a metadata document: fetched,
 * checked, and kept for as long as the answer allowed. A failed fetch is not
 * kept, so the next request tries again.
 */
async function resolveClient(db: Executor, config: OAuthConfig, clientId: string): Promise<OAuthClient | null> {
  if (!looksLikeClientIdUrl(clientId)) {
    const registered = await findClient(db, clientId);
    return registered?.source === "dcr" ? registered : null;
  }
  const refuse = (message: string) => new AuthorizationRequestError("invalid_client", message, null, null);
  if (!config.clientMetadata) {
    throw refuse(
      "This app identifies itself by a web address, and this server is set not to look those up. Connect it with an API token instead."
    );
  }
  const url = clientIdUrl(clientId);
  if (!url) throw refuse("The address this app identifies itself by is not one a client may use.");

  const cached = await findClient(db, clientId);
  if (cached?.source === "cimd") return cached;
  try {
    const { document, ttlSeconds } = await config.clientMetadata(clientId);
    const described = clientFromMetadataDocument(clientId, document);
    const kept = { ...described, source: "cimd" as const, expiresAt: new Date(Date.now() + ttlSeconds * 1000) };
    const [row] = await db
      .insert(oauthClients)
      .values({ clientId, ...kept })
      .onConflictDoUpdate({ target: oauthClients.clientId, set: kept })
      .returning();
    if (!row) throw new Error("client upsert returned no row");
    await dropDocumentsOverCeiling(db, clientId);
    return row;
  } catch (err) {
    if (!(err instanceof ClientMetadataError)) throw err;
    throw refuse(
      `This app's description at ${hostForDisplay(url.host)} could not be used: ${err.message}. Start again from the app.`
    );
  }
}

// ----- authorization request -----

/** The query parameters of an authorization request, as the client sent them. */
export interface AuthorizationRequestInput {
  responseType?: string;
  clientId?: string;
  redirectUri?: string;
  codeChallenge?: string;
  codeChallengeMethod?: string;
  scope?: string;
  state?: string;
  resource?: string;
}

export interface AuthorizationRequest {
  client: OAuthClient;
  redirectUri: string;
  codeChallenge: string;
  scope: string;
  resource: string;
  state: string | null;
}

const CODE_CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const CODE_VERIFIER = /^[A-Za-z0-9\-._~]{43,128}$/;
const MAX_STATE_LENGTH = 2000;

/**
 * Checks an authorization request before anything is shown or issued. The
 * client and redirect URI are checked first: until both hold, an error must
 * not be sent to the redirect URI, because it may be an attacker's.
 */
export async function validateAuthorizationRequest(
  db: Executor,
  config: OAuthConfig,
  input: AuthorizationRequestInput
): Promise<AuthorizationRequest> {
  const client = input.clientId ? await resolveClient(db, config, input.clientId) : null;
  if (!client) {
    throw new AuthorizationRequestError(
      "invalid_client",
      "This client is not registered with this server. Start the connection again from the app.",
      null,
      null
    );
  }
  const redirectUri = input.redirectUri;
  if (!redirectUri || !redirectUriAllowed(client.redirectUris, redirectUri)) {
    throw new AuthorizationRequestError(
      "invalid_redirect_uri",
      "The address this request asks to return to is not one the client registered.",
      null,
      null
    );
  }

  const state = input.state && input.state.length <= MAX_STATE_LENGTH ? input.state : null;
  const refuse = (code: OAuthErrorCode, message: string) =>
    new AuthorizationRequestError(code, message, redirectUri, state);

  if (input.state && state === null) throw refuse("invalid_request", "state is too long.");
  if (input.responseType !== "code") {
    throw refuse("unsupported_response_type", "Only response_type=code is supported.");
  }
  if (!input.codeChallenge || !CODE_CHALLENGE.test(input.codeChallenge)) {
    throw refuse("invalid_request", "A PKCE code_challenge (S256) is required.");
  }
  // A missing method means "plain" (RFC 7636), which is not accepted.
  if (input.codeChallengeMethod !== "S256") {
    throw refuse("invalid_request", "code_challenge_method must be S256.");
  }
  if (input.resource !== undefined && !resourceMatches(config, input.resource)) {
    throw refuse("invalid_target", `This server only issues tokens for ${config.resource}.`);
  }
  return {
    client,
    redirectUri,
    codeChallenge: input.codeChallenge,
    scope: grantedScope(input.scope),
    resource: config.resource,
    state
  };
}

/**
 * The person approved: issue the code the client will exchange. `scope` must
 * come from a browser session, and the caller passes one built from it only.
 * An API token or another connection can never approve a new connection.
 */
export async function issueAuthorizationCode(
  scope: Scope,
  db: Database["db"],
  request: AuthorizationRequest
): Promise<{ code: string; expiresIn: number }> {
  if (!scope.userId) {
    throw new OAuthError("session_required", 403, "Sign in to the web UI to approve this connection.");
  }
  const code = newSecret(CODE_PREFIX);
  await db.insert(oauthCodes).values({
    codeHash: sha256(code),
    clientId: request.client.clientId,
    clientName: request.client.clientName,
    redirectUri: request.redirectUri,
    codeChallenge: request.codeChallenge,
    resource: request.resource,
    scope: request.scope,
    workspaceId: scope.workspaceId,
    userId: scope.userId,
    expiresAt: new Date(Date.now() + AUTHORIZATION_CODE_TTL_SECONDS * 1000)
  });
  await db.update(oauthClients).set({ lastUsedAt: new Date() }).where(eq(oauthClients.id, request.client.id));
  return { code, expiresIn: AUTHORIZATION_CODE_TTL_SECONDS };
}

/**
 * Where to send the browser when an authorization request ends, either way.
 * `iss` names this server (RFC 9207), so a client that talks to several can
 * tell which one answered.
 */
export function authorizationResponseUrl(
  config: OAuthConfig,
  redirectUri: string,
  outcome: { code: string } | { error: string; errorDescription?: string },
  state: string | null
): string {
  const url = new URL(redirectUri);
  if ("code" in outcome) {
    url.searchParams.set("code", outcome.code);
  } else {
    url.searchParams.set("error", outcome.error);
    if (outcome.errorDescription) url.searchParams.set("error_description", outcome.errorDescription);
  }
  if (state !== null) url.searchParams.set("state", state);
  url.searchParams.set("iss", config.issuer);
  return url.toString();
}

// ----- tokens -----

export interface IssuedTokens {
  accessToken: string;
  refreshToken: string;
  /** Seconds until the access token expires. */
  expiresIn: number;
  scope: string;
}

async function issueTokenPair(
  db: Executor,
  config: OAuthConfig,
  grant: { id: string; scope: string }
): Promise<IssuedTokens> {
  const accessToken = newSecret(ACCESS_TOKEN_PREFIX);
  const refreshToken = newSecret(REFRESH_TOKEN_PREFIX);
  const expiresIn = config.accessTokenTtlSeconds ?? ACCESS_TOKEN_TTL_SECONDS;
  const now = Date.now();
  await db.insert(oauthTokens).values([
    {
      grantId: grant.id,
      kind: "access",
      tokenHash: sha256(accessToken),
      expiresAt: new Date(now + expiresIn * 1000)
    },
    {
      grantId: grant.id,
      kind: "refresh",
      tokenHash: sha256(refreshToken),
      expiresAt: new Date(now + REFRESH_TOKEN_TTL_SECONDS * 1000)
    }
  ]);
  return { accessToken, refreshToken, expiresIn, scope: grant.scope };
}

async function endConnectionOfGrant(db: Database["db"], grantId: string): Promise<void> {
  const [grant] = await db
    .select({ tokenId: oauthGrants.tokenId })
    .from(oauthGrants)
    .where(eq(oauthGrants.id, grantId))
    .limit(1);
  if (grant) await deleteConnectionToken(db, grant.tokenId);
}

export interface CodeExchange {
  code: string;
  codeVerifier: string;
  clientId: string;
  /** Optional since PKCE binds the code to the client; checked when sent. */
  redirectUri?: string;
  resource?: string;
}

/**
 * The authorization_code grant: a code and its PKCE verifier become a new
 * connection and its first tokens. A code works once. Presenting it again
 * ends the connection it produced, since one of the two presenters was not
 * the client it was issued to.
 */
export async function exchangeAuthorizationCode(
  db: Database["db"],
  config: OAuthConfig,
  input: CodeExchange
): Promise<IssuedTokens> {
  const [row] = await db.select().from(oauthCodes).where(eq(oauthCodes.codeHash, sha256(input.code))).limit(1);
  if (!row || row.clientId !== input.clientId) {
    throw invalidGrant("The authorization code is not valid for this client.");
  }
  if (row.usedAt) {
    if (row.grantId) await endConnectionOfGrant(db, row.grantId);
    throw invalidGrant("The authorization code was already used.");
  }
  if (row.expiresAt <= new Date()) throw invalidGrant("The authorization code has expired.");
  if (row.resource !== config.resource) throw addressChanged();
  if (input.redirectUri !== undefined && input.redirectUri !== row.redirectUri) {
    throw invalidGrant("redirect_uri does not match the authorization request.");
  }
  if (input.resource !== undefined && normalizeResource(input.resource) !== row.resource) {
    throw new OAuthError("invalid_target", 400, `The code was issued for ${row.resource}.`);
  }
  const challenge = CODE_VERIFIER.test(input.codeVerifier)
    ? createHash("sha256").update(input.codeVerifier).digest("base64url")
    : "";
  if (!constantTimeEqual(challenge, row.codeChallenge)) {
    throw invalidGrant("code_verifier does not match the code_challenge of the authorization request.");
  }

  type Outcome =
    | { status: "issued"; tokens: IssuedTokens }
    | { status: "not_a_member" }
    | { status: "already_used" };
  const outcome = await db.transaction(async (tx): Promise<Outcome> => {
    const member = await holdMember(tx, row.workspaceId, row.userId);
    if (!member) return { status: "not_a_member" };
    // Claim before creating: of two exchanges that got this far, one wins.
    const claimed = await tx
      .update(oauthCodes)
      .set({ usedAt: new Date() })
      .where(and(eq(oauthCodes.id, row.id), isNull(oauthCodes.usedAt)))
      .returning({ id: oauthCodes.id });
    if (claimed.length === 0) return { status: "already_used" };
    const connection = await createConnectionToken(tx, {
      workspaceId: row.workspaceId,
      userId: member.userId,
      name: row.clientName
    });
    const [grant] = await tx
      .insert(oauthGrants)
      .values({ tokenId: connection.id, clientId: row.clientId, resource: row.resource, scope: row.scope })
      .returning({ id: oauthGrants.id, scope: oauthGrants.scope });
    if (!grant) throw new Error("grant insert returned no row");
    await tx.update(oauthCodes).set({ grantId: grant.id }).where(eq(oauthCodes.id, row.id));
    return { status: "issued", tokens: await issueTokenPair(tx, config, grant) };
  });
  if (outcome.status === "not_a_member") {
    throw invalidGrant("The person who approved this connection is no longer a member.");
  }
  if (outcome.status === "already_used") {
    // Lost the race: the other exchange has committed, and this one is a
    // second use of the code.
    const [winner] = await db
      .select({ grantId: oauthCodes.grantId })
      .from(oauthCodes)
      .where(eq(oauthCodes.id, row.id))
      .limit(1);
    if (winner?.grantId) await endConnectionOfGrant(db, winner.grantId);
    throw invalidGrant("The authorization code was already used.");
  }
  // The connection's name was cached, if at all, before it was committed.
  resetTokenLabelCache();
  return outcome.tokens;
}

export interface TokenRefresh {
  refreshToken: string;
  clientId: string;
  resource?: string;
}

/**
 * The refresh_token grant. Every refresh hands out a new refresh token and
 * retires the one presented. A retired one still works for
 * REFRESH_REUSE_GRACE_SECONDS, which covers a client that retries a refresh
 * whose answer never arrived. After that it can only come from someone who
 * copied it, so the connection ends for everyone holding its tokens.
 */
export async function refreshTokens(
  db: Database["db"],
  config: OAuthConfig,
  input: TokenRefresh
): Promise<IssuedTokens> {
  const [row] = await db
    .select({
      id: oauthTokens.id,
      expiresAt: oauthTokens.expiresAt,
      grantId: oauthGrants.id,
      clientId: oauthGrants.clientId,
      resource: oauthGrants.resource,
      scope: oauthGrants.scope,
      workspaceId: tokens.workspaceId,
      userId: tokens.userId
    })
    .from(oauthTokens)
    .innerJoin(oauthGrants, eq(oauthGrants.id, oauthTokens.grantId))
    .innerJoin(tokens, eq(tokens.id, oauthGrants.tokenId))
    .where(and(eq(oauthTokens.tokenHash, sha256(input.refreshToken)), eq(oauthTokens.kind, "refresh")))
    .limit(1);
  if (!row || row.clientId !== input.clientId) {
    throw invalidGrant("The refresh token is not valid for this client.");
  }
  if (row.expiresAt <= new Date()) throw invalidGrant("The refresh token has expired. Connect again.");
  if (row.resource !== config.resource) throw addressChanged();
  if (input.resource !== undefined && normalizeResource(input.resource) !== row.resource) {
    throw new OAuthError("invalid_target", 400, `The connection was made for ${row.resource}.`);
  }
  const member = row.userId ? await resolveMember(db, row.workspaceId, row.userId) : null;
  if (!member) throw invalidGrant("The person who approved this connection is no longer a member.");

  // Retiring the token and issuing its successors happen together: a token
  // retired with nothing to replace it would strand the client, and a later
  // retry would look like theft.
  type Outcome = { status: "issued"; tokens: IssuedTokens } | { status: "ended" } | { status: "reused" };
  const outcome = await db.transaction(async (tx): Promise<Outcome> => {
    // Whatever is ending this connection right now waits for this lock, and
    // then removes the new pair with the rest. It is taken before any token
    // row is touched because ending a connection locks the grant first too:
    // the other order could deadlock with it.
    const [grant] = await tx
      .select({ id: oauthGrants.id })
      .from(oauthGrants)
      .where(eq(oauthGrants.id, row.grantId))
      .for("share");
    if (!grant) return { status: "ended" };
    // One statement, so concurrent refreshes agree on when the token was
    // first exchanged.
    const [retired] = await tx
      .update(oauthTokens)
      .set({ supersededAt: sql`COALESCE(${oauthTokens.supersededAt}, now())` })
      .where(eq(oauthTokens.id, row.id))
      .returning({
        reused: sql<boolean>`${oauthTokens.supersededAt} < now() - make_interval(secs => ${REFRESH_REUSE_GRACE_SECONDS})`
      });
    if (!retired) return { status: "ended" };
    if (retired.reused) return { status: "reused" };
    await tx.update(oauthClients).set({ lastUsedAt: new Date() }).where(eq(oauthClients.clientId, row.clientId));
    return { status: "issued", tokens: await issueTokenPair(tx, config, { id: row.grantId, scope: row.scope }) };
  });
  if (outcome.status === "ended") throw invalidGrant("The connection has been ended. Connect again.");
  if (outcome.status === "reused") {
    await endConnectionOfGrant(db, row.grantId);
    throw invalidGrant("The refresh token was used before. The connection has been ended; connect again.");
  }
  return outcome.tokens;
}

/** Who an access token acts for. The transport still checks that the person
 *  is a member, as it does for an API token. */
export interface OAuthAccess {
  /** The connection's `tokens` row: what the request is attributed to. */
  tokenId: string;
  workspaceId: string;
  userId: string | null;
  clientId: string;
}

/**
 * Look up an access token by its plaintext. Null when it is unknown, expired,
 * not an access token, or was issued for another address than this server
 * has now (BOTNOTE_PUBLIC_URL changed since). Bumps the connection's
 * last_used_at on success. Unscoped by design, like consumeToken.
 */
export async function consumeAccessToken(
  db: Database["db"],
  config: OAuthConfig,
  plaintext: string
): Promise<OAuthAccess | null> {
  if (!plaintext.startsWith(ACCESS_TOKEN_PREFIX)) return null;
  const [row] = await db
    .select({
      tokenId: tokens.id,
      workspaceId: tokens.workspaceId,
      userId: tokens.userId,
      clientId: oauthGrants.clientId
    })
    .from(oauthTokens)
    .innerJoin(oauthGrants, eq(oauthGrants.id, oauthTokens.grantId))
    .innerJoin(tokens, eq(tokens.id, oauthGrants.tokenId))
    .where(
      and(
        eq(oauthTokens.tokenHash, sha256(plaintext)),
        eq(oauthTokens.kind, "access"),
        gt(oauthTokens.expiresAt, new Date()),
        eq(oauthGrants.resource, config.resource)
      )
    )
    .limit(1);
  if (!row) return null;
  await db.update(tokens).set({ lastUsedAt: new Date() }).where(eq(tokens.id, row.tokenId));
  return row;
}

/**
 * Token revocation (RFC 7009): the client disconnects. Either token of a
 * connection ends the whole connection. False when the token is unknown or
 * belongs to another client, which the endpoint does not tell apart from
 * success.
 */
export async function revokeConnectionByToken(
  db: Database["db"],
  input: { token: string; clientId: string }
): Promise<boolean> {
  const [row] = await db
    .select({ tokenId: oauthGrants.tokenId, clientId: oauthGrants.clientId })
    .from(oauthTokens)
    .innerJoin(oauthGrants, eq(oauthGrants.id, oauthTokens.grantId))
    .where(eq(oauthTokens.tokenHash, sha256(input.token)))
    .limit(1);
  if (!row || row.clientId !== input.clientId) return false;
  return deleteConnectionToken(db, row.tokenId);
}

/**
 * Daemon-level maintenance across all workspaces, like session pruning.
 * Drops spent codes and expired tokens, then every connection left without a
 * usable token (nobody refreshed it within REFRESH_TOKEN_TTL_SECONDS), then
 * registered clients that are idle and either were never approved or were
 * last used long ago. Returns the connections ended.
 */
export async function pruneExpiredOAuth(db: Database["db"]): Promise<number> {
  await db.delete(oauthCodes).where(lt(oauthCodes.expiresAt, new Date(Date.now() - SPENT_CODE_RETENTION_MS)));
  await db.delete(oauthTokens).where(lt(oauthTokens.expiresAt, new Date()));
  const ended = await db.execute(sql`
    DELETE FROM tokens t
     WHERE t.kind = 'oauth'
       AND NOT EXISTS (
         SELECT 1 FROM oauth_grants g
           JOIN oauth_tokens o ON o.grant_id = g.id
          WHERE g.token_id = t.id AND o.superseded_at IS NULL
       )
  `);
  // A metadata document past its time is fetched again when next needed.
  await db.execute(sql`DELETE FROM oauth_clients WHERE source = 'cimd' AND expires_at < now()`);
  await db.execute(sql`
    DELETE FROM oauth_clients c
     WHERE c.source = 'dcr'
       AND ${CLIENT_IDLE}
       AND (
         (c.last_used_at IS NULL
          AND c.created_at < now() - make_interval(secs => ${NEVER_USED_CLIENT_RETENTION_SECONDS}))
         OR c.last_used_at < now() - make_interval(secs => ${IDLE_CLIENT_RETENTION_SECONDS})
       )
  `);
  const count = (ended as unknown as { rowCount?: number }).rowCount ?? 0;
  if (count > 0) resetTokenLabelCache();
  return count;
}

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { envValue } from "../config.js";
import {
  AuthorizationRequestError,
  OAUTH_SCOPE,
  OFFLINE_ACCESS_SCOPE,
  OAuthError,
  authorizationResponseUrl,
  exchangeAuthorizationCode,
  issueAuthorizationCode,
  refreshTokens,
  registerClient,
  revokeConnectionByToken,
  validateAuthorizationRequest,
  type AuthorizationRequest,
  type IssuedTokens,
  type OAuthConfig
} from "../service/oauth.js";
import { getAccount } from "../service/users.js";
import { addressGroup, clientIp, isLoopbackHost } from "./auth.js";
import { fetchClientMetadata } from "./cimd_fetch.js";
import { MCP_PATH } from "./mcp.js";
import type { ServerContext } from "./server.js";

/**
 * The OAuth endpoints a client talks to directly: the two discovery
 * documents, registration, the token endpoint and revocation. None of them
 * reads a cookie or acts on a trusted connection. What they do depends only
 * on what the request carries, so they are public and open to any origin.
 *
 * The authorization endpoint is not here: it is a page of the web UI, where
 * a signed-in person approves.
 */

const PROTECTED_RESOURCE_PATH = "/.well-known/oauth-protected-resource";

export const OAUTH_ROUTES = {
  protectedResource: PROTECTED_RESOURCE_PATH,
  // Where a client looks first for a resource at /mcp (RFC 9728 section 3.1).
  protectedResourceOfMcp: `${PROTECTED_RESOURCE_PATH}${MCP_PATH}`,
  authorizationServer: "/.well-known/oauth-authorization-server",
  register: "/oauth/register",
  token: "/oauth/token",
  revoke: "/oauth/revoke"
} as const;

/** The authorization endpoint: a page of the web UI. What it shows and does
 *  comes from OAUTH_CONSENT_ROUTES. */
export const OAUTH_AUTHORIZE_PATH = "/oauth/authorize";

export const OAUTH_CONSENT_ROUTES = {
  describe: "/v1/oauth/authorize",
  approve: "/v1/oauth/authorize/approve",
  deny: "/v1/oauth/authorize/deny"
} as const;

const OAUTH_PATHS: ReadonlySet<string> = new Set(Object.values(OAUTH_ROUTES));

/** Whether a decoded request path is one of the endpoints above. */
export function isOAuthEndpointPath(path: string): boolean {
  return OAUTH_PATHS.has(path);
}

/**
 * OAuth settings from the environment. `config` is null when sign-in for MCP
 * clients cannot be offered here; `note` is a line for the boot log, or null
 * when there is nothing to say.
 *
 *   BOTNOTE_PUBLIC_URL  The address clients are given. It becomes the issuer,
 *                       so it must be https and name the root of the site:
 *                       every endpoint address is derived from it, never
 *                       from the request. With such an address sign-in is
 *                       offered; without one it is not, and says nothing.
 *   BOTNOTE_OAUTH       "0" to not offer it. "1" to offer it also at an http
 *                       address of this machine, for trying it out; then a
 *                       public URL that will not do is reported. Any other
 *                       value is not guessed at: it leaves sign-in off.
 *   BOTNOTE_OAUTH_CIMD  "off" for a server that cannot reach the internet: a
 *                       client that identifies itself by the URL of a
 *                       metadata document is then neither announced nor
 *                       accepted, and clients register themselves instead.
 */
const SWITCHED_ON: ReadonlySet<string> = new Set(["1", "true", "on", "yes"]);
const SWITCHED_OFF: ReadonlySet<string> = new Set(["0", "false", "off", "no"]);

export function oauthFromEnv(env: NodeJS.ProcessEnv = process.env): {
  config: OAuthConfig | null;
  note: string | null;
} {
  const flag = envValue(env.BOTNOTE_OAUTH)?.toLowerCase();
  if (flag !== undefined && SWITCHED_OFF.has(flag)) return { config: null, note: null };
  const asked = flag !== undefined && SWITCHED_ON.has(flag);
  if (flag !== undefined && !asked) {
    return { config: null, note: "oauth: off (BOTNOTE_OAUTH is neither 0 nor 1)" };
  }
  // An instance on one machine or a plain-http network is the usual case and
  // gets no line about it. Asked for by name, every obstacle is reported.
  const quietly = { config: null, note: null };
  const off = (why: string) => ({
    config: null,
    note: asked ? `oauth: off (BOTNOTE_OAUTH is set, but ${why})` : `oauth: off (${why})`
  });

  const publicUrl = envValue(env.BOTNOTE_PUBLIC_URL);
  if (!publicUrl) return asked ? off("BOTNOTE_PUBLIC_URL is not set") : quietly;
  let url: URL;
  try {
    url = new URL(publicUrl);
  } catch {
    return asked ? off("BOTNOTE_PUBLIC_URL is not a valid URL") : quietly;
  }
  const onThisMachine = url.protocol === "http:" && isLoopbackHost(url.hostname);
  if (url.protocol !== "https:" && !(asked && onThisMachine)) {
    return asked ? off("BOTNOTE_PUBLIC_URL must be an https URL") : quietly;
  }
  if (url.pathname !== "/" || url.search || url.hash || url.username || url.password) {
    return off("BOTNOTE_PUBLIC_URL must be the root of the site, with no path");
  }
  // A value that is not understood must not leave the daemon making requests
  // its operator may have meant to stop.
  const cimd = envValue(env.BOTNOTE_OAUTH_CIMD)?.toLowerCase();
  const lookUpClients = cimd === undefined || SWITCHED_ON.has(cimd);
  return {
    config: {
      issuer: url.origin,
      resource: `${url.origin}${MCP_PATH}`,
      clientMetadata: lookUpClients ? fetchClientMetadata : null
    },
    note: `oauth: MCP clients can sign in at ${url.origin} once an account exists${
      lookUpClients ? "" : " (client metadata documents are off)"
    }`
  };
}

/** RFC 9728: what protects /mcp. */
export function protectedResourceMetadata(config: OAuthConfig) {
  return {
    resource: config.resource,
    authorization_servers: [config.issuer],
    scopes_supported: [OAUTH_SCOPE],
    bearer_methods_supported: ["header"],
    resource_name: "botnote"
  };
}

/** RFC 8414: where and how to get a token. */
export function authorizationServerMetadata(config: OAuthConfig) {
  return {
    issuer: config.issuer,
    authorization_endpoint: `${config.issuer}${OAUTH_AUTHORIZE_PATH}`,
    token_endpoint: `${config.issuer}${OAUTH_ROUTES.token}`,
    registration_endpoint: `${config.issuer}${OAUTH_ROUTES.register}`,
    revocation_endpoint: `${config.issuer}${OAUTH_ROUTES.revoke}`,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [OAUTH_SCOPE, OFFLINE_ACCESS_SCOPE],
    authorization_response_iss_parameter_supported: true,
    // Announced only when this server will fetch one: a client that reads
    // true skips registration and sends its URL as client_id.
    ...(config.clientMetadata ? { client_id_metadata_document_supported: true } : {})
  };
}

function quoted(value: string): string {
  return `"${value.replace(/[\\"]/g, "\\$&")}"`;
}

/**
 * The WWW-Authenticate value of a 401 from /mcp. It is how a client that has
 * no token, or one that stopped working, learns where to get one (RFC 9728
 * section 5.1). `rejected` says why a token that was presented did not work
 * (RFC 6750 section 3) and is left out when none was.
 */
export function mcpChallenge(config: OAuthConfig, rejected?: string): string {
  const params = [
    ...(rejected ? [`error="invalid_token"`, `error_description=${quoted(rejected)}`] : []),
    `resource_metadata=${quoted(`${config.issuer}${OAUTH_ROUTES.protectedResourceOfMcp}`)}`,
    `scope=${quoted(OAUTH_SCOPE)}`
  ];
  return `Bearer ${params.join(", ")}`;
}

// Registration writes a row for anyone who asks. Everything else here is
// bounded by needing a valid code or token.
const REGISTER_LIMIT = { max: 30, timeWindow: "1 hour" };
const TOKEN_LIMIT = { max: 120, timeWindow: "1 minute" };
const BODY_LIMIT_BYTES = 64 * 1024;

// null is read as absent: some clients serialize every field they know.
const RegistrationBody = z.looseObject({
  redirect_uris: z.array(z.string()).nullish(),
  client_name: z.string().nullish(),
  client_uri: z.string().nullish(),
  grant_types: z.array(z.string()).nullish(),
  response_types: z.array(z.string()).nullish()
});

const GRANT_TYPES = ["authorization_code", "refresh_token"];

function invalidRequest(message: string): OAuthError {
  return new OAuthError("invalid_request", 400, message);
}

/** A form body as an object. A repeated parameter is refused (RFC 6749
 *  section 3.2) rather than resolved by taking one of the values. */
function parseForm(body: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of new URLSearchParams(body)) {
    if (Object.hasOwn(out, name)) throw invalidRequest(`Parameter ${name.slice(0, 40)} is repeated.`);
    out[name] = value;
  }
  return out;
}

/** The parameters of a token or revocation request, from a form or JSON body.
 *  One sent without a value counts as left out (RFC 6749 section 3.2). */
function parameters(body: unknown): Record<string, string | undefined> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw invalidRequest("Send the parameters as application/x-www-form-urlencoded.");
  }
  const out: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(body)) {
    if (typeof value === "string" && value !== "") out[name] = value;
  }
  return out;
}

function required(params: Record<string, string | undefined>, name: string): string {
  const value = params[name];
  if (!value) throw invalidRequest(`${name} is required.`);
  return value;
}

function sendTokens(reply: FastifyReply, issued: IssuedTokens) {
  return reply
    .header("cache-control", "no-store")
    .header("pragma", "no-cache")
    .send({
      access_token: issued.accessToken,
      token_type: "Bearer",
      expires_in: issued.expiresIn,
      refresh_token: issued.refreshToken,
      scope: issued.scope
    });
}

/**
 * The settings in force right now, or null when sign-in is not offered. An
 * instance without accounts has nobody to sign in as, so until the first one
 * exists it answers as if it had no OAuth and a client falls back to an API
 * token.
 */
export function offeredOAuth(ctx: Pick<ServerContext, "accounts" | "oauth">): OAuthConfig | null {
  return ctx.accounts.hasUsers ? ctx.oauth : null;
}

export async function registerOAuthRoutes(
  app: FastifyInstance,
  ctx: Pick<ServerContext, "db" | "auth" | "accounts" | "oauth">
): Promise<void> {
  const settings = (): OAuthConfig => {
    const config = offeredOAuth(ctx);
    if (!config) throw new Error("an OAuth route ran while OAuth is not offered");
    return config;
  };
  const callerGroup = (req: FastifyRequest) => addressGroup(clientIp(req, ctx.auth));

  // A plugin of its own, so that the form parser and the OAuth error format
  // apply to these routes only.
  await app.register(async (oauth) => {
    // Before the body is read and before the per-route limits, so that while
    // OAuth is not offered nothing about a request changes the answer.
    oauth.addHook("onRequest", async (req, reply) => {
      if (!offeredOAuth(ctx)) return reply.code(404).send({ error: "not_found", path: req.url });
    });

    oauth.addContentTypeParser(
      "application/x-www-form-urlencoded",
      { parseAs: "string", bodyLimit: BODY_LIMIT_BYTES },
      (_req, body, done) => {
        try {
          done(null, parseForm(body as string));
        } catch (err) {
          done(err as Error);
        }
      }
    );

    // OAuth clients read `error` and `error_description` (RFC 6749 section
    // 5.2). Anything that is not a request problem goes to the app's handler,
    // called directly: the rate limiter raises a plain object, and rethrowing
    // one from here would send it as a 200 body.
    oauth.setErrorHandler((error, req, reply) => {
      const err = error as Error & { statusCode?: number };
      if (err instanceof OAuthError) {
        return reply
          .code(err.statusCode)
          .header("cache-control", "no-store")
          .send({ error: err.code, error_description: err.message });
      }
      if (typeof err.statusCode === "number" && err.statusCode >= 400 && err.statusCode < 500 && err.statusCode !== 429) {
        return reply
          .code(err.statusCode)
          .send({ error: "invalid_request", error_description: "The request could not be read." });
      }
      return app.errorHandler(error, req, reply);
    });

    oauth.get(OAUTH_ROUTES.protectedResource, async () => protectedResourceMetadata(settings()));
    oauth.get(OAUTH_ROUTES.protectedResourceOfMcp, async () => protectedResourceMetadata(settings()));
    oauth.get(OAUTH_ROUTES.authorizationServer, async () => authorizationServerMetadata(settings()));

    oauth.post(
      OAUTH_ROUTES.register,
      {
        bodyLimit: BODY_LIMIT_BYTES,
        config: { rateLimit: { ...REGISTER_LIMIT, keyGenerator: callerGroup } }
      },
      async (req, reply) => {
        const parsed = RegistrationBody.safeParse(req.body);
        if (!parsed.success) {
          throw new OAuthError(
            "invalid_client_metadata",
            400,
            "The client metadata must be a JSON object, with redirect_uris, grant_types and response_types as arrays of strings."
          );
        }
        const body = parsed.data;
        if (body.grant_types && !body.grant_types.includes("authorization_code")) {
          throw new OAuthError("invalid_client_metadata", 400, "grant_types must include authorization_code.");
        }
        if (body.response_types && !body.response_types.includes("code")) {
          throw new OAuthError("invalid_client_metadata", 400, "response_types must include code.");
        }
        const client = await registerClient(ctx.db, {
          redirectUris: body.redirect_uris ?? [],
          clientName: body.client_name,
          clientUri: body.client_uri,
          requesterIp: callerGroup(req)
        });
        // Every client is public here, whatever it asked for: the answer
        // says so, and the client is expected to follow it (RFC 7591 3.2.1).
        return reply
          .code(201)
          .header("cache-control", "no-store")
          .send({
            client_id: client.clientId,
            client_id_issued_at: Math.floor(client.createdAt.getTime() / 1000),
            client_name: client.clientName,
            redirect_uris: client.redirectUris,
            ...(client.clientUri ? { client_uri: client.clientUri } : {}),
            token_endpoint_auth_method: "none",
            grant_types: GRANT_TYPES,
            response_types: ["code"]
          });
      }
    );

    oauth.post(
      OAUTH_ROUTES.token,
      {
        bodyLimit: BODY_LIMIT_BYTES,
        config: { rateLimit: { ...TOKEN_LIMIT, keyGenerator: callerGroup } }
      },
      async (req, reply) => {
        const config = settings();
        const params = parameters(req.body);
        const grantType = required(params, "grant_type");
        if (grantType === "authorization_code") {
          return sendTokens(
            reply,
            await exchangeAuthorizationCode(ctx.db, config, {
              code: required(params, "code"),
              codeVerifier: required(params, "code_verifier"),
              clientId: required(params, "client_id"),
              redirectUri: params.redirect_uri,
              resource: params.resource
            })
          );
        }
        if (grantType === "refresh_token") {
          return sendTokens(
            reply,
            await refreshTokens(ctx.db, config, {
              refreshToken: required(params, "refresh_token"),
              clientId: required(params, "client_id"),
              resource: params.resource
            })
          );
        }
        throw new OAuthError(
          "unsupported_grant_type",
          400,
          `grant_type must be one of: ${GRANT_TYPES.join(", ")}.`
        );
      }
    );

    oauth.post(
      OAUTH_ROUTES.revoke,
      {
        bodyLimit: BODY_LIMIT_BYTES,
        config: { rateLimit: { ...TOKEN_LIMIT, keyGenerator: callerGroup } }
      },
      async (req, reply) => {
        const params = parameters(req.body);
        await revokeConnectionByToken(ctx.db, {
          token: required(params, "token"),
          clientId: required(params, "client_id")
        });
        // The same answer whether or not the token existed (RFC 7009 2.2).
        return reply.code(200).header("cache-control", "no-store").send({});
      }
    );
  });
}

// ----- consent -----

// The parameters of an authorization request, under the names the client
// used. The page reads them from its own address and sends them back
// unchanged, so nothing about a request is kept between the two calls.
const AuthorizationParams = z.object({
  response_type: z.string().optional(),
  client_id: z.string().optional(),
  redirect_uri: z.string().optional(),
  code_challenge: z.string().optional(),
  code_challenge_method: z.string().optional(),
  scope: z.string().optional(),
  state: z.string().optional(),
  resource: z.string().optional()
});

// Approve also says what the page showed: who the connection would act as,
// and the app's name. See `approve` below.
const ApprovalParams = AuthorizationParams.extend({ account: z.string(), app: z.string() });

const CONSENT_LIMIT = { max: 30, timeWindow: "1 minute" };

/**
 * What the consent page is served by. A person signed in to the web UI sees
 * who is asking and approves or denies; the answer is the address to send
 * the browser to. Only a browser session can answer: never an API token, a
 * trusted connection or another connection.
 */
export async function registerOAuthConsentRoutes(
  app: FastifyInstance,
  ctx: Pick<ServerContext, "db" | "accounts" | "oauth">
): Promise<void> {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  // Before the body is read and checked, so that neither a server that does
  // not offer OAuth nor a caller that may not answer learns anything from
  // how a request is refused.
  const browserSessionOnly = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!offeredOAuth(ctx)) return reply.code(404).send({ error: "not_found", path: req.url });
    if (!req.userId || !req.sessionId) {
      return reply
        .code(403)
        .send({ error: "session_required", message: "Sign in to the web UI to review this connection." });
    }
  };

  /**
   * Runs `answer` for a request that checks out. One that does not is told
   * to the person; when the client and its redirect URI did check out,
   * `redirectTo` is where the client can be told too. The page offers that
   * as a link and does not follow it by itself: anyone can register a client,
   * so a redirect nobody clicked would make this server an open redirector.
   */
  async function reviewed(
    reply: FastifyReply,
    params: z.infer<typeof AuthorizationParams>,
    answer: (config: OAuthConfig, request: AuthorizationRequest) => Promise<unknown>
  ) {
    const config = offeredOAuth(ctx);
    if (!config) throw new Error("a consent route ran while OAuth is not offered");
    reply.header("cache-control", "no-store");
    let request: AuthorizationRequest;
    try {
      request = await validateAuthorizationRequest(ctx.db, config, {
        responseType: params.response_type,
        clientId: params.client_id,
        redirectUri: params.redirect_uri,
        codeChallenge: params.code_challenge,
        codeChallengeMethod: params.code_challenge_method,
        scope: params.scope,
        state: params.state,
        resource: params.resource
      });
    } catch (err) {
      if (!(err instanceof AuthorizationRequestError)) throw err;
      return reply.code(400).send({
        error: err.code,
        message: err.message,
        redirectTo: err.redirectUri
          ? authorizationResponseUrl(
              config,
              err.redirectUri,
              { error: err.code, errorDescription: err.message },
              err.state
            )
          : null
      });
    }
    return answer(config, request);
  }

  typed.get(
    OAUTH_CONSENT_ROUTES.describe,
    {
      onRequest: browserSessionOnly,
      config: { rateLimit: CONSENT_LIMIT },
      schema: {
        tags: ["auth"],
        summary: "Who is asking to connect, for the consent page. Browser session only.",
        querystring: AuthorizationParams
      }
    },
    async (req, reply) =>
      reviewed(reply, req.query, async (_config, request) => {
        const account = await getAccount(req.scope, ctx.db, req.userId!);
        return {
          client: {
            name: request.client.clientName,
            // A registered client names itself and nothing vouches for it.
            // One known by a metadata document was named by whoever controls
            // that address, which is something a person can judge.
            publisher: request.client.source === "cimd" ? new URL(request.client.clientId).host : null
          },
          redirectUri: request.redirectUri,
          scope: request.scope,
          resource: request.resource,
          account: { id: req.userId!, name: account?.name ?? "", email: account?.email ?? "" }
        };
      })
  );

  typed.post(
    OAUTH_CONSENT_ROUTES.approve,
    {
      onRequest: browserSessionOnly,
      config: { rateLimit: CONSENT_LIMIT },
      schema: {
        tags: ["auth"],
        summary: "Approve a connection. Answers where to send the browser. Browser session only.",
        body: ApprovalParams
      }
    },
    async (req, reply) =>
      reviewed(reply, req.body, async (config, request) => {
        // The page said who the connection would act as. Someone else may
        // have signed in to this browser since, in another tab.
        if (req.body.account !== req.userId) {
          return reply.code(409).send({
            error: "account_changed",
            message: "This browser is signed in to a different account than the page showed."
          });
        }
        // A metadata document is read again once its time is up, and its
        // author may have renamed the app between the page and the press.
        if (req.body.app !== request.client.clientName) {
          return reply.code(409).send({
            error: "request_changed",
            message: "The app's description changed after the page showed it."
          });
        }
        const { code } = await issueAuthorizationCode(req.scope, ctx.db, request);
        return { redirectTo: authorizationResponseUrl(config, request.redirectUri, { code }, request.state) };
      })
  );

  typed.post(
    OAUTH_CONSENT_ROUTES.deny,
    {
      onRequest: browserSessionOnly,
      config: { rateLimit: CONSENT_LIMIT },
      schema: {
        tags: ["auth"],
        summary: "Deny a connection. Answers where to send the browser. Browser session only.",
        body: AuthorizationParams
      }
    },
    async (req, reply) =>
      reviewed(reply, req.body, async (config, request) => ({
        redirectTo: authorizationResponseUrl(
          config,
          request.redirectUri,
          { error: "access_denied", errorDescription: "The person did not approve the connection." },
          request.state
        )
      }))
  );
}

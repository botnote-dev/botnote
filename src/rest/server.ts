import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import {
  hasZodFastifySchemaValidationErrors,
  isResponseSerializationError,
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider
} from "fastify-type-provider-zod";
import { corsOrigins, DEFAULT_PORT, envValue } from "../config.js";
import type { Database } from "../db/client.js";
import type { EmbeddingService } from "../service/embedding.js";
import { ownerMember, resolveMember } from "../service/members.js";
import { ACCESS_TOKEN_PREFIX, consumeAccessToken, type OAuthConfig } from "../service/oauth.js";
import { DEFAULT_SCOPE, scopeFor, type Scope } from "../service/scope.js";
import { consumeSession } from "../service/sessions.js";
import { hasUsers } from "../service/users.js";
import { consumeToken } from "../service/tokens.js";
import { VERSION } from "../version.js";
import {
  authConfigFromEnv,
  clientIp,
  describeAuthConfig,
  isTrustedProxy,
  isTrustedWithoutCredential,
  type AuthConfig
} from "./auth.js";
import { serializeError } from "./log.js";
import { isMcpPath, isMcpToolCall, MCP_PATH, registerMcpRoute } from "./mcp.js";
import {
  isOAuthEndpointPath,
  mcpChallenge,
  OAUTH_ROUTES,
  oauthFromEnv,
  offeredOAuth,
  registerOAuthConsentRoutes,
  registerOAuthRoutes
} from "./oauth.js";
import { decodedPath, matchedRoute } from "./route_match.js";
import { registerRoutes } from "./routes.js";
import { publicOrigin, registerSetupRoutes } from "./setup.js";

export interface ServerContext {
  db: Database["db"];
  embedding: EmbeddingService;
  auth: AuthConfig;
  /** Scope for requests that carry no credential (single-workspace mode). */
  defaultScope: Scope;
  /** Whether anyone has an account yet. Loaded at boot and refreshed by the
   *  auth routes; once true, a credential is required and browser sessions
   *  must belong to a user. */
  accounts: { hasUsers: boolean };
  /** Settings for OAuth sign-in of MCP clients, or null when it is not
   *  offered. Even then it only takes effect once accounts exist. */
  oauth: OAuthConfig | null;
}

export interface BuildServerOpts
  extends Omit<ServerContext, "auth" | "defaultScope" | "accounts" | "oauth"> {
  logLevel?: string;
  webDist?: string;
  auth?: AuthConfig;
  /** Default: from the environment (see oauthFromEnv). */
  oauth?: OAuthConfig | null;
  defaultScope?: Scope;
  /** Requests per minute per client address. Tests that make thousands raise it. */
  rateLimitMax?: number;
  /** Serve the OpenAPI document and Swagger UI under /docs. Default: only
   *  when BOTNOTE_ENABLE_SWAGGER is "1" or "true". */
  swagger?: boolean;
}

declare module "fastify" {
  interface FastifyRequest {
    /** Workspace the request is allowed to touch. Set by the auth hook once
     *  the caller is known, never by a route. It is unset on the public
     *  routes, which take the workspace from the server context instead. */
    scope: Scope;
    /** The `tokens` row that authenticated this request, for write
     *  attribution: an API token, or the row of an OAuth connection. null for
     *  session-cookie and trusted-loopback requests. */
    actorTokenId: string | null;
    /** The signed-in person, from a session cookie. null for bearer tokens,
     *  trusted loopback and password-mode sessions. */
    userId: string | null;
    sessionId: string | null;
  }
}

/** What @fastify/static registers for the built web UI. It serves files and
 *  the SPA shell, and hands everything else to the not-found handler. */
const STATIC_ROUTE = "/*";

/**
 * The only routes served without a credential, as "METHOD template" of the
 * matched route. Everything else the router can match is behind the gate, so
 * a route added later is private until it is listed here.
 *
 * The sign-in surface has to be open (gating it would be a chicken-and-egg
 * loop), and so do the two device-authorization calls a CLI makes before it
 * has a token. The user-code routes under /v1/auth/device/ are not listed.
 */
const PUBLIC_ROUTES = new Set([
  "GET /health",
  "GET /setup.md",
  "GET /",
  // @fastify/cors answers real preflights in its own hook. This is its
  // catch-all for the rest, and its handler only ever answers 404.
  "OPTIONS *",
  "GET /v1/auth/status",
  "POST /v1/auth/setup",
  "POST /v1/auth/login",
  "POST /v1/auth/logout",
  "POST /v1/auth/invite/lookup",
  "POST /v1/auth/invite/accept",
  "POST /v1/auth/device",
  "POST /v1/auth/device/token",
  // OAuth for MCP clients: what a client fetches and calls before it has a
  // token. Each answers 404 while OAuth is not offered.
  `GET ${OAUTH_ROUTES.protectedResource}`,
  `GET ${OAUTH_ROUTES.protectedResourceOfMcp}`,
  `GET ${OAUTH_ROUTES.authorizationServer}`,
  `POST ${OAUTH_ROUTES.register}`,
  `POST ${OAUTH_ROUTES.token}`,
  `POST ${OAUTH_ROUTES.revoke}`
]);

function isPublicRoute(method: string, route: string): boolean {
  return PUBLIC_ROUTES.has(`${method === "HEAD" ? "GET" : method} ${route}`);
}

/**
 * Public routes a page on another origin may write to. The cross-site check
 * exists because a browser attaches the session cookie and loopback trust to
 * any request; these routes act on neither, only on the code or token in the
 * request itself, and OAuth clients that run in a browser must reach them.
 * Listing a route here that reads `req.scope`, a cookie or the peer address
 * for trust would undo that check for it.
 */
const CREDENTIAL_FREE_ROUTES = new Set([
  `POST ${OAUTH_ROUTES.register}`,
  `POST ${OAUTH_ROUTES.token}`,
  `POST ${OAUTH_ROUTES.revoke}`
]);

const STATE_CHANGING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function swaggerEnabledFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = envValue(env.BOTNOTE_ENABLE_SWAGGER)?.toLowerCase();
  return flag === "1" || flag === "true";
}

function headerValue(req: FastifyRequest, name: string): string | undefined {
  const raw = req.headers[name];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return value?.trim() || undefined;
}

/**
 * The origin a browser says a request came from, or null when it says
 * nothing: the CLI, curl and every other non-browser client. "null" (a
 * sandboxed or file: page) and an unreadable Referer are returned as "null"
 * so they never match.
 */
function browserSource(req: FastifyRequest): string | null {
  const origin = headerValue(req, "origin");
  if (origin) return origin.toLowerCase();
  const referer = headerValue(req, "referer");
  if (!referer) return null;
  try {
    return new URL(referer).origin.toLowerCase();
  } catch {
    return "null";
  }
}

function withoutDefaultPort(host: string): string {
  return host.replace(/:(80|443)$/, "");
}

/**
 * False for a request a browser sent from some other site. The session
 * cookie and loopback trust are both attached by the browser no matter which
 * page made the call, so a write that relies on either must come from the
 * web UI itself: the host the request was sent to (scheme left out, because
 * a proxy that terminates TLS may not say so), or an origin already allowed
 * to call the API with credentials.
 */
function fromOwnOrigin(req: FastifyRequest, allowedOrigins: Set<string>): boolean {
  const source = browserSource(req);
  if (source === null) return true;
  if (allowedOrigins.has(source)) return true;
  let sourceHost: string;
  try {
    sourceHost = new URL(source).host;
  } catch {
    return false;
  }
  if (!sourceHost) return false;
  const hosts = [req.host, headerValue(req, "host")];
  return hosts.some((h) => h !== undefined && withoutDefaultPort(h.toLowerCase()) === sourceHost);
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function resolveWebDist(explicit?: string): string | null {
  const envPath = process.env.BOTNOTE_WEB_DIST;
  const candidates = [
    explicit,
    envPath,
    path.resolve(__dirname, "../../web/dist"),
    path.resolve(__dirname, "../../../web/dist")
  ].filter(Boolean) as string[];
  for (const c of candidates) {
    if (existsSync(path.join(c, "index.html"))) return c;
  }
  return null;
}

export async function buildServer(opts: BuildServerOpts): Promise<FastifyInstance> {
  const swaggerEnabled = opts.swagger ?? swaggerEnabledFromEnv();
  const auth = opts.auth ?? authConfigFromEnv();
  const defaultScope = opts.defaultScope ?? DEFAULT_SCOPE;
  const accounts = { hasUsers: await hasUsers(opts.db) };
  const oauthEnv = opts.oauth === undefined ? oauthFromEnv() : { config: opts.oauth, note: null };
  const ctx: ServerContext = {
    db: opts.db,
    embedding: opts.embedding,
    auth,
    defaultScope,
    accounts,
    oauth: oauthEnv.config
  };

  const app = Fastify({
    logger: { level: opts.logLevel ?? "info", serializers: { err: (err) => serializeError(err) } },
    // Only peers listed in BOTNOTE_TRUST_PROXY may rewrite req.ip through
    // x-forwarded-for. cf-connecting-ip is handled by clientIp() with the
    // same peer check, because Cloudflare's tunnel connects from loopback and
    // without it the whole internet would share one rate-limit bucket.
    trustProxy: (address: string) => isTrustedProxy(address, auth.trustedProxies)
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  // origin-form only ("/path"). The router would route the absolute form
  // ("http://host/path") by its path, and nothing but a forward proxy is
  // meant to receive it.
  app.addHook("onRequest", async (req, reply) => {
    const target = req.raw.url ?? "";
    if (target.startsWith("/") || (target === "*" && req.method === "OPTIONS")) return;
    return reply.code(400).send({
      error: "bad_request",
      message: "The request target must be a path starting with '/'."
    });
  });

  await app.register(cookie, {
    // No global secret/sign — session cookies carry an opaque random token
    // that maps to a row in `sessions`; tamper-detection isn't useful since
    // we already validate every value against the DB.
    hook: "onRequest"
  });

  const allowedOrigins = corsOrigins();
  const allowedOriginSet = new Set(allowedOrigins.map((o) => o.toLowerCase().replace(/\/+$/, "")));

  const apiCors = {
    origin: allowedOrigins,
    // credentials: true so cookies can be sent across origins (browser will
    // refuse to attach cookies on a fetch to a different origin otherwise).
    credentials: true,
    methods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["content-type", "authorization"],
    maxAge: 86400
  };
  // The OAuth endpoints act on no cookie and no trusted connection, so while
  // OAuth is offered any origin may read them, without credentials. Decided
  // on the path because a preflight matches no route; the path must equal an
  // endpoint exactly, so nothing else gets this.
  const oauthCors = { origin: "*", credentials: false, methods: ["GET", "POST", "OPTIONS"], maxAge: 86400 };
  await app.register(cors, {
    delegator: (req, callback) =>
      callback(
        null,
        offeredOAuth(ctx) && isOAuthEndpointPath(decodedPath(req.url ?? "")) ? oauthCors : apiCors
      )
  });

  await app.register(rateLimit, {
    // 1000 req/min per IP — generous enough that a Claude Code session burst
    // and the Web UI's 30s polling combined don't trip it; tight enough that a
    // leaked token can't quietly exfil thousands of entities per second.
    max: opts.rateLimitMax ?? 1000,
    timeWindow: "1 minute",
    keyGenerator: (req: FastifyRequest) => clientIp(req, auth),
    // /health is a probe; /assets/* are dozens of static files per page load.
    // Counting them would cap real API headroom for no benefit.
    allowList: (req: FastifyRequest) => {
      const route = matchedRoute(req);
      if (route === "/health") return true;
      return route === STATIC_ROUTE && decodedPath(req.url).startsWith("/assets/");
    },
    errorResponseBuilder: (_req, ctx) => ({
      error: "rate_limited",
      message: `Too many requests. Try again in ${Math.ceil(ctx.ttl / 1000)}s.`,
      retryAfter: Math.ceil(ctx.ttl / 1000)
    })
  });

  // Off unless asked for, in every environment: a daemon started with a bare
  // `botnote serve` has no NODE_ENV and must not publish its API description.
  // When on, /docs sits behind the same auth gate as /v1.
  if (swaggerEnabled) {
    await app.register(swagger, {
      openapi: {
        info: {
          title: "botnote",
          version: VERSION,
          description:
            "Open-source task manager for agents — shared tasks, worklogs, memory, and OKRs."
        },
        servers: [
          {
            url: `http://localhost:${envValue(process.env.BOTNOTE_PORT) ?? DEFAULT_PORT}`,
            description: "local"
          }
        ],
        tags: [
          { name: "projects", description: "Project lifecycle." },
          { name: "entities", description: "Tasks and notes." },
          { name: "tasks", description: "Task calendar queries (range + backlog)." },
          { name: "search", description: "Hybrid retrieval." },
          { name: "brief", description: "Opening brief — agent context bundle." },
          { name: "tokens", description: "API token management." },
          { name: "settings", description: "Daemon runtime settings." }
        ]
      },
      transform: jsonSchemaTransform
    });

    await app.register(swaggerUi, {
      routePrefix: "/docs",
      uiConfig: {
        docExpansion: "list",
        deepLinking: false
      }
    });
    app.log.info("swagger UI mounted at /docs (BOTNOTE_ENABLE_SWAGGER)");
  }

  // ----- error handler -----
  // Strip Node stack traces from all responses. Zod validation errors return
  // field-level info but no schema dump; Fastify's own errors get a safe
  // summary.
  app.setErrorHandler((error, req, reply) => {
    const err = error as Error & {
      statusCode?: number;
      code?: string;
      validation?: Array<{ instancePath?: string; schemaPath?: string; message?: string }>;
    };
    if (hasZodFastifySchemaValidationErrors(err)) {
      return reply.code(400).send({
        error: "validation_error",
        message: "Request body or params failed validation.",
        details: err.validation!.map((v) => ({
          path: v.instancePath || v.schemaPath || "",
          message: v.message ?? ""
        }))
      });
    }
    if (isResponseSerializationError(err)) {
      req.log.error({ err }, "response serialization failed");
      return reply.code(500).send({ error: "server_error" });
    }
    // fastify-rate-limit's errorResponseBuilder result lands here without a
    // statusCode prop, so it would otherwise fall through to the 500 bucket
    // and lose the retryAfter signal. Surface it explicitly.
    const errAny = err as Error & { error?: string; retryAfter?: number };
    if (errAny.error === "rate_limited") {
      return reply.code(429).send({
        error: "rate_limited",
        message: err.message,
        retryAfter: errAny.retryAfter
      });
    }
    const sc = err.statusCode;
    if (typeof sc === "number" && sc >= 400 && sc < 500) {
      return reply.code(sc).send({ error: err.code ?? "client_error", message: err.message });
    }
    req.log.error({ err }, "unhandled error");
    return reply.code(500).send({ error: "server_error" });
  });

  // ----- framing -----
  // No page of the web UI may be shown inside another site's page, where a
  // click on Approve (a connection, a device) could be steered by what is
  // drawn around or over it. Every HTML response, not just those pages: the
  // UI is one document that reaches them without loading another.
  app.addHook("onSend", async (_req, reply, payload) => {
    const type = reply.getHeader("content-type");
    if (typeof type === "string" && type.toLowerCase().startsWith("text/html")) {
      reply.header("content-security-policy", "frame-ancestors 'none'");
      reply.header("x-frame-options", "DENY");
    }
    return payload;
  });

  // ----- scope -----
  // Fail closed: a request has no scope until the auth hook below has
  // identified the caller. null (not an object literal) so every request
  // shares one hidden-class shape. A handler that runs without the gate
  // having passed throws on the first req.scope read instead of acting as an
  // unrestricted caller.
  app.decorateRequest("scope", null as unknown as Scope);
  app.decorateRequest("actorTokenId", null);
  app.decorateRequest("userId", null);
  app.decorateRequest("sessionId", null);

  // ----- auth -----
  // Every route the router matched needs a session cookie or bearer token,
  // except the PUBLIC_ROUTES allowlist and a direct loopback connection when
  // BOTNOTE_TRUST_LOCALHOST is on. The decision is made on the matched route
  // template, never on the raw request target (see matchedRoute). Whether a
  // request is "loopback" is decided by the TCP peer address and the Host it
  // asked for, never by forwarded headers: a LAN client hitting a 0.0.0.0
  // bind gets the same gate as the public internet, and forged
  // x-forwarded-for from an untrusted peer changes nothing.
  // IMPORTANT: register at onRequest, not preHandler. fastify-type-provider-zod
  // runs schema validation at preValidation, which is BEFORE preHandler — so
  // a preHandler auth gate lets an unauthenticated POST get a 400 zod error
  // back, leaking the request schema. onRequest fires first; no body has been
  // parsed yet, but headers and cookies are all we need.
  //
  // A presented bearer token is always resolved, even on a trusted loopback
  // connection or when auth is off: that is what attributes the write to a
  // named token ("Claude Code @ MacBook"). Only the 401 depends on auth.required.
  //
  // An API token (bn_) that is not recognised is passed over, and the request
  // is judged by whatever else it carries. An OAuth access token (bno_) is
  // not: see the branch below.
  app.addHook("onRequest", async (req, reply) => {
    const route = matchedRoute(req);
    if (route === null || route === STATIC_ROUTE) {
      // No API handler will run: the answer is a static file, the SPA shell
      // or a 404. A path that reads like the API still goes through the gate,
      // so an anonymous caller hears 401 rather than which routes exist.
      const path = decodedPath(req.url);
      if (!path.startsWith("/v1/") && !isMcpPath(path)) return;
    }

    const crossSiteWrite =
      STATE_CHANGING_METHODS.has(req.method) && !fromOwnOrigin(req, allowedOriginSet);
    const refuseCrossSite = () =>
      reply.code(403).send({
        error: "cross_origin_request",
        message:
          "This request came from a page on another origin. If that page is your botnote web UI, set BOTNOTE_PUBLIC_URL to the address you open it at."
      });

    if (route !== null && isPublicRoute(req.method, route)) {
      if (crossSiteWrite && !CREDENTIAL_FREE_ROUTES.has(`${req.method} ${route}`)) return refuseCrossSite();
      return;
    }

    // An instance starts with its owner. Until that account exists nothing is
    // served, not even to this machine or to a token from before accounts, so
    // everything stored has a person behind it. Asked of the database while
    // the answer is no: another daemon on it may have created the account.
    if (!accounts.hasUsers) accounts.hasUsers = await hasUsers(opts.db);
    if (!accounts.hasUsers) {
      const setupUrl = `${publicOrigin(req) ?? ""}/login`;
      return reply.code(403).send({
        error: "setup_required",
        message: `This botnote instance has no account yet. Open ${setupUrl} in a browser and create the owner account, then try again. Anything already stored here is kept and becomes the owner's.`,
        setupUrl
      });
    }

    // CLI / MCP path: bearer token. A page on another site cannot read one,
    // so the origin check below does not apply to it.
    const authHeader = req.headers.authorization;
    const bearer = authHeader && /^bearer /i.test(authHeader) ? authHeader.slice("Bearer ".length).trim() : null;
    const oauth = offeredOAuth(ctx);

    if (oauth && bearer?.startsWith(ACCESS_TOKEN_PREFIX)) {
      // An OAuth access token is issued for /mcp. It works there and on the
      // REST calls its tools make, nowhere else, so a connection can do what
      // the tools do and no more (it cannot mint itself an API token).
      if (route !== MCP_PATH && !isMcpToolCall()) {
        return reply.code(401).send({
          error: "unauthenticated",
          message:
            "An OAuth access token works on /mcp only. To call the REST API, create an API token in Settings -> API tokens."
        });
      }
      const access = await consumeAccessToken(opts.db, oauth, bearer);
      const member = access?.userId ? await resolveMember(opts.db, access.workspaceId, access.userId) : null;
      if (access && member) {
        req.scope = scopeFor(access.workspaceId, member);
        req.actorTokenId = access.tokenId;
        return;
      }
      // Nothing else the request carries is tried. This 401 is what makes
      // the client refresh; a cookie or a trusted connection answering in
      // the token's place would hide that the connection has ended.
      const why = "The access token has expired or is no longer valid.";
      return reply
        .code(401)
        .header("www-authenticate", mcpChallenge(oauth, why))
        .send({ error: "invalid_token", message: why });
    }

    if (bearer !== null) {
      const tok = await consumeToken(opts.db, bearer);
      // A token acts for its person. One whose person was removed no longer
      // works.
      const member = tok?.userId ? await resolveMember(opts.db, tok.workspaceId, tok.userId) : null;
      if (tok && member) {
        req.scope = scopeFor(tok.workspaceId, member);
        req.actorTokenId = tok.id;
        return;
      }
    }

    // Everything below is authority the browser attaches by itself.
    if (crossSiteWrite) return refuseCrossSite();

    // Browser path: session cookie set by /v1/auth/login. Read before the
    // early returns so a signed-in person is known even on a trusted
    // connection. A session with no user is a leftover from password mode
    // and does not count.
    const cookieToken = req.cookies?.botnote_session;
    if (cookieToken) {
      const session = await consumeSession(opts.db, cookieToken);
      const member = session?.userId
        ? await resolveMember(opts.db, session.workspaceId, session.userId)
        : null;
      if (session && member) {
        req.scope = scopeFor(session.workspaceId, member);
        req.userId = member.userId;
        req.sessionId = session.id;
        return;
      }
    }

    if (isTrustedWithoutCredential(req, auth)) {
      // A direct connection from the daemon's own machine acts as the owner.
      const owner = await ownerMember(opts.db, defaultScope.workspaceId);
      if (owner) {
        req.scope = scopeFor(defaultScope.workspaceId, owner);
        return;
      }
    }

    if (route === MCP_PATH) {
      if (oauth) {
        const rejected = bearer === null ? undefined : "The token is not valid.";
        return reply
          .code(401)
          .header("www-authenticate", mcpChallenge(oauth, rejected))
          .send({
            error: "unauthenticated",
            message:
              "Sign in from your MCP client, or send a botnote API token as 'Authorization: Bearer <token>'. Create one in Settings -> API tokens."
          });
      }
      return reply.code(401).send({
        error: "unauthenticated",
        message:
          "Send a botnote API token as 'Authorization: Bearer <token>'. Create one in Settings -> API tokens."
      });
    }
    return reply.code(401).send({ error: "unauthenticated" });
  });
  app.log.info(describeAuthConfig(auth));
  if (oauthEnv.note) app.log.info(oauthEnv.note);

  registerSetupRoutes(app, { db: opts.db });
  await registerRoutes(app, ctx);
  await registerOAuthRoutes(app, ctx);
  await registerOAuthConsentRoutes(app, ctx);
  registerMcpRoute(app);

  const webDist = resolveWebDist(opts.webDist);
  if (webDist) {
    await app.register(fastifyStatic, {
      root: webDist,
      prefix: "/",
      // wildcard: true lets fastify-static answer for every file under root
      // (notably /assets/<hash>.js / .css). Without it, those paths fall
      // through to the not-found handler and the SPA fallback sends back
      // index.html — the browser then tries to parse HTML as a JS module and
      // the page renders blank.
      wildcard: true,
      decorateReply: true,
      cacheControl: true,
      maxAge: "1d",
      immutable: false
    });

    const indexHtmlPath = path.join(webDist, "index.html");
    // Re-read on each request. The file is ~700 bytes so the cost is trivial,
    // and this guarantees we never serve a stale HTML that points to an old
    // asset hash after `pnpm build` overwrites the bundle — that's how the
    // page goes blank when the daemon outlives the previous build.
    const readIndex = () => readFileSync(indexHtmlPath, "utf8");

    // Explicit `/` route wins over fastify-static's wildcard so the homepage
    // always serves fresh HTML with no-cache, sidestepping the long max-age
    // applied to /assets/*.
    app.get("/", async (_req, reply) => {
      reply.type("text/html; charset=utf-8");
      reply.header("cache-control", "no-cache");
      return readIndex();
    });
    app.setNotFoundHandler(async (req, reply) => {
      const url = decodedPath(req.url);
      if (
        url.startsWith("/v1") ||
        url.startsWith("/docs") ||
        isMcpPath(url) ||
        // MCP clients probe here for OAuth metadata. Answering with the SPA's
        // index.html (200, text/html) makes them fail on a JSON parse instead
        // of concluding there is no OAuth and using the bearer token.
        url.startsWith("/.well-known/") ||
        url === "/health" ||
        url.startsWith("/assets/")
      ) {
        return reply.code(404).send({ error: "not_found", path: req.url });
      }
      // SPA fallback for client-side routes (/today, /p/:key, etc.). Send the
      // file fresh from disk with no-cache so the browser never pins it to
      // an old asset hash after a redeploy.
      reply.type("text/html; charset=utf-8");
      reply.header("cache-control", "no-cache");
      return readIndex();
    });
    app.log.info(`web UI served from ${webDist}`);
  } else {
    app.log.warn("web/dist not found; UI not served (BOTNOTE_WEB_DIST or build required)");
  }

  return app;
}

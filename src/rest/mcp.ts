import { AsyncLocalStorage } from "node:async_hooks";
import type { FastifyInstance, FastifyRequest, LightMyRequestResponse } from "fastify";
import { handleMcpHttpRequest } from "botnote/mcp";

export const MCP_PATH = "/mcp";

// Set while a REST call made by a tool is being dispatched into the app. It
// belongs to the call in progress, not to the request, so nothing a client
// sends can set it.
const toolCall = new AsyncLocalStorage<true>();

/**
 * Whether the request being handled is a REST call a tool made while serving
 * /mcp. It says where the call came from and nothing about who is calling:
 * the caller is still identified by the credential replayed with it.
 */
export function isMcpToolCall(): boolean {
  return toolCall.getStore() === true;
}

/** For a decoded path no route matched. A matched request is recognised by
 *  its route template instead: `matchedRoute(req) === MCP_PATH`. */
export function isMcpPath(path: string): boolean {
  return path === MCP_PATH || path.startsWith(`${MCP_PATH}/`);
}

// What the auth hook reads to decide who is calling. Replayed on every REST
// call a tool makes, together with the caller's TCP peer address, so those
// calls are trusted exactly as much as the /mcp request that caused them.
const IDENTITY_HEADERS = [
  "authorization",
  "cookie",
  "host",
  "x-forwarded-for",
  "cf-connecting-ip"
] as const;

/** Sent by the plugin's MCP config and session hook: the plugin's version. */
export const PLUGIN_VERSION_HEADER = "x-botnote-plugin-version";
// Replayed the same way, so the opening brief a tool fetches can tell the
// agent that the plugin which configured this connection is out of date.
const REPLAYED_HEADERS = [...IDENTITY_HEADERS, PLUGIN_VERSION_HEADER] as const;

/**
 * fetch() that dispatches into this Fastify instance instead of the network.
 * MCP tools stay ordinary REST clients (same routes, validation, auth and
 * attribution as any other caller) without a loopback socket, which the
 * daemon would otherwise mistake for a trusted local client.
 */
function inProcessFetch(app: FastifyInstance, caller: FastifyRequest): typeof fetch {
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key] = value;
    });
    for (const name of REPLAYED_HEADERS) {
      const value = caller.headers[name];
      if (typeof value === "string") headers[name] = value;
      else delete headers[name];
    }
    // Given a callback, inject() dispatches the request before it returns,
    // so inside run(). Without one it only builds the request and dispatches
    // it wherever the result is first awaited, which would be outside.
    const res = await new Promise<LightMyRequestResponse>((resolve, reject) => {
      toolCall.run(true, () => {
        app.inject(
          {
            method: (init?.method ?? "GET") as "GET",
            url: url.pathname + url.search,
            headers,
            payload: typeof init?.body === "string" ? init.body : undefined,
            remoteAddress: caller.socket.remoteAddress
          },
          (err, response) => (response ? resolve(response) : reject(err ?? new Error("inject gave no response")))
        );
      });
    });
    const responseHeaders = new Headers();
    for (const [key, value] of Object.entries(res.headers)) {
      if (value === undefined) continue;
      responseHeaders.set(key, Array.isArray(value) ? value.join(", ") : String(value));
    }
    const bodiless = res.statusCode === 204 || res.statusCode === 304;
    return new Response(bodiless ? null : res.rawPayload, {
      status: res.statusCode,
      statusText: res.statusMessage,
      headers: responseHeaders
    });
  };
}

/** MCP over Streamable HTTP, served by the daemon itself. Auth is the same
 *  onRequest gate as /v1; see buildServer. */
export function registerMcpRoute(app: FastifyInstance): void {
  app.route({
    method: ["GET", "POST", "DELETE"],
    url: MCP_PATH,
    handler: async (req, reply) => {
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (value === undefined) continue;
        headers.set(key, Array.isArray(value) ? value.join(", ") : value);
      }
      const hasBody = req.method === "POST" && req.body !== undefined;
      const request = new Request(`http://botnote.internal${MCP_PATH}`, {
        method: req.method,
        headers,
        body: hasBody ? JSON.stringify(req.body) : undefined
      });
      const { response, close } = await handleMcpHttpRequest(request, hasBody ? req.body : undefined, {
        baseUrl: "http://botnote.internal",
        fetch: inProcessFetch(app, req)
      });
      reply.raw.on("close", () => {
        close().catch((err: unknown) => req.log.warn({ err }, "mcp server close failed"));
      });
      return reply.send(response);
    }
  });
}

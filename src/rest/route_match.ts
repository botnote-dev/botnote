import type { FastifyRequest } from "fastify";

/**
 * The route template the router matched ("/v1/projects/:id"), or null when
 * the request fell through to the not-found handler.
 *
 * Every gate decides on this and never on req.url. The router decodes
 * percent-escapes and drops the authority of an absolute-form target before
 * it matches, so "/%761/projects" and "http://host/v1/projects" both reach
 * the /v1/projects handler while their raw text starts with neither "/v1/".
 */
export function matchedRoute(req: FastifyRequest): string | null {
  if (req.is404) return null;
  return req.routeOptions.url ?? null;
}

/**
 * Path of a request target with the query dropped and percent-escapes
 * decoded. Only for requests no route matched, where there is no template to
 * go by; a target that does not decode is returned as it came.
 */
export function decodedPath(target: string): string {
  const path = target.split(/[?#]/, 1)[0] ?? "";
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

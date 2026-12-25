/**
 * Client ID Metadata Documents: a client names itself by the https URL of a
 * JSON document that describes it
 * (draft-ietf-oauth-client-id-metadata-document). Here is what such a URL
 * must look like and what a fetcher hands back. The fetching itself is done
 * by the transport layer (src/rest/cimd_fetch.ts) and passed in.
 */

const MAX_CLIENT_ID_URL_LENGTH = 2000;
const LONGEST_HOST_SHOWN = 48;

/** Why a document could not be used. `message` is written for the person at
 *  the consent page, and never repeats text taken from the document. */
export class ClientMetadataError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClientMetadataError";
  }
}

/** A document as fetched: parsed, not yet checked against what a client may
 *  ask for. */
export interface FetchedClientMetadata {
  document: Record<string, unknown>;
  /** How long the document may be reused, already within the allowed range. */
  ttlSeconds: number;
}

export type ClientMetadataFetcher = (url: string) => Promise<FetchedClientMetadata>;

/**
 * The URL in the form it must have to name a client, or null. https, a path,
 * no fragment, no credentials and no dot segments, as the draft requires; a
 * query string is allowed but discouraged there.
 */
export function clientIdUrl(clientId: string): URL | null {
  if (clientId.length > MAX_CLIENT_ID_URL_LENGTH || !/^https:\/\//i.test(clientId)) return null;
  if (/[\u0000-\u0020\u007f]/.test(clientId) || clientId.includes("#")) return null;
  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password) return null;
  if (url.pathname === "" || url.pathname === "/") return null;
  // The parser resolves dot segments, so their presence shows as a difference.
  const path = /^https:\/\/[^/?#]*([^?#]*)/i.exec(clientId)?.[1] ?? "";
  if (path !== url.pathname) return null;
  return url;
}

/** Whether a client_id is to be read as the URL of a metadata document. */
export function looksLikeClientIdUrl(clientId: string): boolean {
  return /^https?:\/\//i.test(clientId);
}

/** A host name for a message. Whose it is stands at its end, so a long one
 *  is cut from the front. */
export function hostForDisplay(host: string): string {
  return host.length > LONGEST_HOST_SHOWN ? `…${host.slice(1 - LONGEST_HOST_SHOWN)}` : host;
}

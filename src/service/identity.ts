import { and, eq } from "drizzle-orm";
import type { Database } from "../db/client.js";
import { tokens, type MemberRole, type TokenKind } from "../db/schema.js";
import type { Scope } from "./scope.js";
import { getAccount } from "./users.js";

export interface TokenSummary {
  name: string;
  prefix: string;
  /** 'oauth' for an app the person connected by signing in. */
  kind: TokenKind;
}

/** Who a request acts as: the person from its scope and the API token or
 *  connection that carried it. Either side can be missing. */
export interface CallerIdentity {
  user: { id: string; name: string; role: MemberRole } | null;
  token: TokenSummary | null;
}

async function tokenSummary(
  scope: Scope,
  db: Database["db"],
  tokenId: string | null | undefined
): Promise<TokenSummary | null> {
  if (!tokenId) return null;
  const [row] = await db
    .select({ name: tokens.name, prefix: tokens.prefix, kind: tokens.kind })
    .from(tokens)
    .where(and(eq(tokens.id, tokenId), eq(tokens.workspaceId, scope.workspaceId)))
    .limit(1);
  return row ?? null;
}

/** Null when the request has neither a person nor a token, as on an instance
 *  without accounts reached over a trusted connection. */
export async function callerIdentity(
  scope: Scope,
  db: Database["db"],
  tokenId: string | null | undefined
): Promise<CallerIdentity | null> {
  const [account, token] = await Promise.all([
    scope.userId ? getAccount(scope, db, scope.userId) : null,
    tokenSummary(scope, db, tokenId)
  ]);
  if (!account && !token) return null;
  return {
    user: account ? { id: account.id, name: account.name, role: account.role } : null,
    token
  };
}

export function formatIdentity(identity: CallerIdentity | null): string | null {
  if (!identity) return null;
  const { user, token } = identity;
  const carrier = token?.kind === "oauth" ? "connection" : "token";
  if (user) return `${user.name} (${user.role})${token ? ` · ${carrier}: ${token.name}` : ""}`;
  if (token) return `token: ${token.name} (not linked to a member)`;
  return null;
}

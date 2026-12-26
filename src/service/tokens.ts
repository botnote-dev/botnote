import { createHash, randomBytes } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import type { Database, Executor } from "../db/client.js";
import { tokens, type Token } from "../db/schema.js";
import type { Scope } from "./scope.js";

const TOKEN_PREFIX = "bn_";

function sha256(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

export interface CreatedToken {
  token: Token;
  /** Returned once at creation. Only its hash is stored. */
  plaintext: string;
}

export async function createToken(
  scope: Scope,
  db: Database["db"],
  input: { name: string }
): Promise<CreatedToken> {
  const plaintext = `${TOKEN_PREFIX}${randomBytes(24).toString("hex")}`;
  const tokenHash = sha256(plaintext);
  const prefix = plaintext.slice(0, 11); // bn_ + first 8 hex
  const [row] = await db
    .insert(tokens)
    .values({
      workspaceId: scope.workspaceId,
      name: input.name,
      tokenHash,
      prefix,
      userId: scope.userId ?? null
    })
    .returning();
  if (!row) throw new Error("token insert returned no row");
  labelCache.delete(scope.workspaceId);
  return { token: row, plaintext };
}

// Token id -> name, per workspace. Every entity response resolves its author
// through this map, so it is cached briefly instead of queried per request.
// Writes through createToken/revokeToken invalidate it; a rename path would
// have to do the same.
const LABEL_CACHE_TTL_MS = 30_000;
const labelCache = new Map<string, { at: number; labels: Map<string, string> }>();

export async function tokenLabels(scope: Scope, db: Database["db"]): Promise<Map<string, string>> {
  const cached = labelCache.get(scope.workspaceId);
  if (cached && Date.now() - cached.at < LABEL_CACHE_TTL_MS) return cached.labels;
  const rows = await db
    .select({ id: tokens.id, name: tokens.name })
    .from(tokens)
    .where(eq(tokens.workspaceId, scope.workspaceId));
  const labels = new Map(rows.map((r) => [r.id, r.name]));
  labelCache.set(scope.workspaceId, { at: Date.now(), labels });
  return labels;
}

export function resetTokenLabelCache(): void {
  labelCache.clear();
}

/** Shown where an API token shows the start of its secret. */
export const CONNECTION_TOKEN_PREFIX = "oauth";

/**
 * The row that stands for one OAuth connection. It carries the name shown as
 * the author of what the connection writes and in the token list, and it is
 * what a person revokes. It has no secret, so it can never be presented as a
 * bearer token: the connection's credentials are in oauth_tokens.
 */
export async function createConnectionToken(
  db: Executor,
  input: { workspaceId: string; userId: string; name: string }
): Promise<Token> {
  const [row] = await db
    .insert(tokens)
    .values({
      workspaceId: input.workspaceId,
      name: input.name,
      kind: "oauth",
      tokenHash: null,
      prefix: CONNECTION_TOKEN_PREFIX,
      userId: input.userId
    })
    .returning();
  if (!row) throw new Error("token insert returned no row");
  labelCache.delete(input.workspaceId);
  return row;
}

/** Ends an OAuth connection, whoever asks: the caller has already decided.
 *  Its grant and credentials go with the row. */
export async function deleteConnectionToken(db: Executor, id: string): Promise<boolean> {
  const res = await db
    .delete(tokens)
    .where(and(eq(tokens.id, id), eq(tokens.kind, "oauth")))
    .returning({ workspaceId: tokens.workspaceId });
  for (const row of res) labelCache.delete(row.workspaceId);
  return res.length > 0;
}

/**
 * A person sees their own tokens and nobody else's, whatever their role: an
 * owner who wants a member's tokens gone removes the member. Without accounts
 * every token is the instance's. A token is shown once, when it is made: the
 * `plaintext` column is a leftover that migration 0044 emptied, and nothing
 * reads or writes it.
 */
export async function listTokens(scope: Scope, db: Database["db"]): Promise<Token[]> {
  const inWorkspace = eq(tokens.workspaceId, scope.workspaceId);
  const rows = await db
    .select()
    .from(tokens)
    .where(scope.userId ? and(inWorkspace, eq(tokens.userId, scope.userId)) : inWorkspace)
    .orderBy(desc(tokens.createdAt));
  return rows.map((t) => ({ ...t, plaintext: null }));
}

export async function revokeToken(scope: Scope, db: Database["db"], id: string): Promise<boolean> {
  const res = await db
    .delete(tokens)
    .where(
      and(
        eq(tokens.id, id),
        eq(tokens.workspaceId, scope.workspaceId),
        scope.userId ? eq(tokens.userId, scope.userId) : undefined
      )
    )
    .returning({ id: tokens.id });
  labelCache.delete(scope.workspaceId);
  return res.length > 0;
}

/**
 * Look up a token by its plaintext. Returns null if not found. Bumps
 * last_used_at on success. Unscoped by design: the returned row's workspaceId
 * is what the transport turns into the request Scope.
 */
export async function consumeToken(
  db: Database["db"],
  plaintext: string
): Promise<Token | null> {
  const tokenHash = sha256(plaintext);
  const rows = await db.select().from(tokens).where(eq(tokens.tokenHash, tokenHash)).limit(1);
  const row = rows[0];
  if (!row) return null;
  await db.update(tokens).set({ lastUsedAt: new Date() }).where(eq(tokens.id, row.id));
  return row;
}

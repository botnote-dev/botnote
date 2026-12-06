import { sql } from "drizzle-orm";
import type { Database } from "../db/client.js";
import { entityInScope, type Scope } from "./scope.js";

export interface AgentActivity {
  at: Date;
  /** `token`: an API token was presented. `write`: something was stored with
   *  actorKind agent, the only trace an agent leaves on an instance that
   *  asks for no token. */
  via: "token" | "write";
}

/**
 * The latest sign that an agent reached this instance on the caller's behalf,
 * from what is already stored. With accounts it is the caller's own tokens and
 * writes; without, the whole workspace.
 */
export async function lastAgentActivity(
  scope: Scope,
  db: Database["db"]
): Promise<AgentActivity | null> {
  const owner = scope.userId ? sql`AND user_id = ${scope.userId}::uuid` : sql``;
  const author = scope.userId ? sql`AND author_user_id = ${scope.userId}::uuid` : sql``;
  const [row] = (
    await db.execute<{ token_at: Date | string | null; write_at: Date | string | null }>(sql`
      SELECT
        (SELECT max(last_used_at) FROM tokens
          WHERE workspace_id = ${scope.workspaceId}::uuid ${owner}) AS token_at,
        (SELECT max(created_at) FROM entities
          WHERE ${entityInScope(scope)} AND actor_kind = 'agent' ${author}) AS write_at
    `)
  ).rows;
  const tokenAt = row?.token_at ? new Date(row.token_at) : null;
  const writeAt = row?.write_at ? new Date(row.write_at) : null;
  if (tokenAt && (!writeAt || tokenAt >= writeAt)) return { at: tokenAt, via: "token" };
  return writeAt ? { at: writeAt, via: "write" } : null;
}

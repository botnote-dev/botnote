import { sql, type SQL } from "drizzle-orm";
import type { Database } from "../db/client.js";
import { entityInScope, type Scope } from "./scope.js";
import type { StatsInput } from "./types.js";
import { getWorkspaceSettings } from "./workspace_settings.js";

export interface StatsGroup {
  /** Project key, kind, status, tag or YYYY-MM month; null for "none" (no project, no tag). */
  key: string | null;
  count: number;
  /** Only when grouping by project. */
  projectId?: string | null;
}

export interface Stats {
  /** Entities matching the filters. Grouping by tag counts an entity once per tag, so groups can add up to more. */
  total: number;
  groupBy: StatsInput["groupBy"] | null;
  groups: StatsGroup[];
  /** Number of groups before `limit` cut the list. */
  groupsTotal: number;
}

/**
 * Count entities without fetching them. Filters mean what they mean in
 * `recent`: a projectId narrows to that project, an explicit null to entities
 * outside any project, and leaving it out covers every non-archived project.
 * Trashed rows never count.
 */
export async function stats(scope: Scope, db: Database["db"], input: StatsInput): Promise<Stats> {
  const conds: SQL[] = [entityInScope(scope, sql`e`), sql`e.deleted_at IS NULL`];
  if (input.projectId) conds.push(sql`e.project_id = ${input.projectId}::uuid`);
  else if (input.projectId === null) conds.push(sql`e.project_id IS NULL`);
  else {
    conds.push(sql`(e.project_id IS NULL OR e.project_id IN (
      SELECT id FROM projects
      WHERE status <> 'archived' AND workspace_id = ${scope.workspaceId}::uuid
    ))`);
  }
  if (input.kinds?.length) {
    conds.push(sql`e.kind IN (${sql.join(
      input.kinds.map((k) => sql`${k}`),
      sql`, `
    )})`);
  }
  if (input.tags?.length) {
    conds.push(sql`e.tags @> ARRAY[${sql.join(
      input.tags.map((t) => sql`${t}`),
      sql`, `
    )}]::text[]`);
  }
  if (input.hasParent != null) {
    conds.push(input.hasParent ? sql`e.parent_id IS NOT NULL` : sql`e.parent_id IS NULL`);
  }
  if (input.since) conds.push(sql`e.created_at >= ${input.since.toISOString()}::timestamptz`);
  if (input.until) conds.push(sql`e.created_at < ${input.until.toISOString()}::timestamptz`);
  if (input.status) conds.push(sql`e.status = ${input.status}`);
  const where = sql.join(conds, sql` AND `);

  const [totalRow] = (
    await db.execute<{ n: number }>(sql`SELECT COUNT(*)::int AS n FROM entities e WHERE ${where}`)
  ).rows;
  const total = totalRow?.n ?? 0;
  if (!input.groupBy) return { total, groupBy: null, groups: [], groupsTotal: 0 };

  let from = sql`entities e`;
  let key: SQL;
  let extra = sql``;
  switch (input.groupBy) {
    case "project":
      from = sql`entities e LEFT JOIN projects p ON p.id = e.project_id`;
      key = sql`p.key`;
      extra = sql`, e.project_id::text AS project_id`;
      break;
    case "kind":
      key = sql`e.kind`;
      break;
    case "status":
      key = sql`e.status`;
      break;
    case "tag":
      from = sql`entities e LEFT JOIN LATERAL (SELECT DISTINCT unnest(e.tags) AS tag) t ON TRUE`;
      key = sql`t.tag`;
      break;
    case "month": {
      const { timezone } = await getWorkspaceSettings(scope, db);
      key = sql`to_char(e.created_at AT TIME ZONE ${timezone}, 'YYYY-MM')`;
      break;
    }
  }
  const rows = (
    await db.execute<{ key: string | null; project_id?: string | null; n: number; groups: number }>(sql`
      SELECT ${key} AS key${extra}, COUNT(*)::int AS n, (COUNT(*) OVER ())::int AS groups
      FROM ${from}
      WHERE ${where}
      GROUP BY 1${input.groupBy === "project" ? sql`, e.project_id` : sql``}
      ORDER BY n DESC, key ASC NULLS LAST
      LIMIT ${input.limit}
    `)
  ).rows;
  return {
    total,
    groupBy: input.groupBy,
    groups: rows.map((r) => ({
      key: r.key,
      count: r.n,
      ...(input.groupBy === "project" ? { projectId: r.project_id ?? null } : {})
    })),
    groupsTotal: rows[0]?.groups ?? 0
  };
}

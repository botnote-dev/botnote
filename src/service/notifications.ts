import { and, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import type { Database } from "../db/client.js";
import { notifications, type Notification, type NotificationType } from "../db/schema.js";
import type { Executor } from "./revisions.js";
import { userNames } from "./members.js";
import { entityInScope, type Scope } from "./scope.js";
import { tokenLabels } from "./tokens.js";

const READ_RETENTION_DAYS = 30;
const UNREAD_RETENTION_DAYS = 90;
const EXCERPT_CHARS = 240;
const TASK = sql`ne`;

export interface EmitInput {
  workspaceId: string;
  recipientUserId: string;
  type: NotificationType;
  entityId: string;
  sourceEntityId?: string | null;
  actorUserId?: string | null;
  actorTokenId?: string | null;
  payload?: Record<string, unknown>;
}

/**
 * Record an event for a person. An unread item for the same person, task and
 * type absorbs it: the count goes up and the latest actor and source win.
 * The same source entry is never counted twice, so a replayed write is
 * harmless. Runs on the caller's executor so it shares the transaction of the
 * write that caused it.
 */
export async function emit(db: Executor, input: EmitInput): Promise<void> {
  const payload = JSON.stringify(input.payload ?? {});
  await db.execute(sql`
    INSERT INTO notifications
      (workspace_id, recipient_user_id, type, entity_id, source_entity_id,
       actor_user_id, actor_token_id, payload)
    VALUES (${input.workspaceId}::uuid, ${input.recipientUserId}::uuid, ${input.type},
            ${input.entityId}::uuid, ${input.sourceEntityId ?? null}::uuid,
            ${input.actorUserId ?? null}::uuid, ${input.actorTokenId ?? null}::uuid, ${payload}::jsonb)
    ON CONFLICT (recipient_user_id, entity_id, type) WHERE read_at IS NULL
    DO UPDATE SET
      event_count = notifications.event_count + 1,
      last_event_at = now(),
      source_entity_id = EXCLUDED.source_entity_id,
      actor_user_id = EXCLUDED.actor_user_id,
      actor_token_id = EXCLUDED.actor_token_id,
      payload = notifications.payload || EXCLUDED.payload
        || jsonb_strip_nulls(jsonb_build_object('from', notifications.payload->'from'))
    WHERE notifications.source_entity_id IS DISTINCT FROM EXCLUDED.source_entity_id
       OR EXCLUDED.source_entity_id IS NULL
  `);
  if (input.type === "status_changed") {
    // A status that went away and came back before anyone looked is no news.
    await db.execute(sql`
      DELETE FROM notifications
      WHERE recipient_user_id = ${input.recipientUserId}::uuid
        AND entity_id = ${input.entityId}::uuid
        AND type = 'status_changed'
        AND read_at IS NULL
        AND payload->>'from' = payload->>'to'
    `);
  }
}

/**
 * Ask a person for a decision on a task. A newer question replaces an
 * unanswered one: the earlier text stays in the task's worklog, and the
 * Inbox shows what is being asked now.
 */
export async function requestDecision(
  db: Executor,
  input: Omit<EmitInput, "type" | "sourceEntityId"> & { sourceEntityId: string }
): Promise<void> {
  await db
    .delete(notifications)
    .where(
      and(
        eq(notifications.recipientUserId, input.recipientUserId),
        eq(notifications.entityId, input.entityId),
        eq(notifications.type, "decision_requested"),
        isNull(notifications.readAt)
      )
    );
  await emit(db, { ...input, type: "decision_requested" });
}

/**
 * Close waiting decisions on a task. With `answerId` the entry is the
 * person's answer; without it the question was overtaken (the agent moved
 * on, or the task was closed). `recipientUserId` limits it to one person.
 */
export async function closeDecisions(
  db: Executor,
  entityId: string,
  opts: { recipientUserId?: string; answerId?: string } = {}
): Promise<void> {
  await db
    .update(notifications)
    .set({
      readAt: new Date(),
      ...(opts.answerId
        ? { payload: sql`${notifications.payload} || ${JSON.stringify({ answerId: opts.answerId })}::jsonb` }
        : {})
    })
    .where(
      and(
        eq(notifications.entityId, entityId),
        eq(notifications.type, "decision_requested"),
        isNull(notifications.readAt),
        opts.recipientUserId ? eq(notifications.recipientUserId, opts.recipientUserId) : undefined
      )
    );
}

export interface NotificationItem {
  notification: Notification;
  entity: {
    id: string;
    kind: string;
    title: string | null;
    body: string;
    status: string;
    projectId: string | null;
    projectKey: string | null;
    sequenceId: number | null;
  };
  /** Start of the entry that caused the item, when there is one. */
  excerpt: string | null;
}

export interface ListInput {
  unread?: boolean;
  limit?: number;
  /** Items older than this `lastEventAt`, for the next page. */
  before?: Date | null;
}

type ItemRow = {
  id: string;
  workspace_id: string;
  recipient_user_id: string;
  type: NotificationType;
  entity_id: string;
  source_entity_id: string | null;
  actor_user_id: string | null;
  actor_token_id: string | null;
  payload: Record<string, unknown>;
  event_count: number;
  read_at: Date | null;
  created_at: Date;
  last_event_at: Date;
  e_kind: string;
  e_title: string | null;
  e_body: string;
  e_status: string;
  e_project_id: string | null;
  e_sequence_id: number | null;
  project_key: string | null;
  source_body: string | null;
};

const asDate = (value: Date | string): Date => (value instanceof Date ? value : new Date(value));

/**
 * Only what the person may see right now: their own items, about tasks that
 * are visible to them and not in the trash. The filter runs on every read, so
 * a project that turned private hides its items at once.
 */
function visibleTo(scope: Scope) {
  return sql`n.recipient_user_id = ${scope.userId}::uuid
    AND n.workspace_id = ${scope.workspaceId}::uuid
    AND ne.deleted_at IS NULL
    AND ${entityInScope(scope, TASK)}`;
}

export async function list(scope: Scope, db: Database["db"], input: ListInput = {}): Promise<NotificationItem[]> {
  if (!scope.userId) return [];
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
  const rows = (
    await db.execute<ItemRow>(sql`
      SELECT n.*,
             ne.kind AS e_kind, ne.title AS e_title, ne.body AS e_body, ne.status AS e_status,
             ne.project_id AS e_project_id, ne.sequence_id AS e_sequence_id,
             p.key AS project_key,
             left(regexp_replace(btrim(se.body), '\\s+', ' ', 'g'), ${EXCERPT_CHARS}) AS source_body
      FROM notifications n
      JOIN entities ne ON ne.id = n.entity_id
      LEFT JOIN projects p ON p.id = ne.project_id
      LEFT JOIN entities se ON se.id = n.source_entity_id AND se.deleted_at IS NULL
      WHERE ${visibleTo(scope)}
        ${input.unread ? sql`AND n.read_at IS NULL` : sql``}
        ${input.before ? sql`AND n.last_event_at < ${input.before.toISOString()}::timestamptz` : sql``}
      ORDER BY n.last_event_at DESC, n.id DESC
      LIMIT ${limit}
    `)
  ).rows;
  return rows.map((r) => ({
    notification: {
      id: r.id,
      workspaceId: r.workspace_id,
      recipientUserId: r.recipient_user_id,
      type: r.type,
      entityId: r.entity_id,
      sourceEntityId: r.source_entity_id,
      actorUserId: r.actor_user_id,
      actorTokenId: r.actor_token_id,
      payload: r.payload,
      eventCount: r.event_count,
      readAt: r.read_at ? asDate(r.read_at) : null,
      createdAt: asDate(r.created_at),
      lastEventAt: asDate(r.last_event_at)
    },
    entity: {
      id: r.entity_id,
      kind: r.e_kind,
      title: r.e_title,
      body: r.e_body,
      status: r.e_status,
      projectId: r.e_project_id,
      projectKey: r.project_key,
      sequenceId: r.e_sequence_id
    },
    excerpt: r.source_body
  }));
}

export interface NotificationCount {
  unread: number;
  /** Unread decision requests, a subset of `unread`. */
  decisions: number;
}

export async function count(scope: Scope, db: Database["db"]): Promise<NotificationCount> {
  if (!scope.userId) return { unread: 0, decisions: 0 };
  const [row] = (
    await db.execute<{ unread: string; decisions: string }>(sql`
      SELECT count(*) AS unread,
             count(*) FILTER (WHERE n.type = 'decision_requested') AS decisions
      FROM notifications n
      JOIN entities ne ON ne.id = n.entity_id
      WHERE ${visibleTo(scope)} AND n.read_at IS NULL
    `)
  ).rows;
  return { unread: Number(row?.unread ?? 0), decisions: Number(row?.decisions ?? 0) };
}

export type MarkReadInput = { ids: string[] } | { entityId: string } | { all: true };

/**
 * Mark items read. Naming items marks exactly those. The two sweeping forms
 * leave a waiting decision alone: a question is answered or dismissed on
 * purpose, never as a side effect of clearing the list or opening a task.
 */
export async function markRead(scope: Scope, db: Database["db"], input: MarkReadInput): Promise<number> {
  if (!scope.userId) return 0;
  const mine = and(
    eq(notifications.recipientUserId, scope.userId),
    eq(notifications.workspaceId, scope.workspaceId),
    isNull(notifications.readAt),
    // Same rule as reading: the count returned must not hint at hidden items.
    sql`${notifications.entityId} IN (
      SELECT ne.id FROM entities ne WHERE ne.deleted_at IS NULL AND ${entityInScope(scope, TASK)}
    )`
  );
  const notDecision = sql`${notifications.type} <> 'decision_requested'`;
  let where;
  if ("ids" in input) {
    if (input.ids.length === 0) return 0;
    where = and(mine, inArray(notifications.id, input.ids));
  } else if ("entityId" in input) {
    where = and(mine, eq(notifications.entityId, input.entityId), notDecision);
  } else {
    where = and(mine, notDecision);
  }
  const updated = await db
    .update(notifications)
    .set({ readAt: new Date() })
    .where(where)
    .returning({ id: notifications.id });
  return updated.length;
}

/** Drop items nobody will look at again. Runs in the daemon, not per request. */
export async function pruneExpired(db: Database["db"], now = new Date()): Promise<number> {
  const day = 24 * 60 * 60 * 1000;
  const readCutoff = new Date(now.getTime() - READ_RETENTION_DAYS * day);
  const unreadCutoff = new Date(now.getTime() - UNREAD_RETENTION_DAYS * day);
  const deleted = await db
    .delete(notifications)
    .where(
      sql`(${notifications.readAt} IS NOT NULL AND ${lt(notifications.readAt, readCutoff)})
        OR (${notifications.readAt} IS NULL AND ${lt(notifications.lastEventAt, unreadCutoff)})`
    )
    .returning({ id: notifications.id });
  return deleted.length;
}

export interface NotificationView {
  id: string;
  type: NotificationType;
  read: boolean;
  eventCount: number;
  createdAt: Date;
  lastEventAt: Date;
  payload: Record<string, unknown>;
  /** The worklog entry behind the item, when there is one. */
  sourceId: string | null;
  /** Who caused it. `agent` is true when the write came through an API token. */
  actor: { name: string; agent: boolean; token?: string } | null;
  entity: { id: string; ref: string; title: string | null; status: string; projectId: string | null };
  excerpt: string | null;
}

/** The items as a client shows them: names instead of ids, a printable reference. */
export async function listViews(scope: Scope, db: Database["db"], input: ListInput = {}): Promise<NotificationView[]> {
  const items = await list(scope, db, input);
  if (items.length === 0) return [];
  const names = await userNames(
    db,
    items.map((i) => i.notification.actorUserId).filter((id): id is string => !!id)
  );
  const labels = items.some((i) => i.notification.actorTokenId)
    ? await tokenLabels(scope, db)
    : new Map<string, string>();
  return items.map(({ notification: n, entity, excerpt }) => {
    const name = n.actorUserId ? names.get(n.actorUserId) : undefined;
    const token = n.actorTokenId ? labels.get(n.actorTokenId) : undefined;
    return {
      id: n.id,
      type: n.type,
      read: n.readAt != null,
      eventCount: n.eventCount,
      createdAt: n.createdAt,
      lastEventAt: n.lastEventAt,
      payload: n.payload,
      sourceId: n.sourceEntityId,
      actor: name ? { name, agent: n.actorTokenId != null, ...(token ? { token } : {}) } : null,
      entity: {
        id: entity.id,
        ref:
          entity.projectKey && entity.sequenceId != null
            ? `${entity.projectKey}-${entity.sequenceId}`
            : `${entity.kind}/${entity.id.slice(0, 8)}`,
        title: entity.title,
        status: entity.status,
        projectId: entity.projectId
      },
      excerpt
    };
  });
}

const BRIEF_DECISION_LIMIT = 5;
const BRIEF_DECISION_DAYS = 7;
const BRIEF_EXCERPT_CHARS = 200;

export interface BriefDecision {
  ref: string;
  state: "waiting" | "answered" | "dismissed";
  question: string;
  askedAt: Date;
  answer: string | null;
  answeredBy: string | null;
  answeredAt: Date | null;
}

export interface BriefDecisions {
  items: BriefDecision[];
  /** Workspace brief only: projects holding waiting decisions, by key. */
  waitingElsewhere: Array<{ key: string; count: number }>;
}

/**
 * What an agent's person decided, or still has to, for the brief of one
 * project (or of what sits outside every project). A waiting question stays
 * while its task is open. An answered or dismissed one stays until the
 * person's agent writes on the task again, the task closes, or a week passes:
 * by then the answer has been picked up or no longer matters.
 */
export async function decisionsFor(
  scope: Scope,
  db: Database["db"],
  projectId: string | null
): Promise<BriefDecisions> {
  if (!scope.userId) return { items: [], waitingElsewhere: [] };
  const rows = (
    await db.execute<{
      read_at: Date | string | null;
      project_key: string | null;
      sequence_id: number | null;
      entity_id: string;
      e_kind: string;
      question: string;
      asked_at: Date | string;
      answer: string | null;
      answered_at: Date | string | null;
      answered_by: string | null;
    }>(sql`
      SELECT n.read_at, p.key AS project_key, ne.sequence_id, ne.id AS entity_id, ne.kind AS e_kind,
             left(regexp_replace(btrim(q.body), '\\s+', ' ', 'g'), ${BRIEF_EXCERPT_CHARS}) AS question,
             q.created_at AS asked_at,
             left(regexp_replace(btrim(a.body), '\\s+', ' ', 'g'), ${BRIEF_EXCERPT_CHARS}) AS answer,
             a.created_at AS answered_at,
             a.author_user_id AS answered_by
      FROM notifications n
      JOIN entities ne ON ne.id = n.entity_id
      JOIN entities q ON q.id = n.source_entity_id AND q.deleted_at IS NULL
      LEFT JOIN projects p ON p.id = ne.project_id
      LEFT JOIN entities a ON a.id = (n.payload->>'answerId')::uuid AND a.deleted_at IS NULL
      WHERE ${visibleTo(scope)}
        AND n.type = 'decision_requested'
        AND ne.status IN ('open', 'in_progress')
        AND ${projectId ? sql`ne.project_id = ${projectId}::uuid` : sql`ne.project_id IS NULL`}
        AND (
          n.read_at IS NULL
          OR (
            n.read_at > now() - make_interval(days => ${BRIEF_DECISION_DAYS})
            AND NOT EXISTS (
              SELECT 1 FROM entities w
              WHERE w.parent_id = ne.id AND w.kind = 'worklog' AND w.deleted_at IS NULL
                AND w.author_user_id = n.recipient_user_id
                AND w.actor_token_id IS NOT NULL
                AND w.id <> q.id
                AND w.created_at > q.created_at
            )
          )
        )
      ORDER BY (n.read_at IS NULL) DESC, n.last_event_at DESC
      LIMIT ${BRIEF_DECISION_LIMIT}
    `)
  ).rows;
  const names = await userNames(
    db,
    rows.map((r) => r.answered_by).filter((id): id is string => !!id)
  );
  const items = rows.map((r): BriefDecision => ({
    ref:
      r.project_key && r.sequence_id != null
        ? `${r.project_key}-${r.sequence_id}`
        : `${r.e_kind}/${r.entity_id.slice(0, 8)}`,
    state: r.read_at == null ? "waiting" : r.answer != null ? "answered" : "dismissed",
    question: r.question,
    askedAt: asDate(r.asked_at),
    answer: r.answer,
    answeredBy: r.answered_by ? (names.get(r.answered_by) ?? null) : null,
    answeredAt: r.answered_at ? asDate(r.answered_at) : null
  }));

  let waitingElsewhere: BriefDecisions["waitingElsewhere"] = [];
  if (!projectId) {
    waitingElsewhere = (
      await db.execute<{ key: string; count: string }>(sql`
        SELECT p.key, count(*) AS count
        FROM notifications n
        JOIN entities ne ON ne.id = n.entity_id
        JOIN projects p ON p.id = ne.project_id
        WHERE ${visibleTo(scope)}
          AND n.type = 'decision_requested'
          AND n.read_at IS NULL
          AND ne.status IN ('open', 'in_progress')
        GROUP BY p.key
        ORDER BY count(*) DESC, p.key
      `)
    ).rows.map((r) => ({ key: r.key, count: Number(r.count) }));
  }
  return { items, waitingElsewhere };
}

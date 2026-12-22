import { and, asc, desc, eq, lte, or, sql } from "drizzle-orm";
import type { Database, Executor } from "../db/client.js";
import {
  entities,
  recurrenceExceptions,
  recurrenceRules,
  type Entity,
  type RecurrenceRule
} from "../db/schema.js";
import { allDayDueAtInZone, normalizeDueAt } from "./dates.js";
import { emit as emitNotification } from "./notifications.js";
import {
  assertUsableRRule,
  buildRRule,
  composeRRule,
  RecurrenceRuleError,
  withUntil,
  type BoundedRRule
} from "./rrule_guard.js";
import { entityInScope, type Scope } from "./scope.js";
import type {
  RecurrenceInput,
  SplitRecurrenceInput,
  StopRecurrenceInput,
  UpdateRecurrenceInput
} from "./types.js";
import { getWorkspaceSettings } from "./workspace_settings.js";

// Content fields that can be scoped to "this occurrence only"
type BaselineFields = { title?: string | null; body?: string; tags?: string[]; priority?: string };
export type ContentFieldKey = "title" | "body" | "tags" | "priority";

/**
 * Most occurrences one rule may create in one materializer pass. A rule that
 * owes more (a start date set years back, a daemon that was off for months)
 * gets only its latest ones; the older misses are skipped, not created.
 */
export const MAX_OCCURRENCES_PER_RULE_PER_PASS = 10;
/** Rules a pass looks at per unit of budget, so failing rules cannot crowd out healthy ones. */
const CANDIDATES_PER_BUDGET = 10;

interface RecurrenceMarker {
  ruleId: string;
  seriesId: string;
  role: "occurrence";
  occurrenceAt: string;
  occurrenceIndex: number;
}

interface RecurrenceMetadata {
  recurrence?: Partial<RecurrenceMarker>;
}

export interface RecurrenceDetails {
  rule: RecurrenceRule;
  currentOccurrence: Entity | null;
}

function metadataObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return { ...(value as Record<string, unknown>) };
}

export function recurrenceMarker(e: Entity): Partial<RecurrenceMarker> | null {
  const metadata = metadataObject(e.metadata) as RecurrenceMetadata;
  if (!metadata.recurrence || typeof metadata.recurrence !== "object") return null;
  return metadata.recurrence;
}

function withRecurrenceMetadata(
  e: Entity,
  marker: RecurrenceMarker
): Record<string, unknown> {
  return {
    ...metadataObject(e.metadata),
    recurrence: marker
  };
}

/** The RRULE-shaping subset shared by RecurrenceInput and SplitRecurrenceInput. */
type RRuleFieldsInput = Pick<
  RecurrenceInput,
  "rrule" | "preset" | "interval" | "byWeekday" | "byMonthDay" | "bySetPos" | "byMonth" | "until" | "count"
>;

function buildRRuleFromInput(input: RRuleFieldsInput, dtstart: Date, timezone?: string): string {
  if (input.rrule) return assertUsableRRule(input.rrule, dtstart, timezone);
  if (!input.preset) throw clientError("provide either rrule or preset", 400);
  return assertUsableRRule(composeRRule({ ...input, preset: input.preset }, dtstart), dtstart, timezone);
}

function maxDate(a: Date, b: Date): Date {
  return a.getTime() >= b.getTime() ? a : b;
}

/**
 * Normalize a computed occurrence date for storage.
 * - All-day rules: resolve the calendar day as seen in the rule's timezone,
 *   then snap to noon UTC (so the intended local calendar day is preserved
 *   across all UTC-offset clients).
 * - Timed rules: use normalizeDueAt (exact-midnight-UTC -> noon-UTC heuristic).
 */
export function normalizeOccurrenceDueAt(
  rule: Pick<RecurrenceRule, "allDay" | "timezone">,
  date: Date
): Date {
  if (rule.allDay) {
    return allDayDueAtInZone(date, rule.timezone) ?? normalizeDueAt(date) ?? date;
  }
  return normalizeDueAt(date) ?? date;
}

function countLimit(rule: RecurrenceRule): number | null {
  return buildRRule(rule).count;
}

function computeNextOccurrenceAt(
  rule: RecurrenceRule,
  occurrence: Entity,
  completedAt: Date
): Date | null {
  const count = countLimit(rule);
  if (count != null && rule.generatedCount >= count) return null;

  const anchor = rule.anchor === "completion" ? "completion" : "scheduled";
  const dtstart = anchor === "completion" ? completedAt : rule.dtstart;
  const rrule = buildRRule(rule, dtstart);
  const scheduledBase = occurrence.dueAt ?? rule.dtstart;
  const cursor = anchor === "completion" ? completedAt : maxDate(scheduledBase, completedAt);
  return nextNormalizedAfter(rule, rrule, cursor, scheduledBase);
}

function computeNextScheduledAfter(rule: RecurrenceRule, after: Date): Date | null {
  return nextNormalizedAfter(rule, buildRRule(rule, rule.dtstart), after, after);
}

/**
 * First occurrence after `cursor` whose normalized due date is strictly later
 * than `floor`. All-day normalization snaps to noon UTC, so a raw hit later on
 * the floor's own day (dtstart 13:00Z, due 12:00Z) maps back onto the floor;
 * returning it would re-issue the same occurrence forever.
 */
function nextNormalizedAfter(
  rule: Pick<RecurrenceRule, "allDay" | "timezone">,
  rrule: BoundedRRule,
  cursor: Date,
  floor: Date
): Date | null {
  const raw = rrule.first(
    cursor,
    (occurrence) => normalizeOccurrenceDueAt(rule, occurrence).getTime() > floor.getTime()
  );
  return raw ? normalizeOccurrenceDueAt(rule, raw) : null;
}

/** Internal fetch by id for rows already known to belong to a rule's workspace. */
async function fetchEntity(db: Executor, id: string): Promise<Entity> {
  const rows = await db.select().from(entities).where(eq(entities.id, id)).limit(1);
  const row = rows[0];
  if (!row) throw new Error(`entity ${id} not found`);
  return row;
}

function clientError(message: string, statusCode: number): Error {
  const err = new Error(message) as Error & { statusCode: number };
  err.statusCode = statusCode;
  return err;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Entry-point fetch: the caller's scope decides whether the id is visible at all. */
async function fetchEntityInScope(scope: Scope, db: Database["db"], id: string): Promise<Entity> {
  const row = await findEntityInScope(scope, db, id);
  if (!row) throw clientError(`entity ${id} not found`, 404);
  return row;
}

/** The rule belongs to this workspace and its series task is one the scope may see. */
function ruleVisible(scope: Scope) {
  return and(
    eq(recurrenceRules.workspaceId, scope.workspaceId),
    sql`${recurrenceRules.seriesId} IN (SELECT entities.id FROM entities WHERE ${entityInScope(scope)})`
  )!;
}

function ruleInScope(scope: Scope, ruleId: string) {
  return and(eq(recurrenceRules.id, ruleId), ruleVisible(scope));
}

async function findEntityInScope(scope: Scope, db: Executor, id: string): Promise<Entity | null> {
  const rows = await db
    .select()
    .from(entities)
    .where(and(eq(entities.id, id), entityInScope(scope)))
    .limit(1);
  return rows[0] ?? null;
}

/**
 * The rule a task belongs to, as far as `scope` may see it. The task's
 * `metadata.recurrence.ruleId` is only a pointer: it never widens what the
 * scope can reach, so a marker naming someone else's private rule finds nothing.
 */
export async function findRuleForTask(
  scope: Scope,
  db: Database["db"],
  task: Entity,
  includeDisabled = true
): Promise<RecurrenceRule | null> {
  const marker = recurrenceMarker(task);
  const cond =
    typeof marker?.ruleId === "string" && UUID_RE.test(marker.ruleId)
      ? eq(recurrenceRules.id, marker.ruleId)
      : or(eq(recurrenceRules.currentOccurrenceId, task.id), eq(recurrenceRules.seriesId, task.id))!;
  // A split leaves multiple rules per series (disabled history + one active),
  // so the seriesId/currentOccurrenceId fallback can match more than one. Prefer
  // the active rule, then the most recent. (The marker.ruleId branch is exact.)
  const rows = await db
    .select()
    .from(recurrenceRules)
    .where(and(cond, ruleVisible(scope), includeDisabled ? undefined : eq(recurrenceRules.enabled, true)))
    .orderBy(desc(recurrenceRules.enabled), desc(recurrenceRules.createdAt))
    .limit(1);
  return rows[0] ?? null;
}

export async function getRecurrenceForTask(
  scope: Scope,
  db: Database["db"],
  taskId: string
): Promise<RecurrenceDetails | null> {
  const task = await fetchEntityInScope(scope, db, taskId);
  const rule = await findRuleForTask(scope, db, task);
  if (!rule) return null;
  const currentOccurrence = rule.currentOccurrenceId
    ? await findEntityInScope(scope, db, rule.currentOccurrenceId)
    : null;
  return { rule, currentOccurrence };
}

export async function createRecurrenceRule(
  scope: Scope,
  db: Database["db"],
  taskId: string,
  input: RecurrenceInput
): Promise<RecurrenceRule> {
  const task = await fetchEntityInScope(scope, db, taskId);
  if (task.kind !== "task") throw clientError("recurrence can only be attached to tasks", 400);
  if (task.status === "done" || task.status === "rejected") {
    throw clientError("recurrence cannot be attached to a terminal task", 400);
  }
  // The series needs a first occurrence date: the task's dueAt, or an explicit
  // dtstart which then also becomes the seed task's dueAt.
  const dtstart = input.dtstart ? normalizeDueAt(input.dtstart)! : task.dueAt;
  if (!dtstart) {
    throw clientError(
      "task has no due date: set dueAt on the task or pass dtstart for the first occurrence",
      400
    );
  }

  // Resolve timezone: explicit input wins; otherwise fall back to workspace tz.
  const timezone = input.timezone ?? (await getWorkspaceSettings(scope, db)).timezone;

  const existingRule = await findRuleForTask(scope, db, task);
  // A marker left by an earlier rule names the series only while that task is
  // still there for this scope to see.
  const markerSeriesId = recurrenceMarker(task)?.seriesId;
  const markerSeries =
    !existingRule && typeof markerSeriesId === "string" && UUID_RE.test(markerSeriesId)
      ? await findEntityInScope(scope, db, markerSeriesId)
      : null;
  const seriesId = existingRule?.seriesId ?? markerSeries?.id ?? task.id;
  const rrule = buildRRuleFromInput(input, dtstart, timezone);

  // Build a partial rule shape for normalizeOccurrenceDueAt before the DB row exists.
  const ruleShape = { allDay: input.allDay ?? true, timezone };
  const nextOccurrenceAt = nextNormalizedAfter(
    ruleShape,
    buildRRule({ rrule, dtstart, timezone }),
    dtstart,
    normalizeOccurrenceDueAt(ruleShape, dtstart)
  );

  let rule: RecurrenceRule;
  if (existingRule) {
    const [updated] = await db
      .update(recurrenceRules)
      .set({
        currentOccurrenceId: task.id,
        enabled: true,
        rrule,
        dtstart,
        timezone,
        allDay: input.allDay,
        anchor: input.anchor,
        maxInstancesAhead: 1,
        nextOccurrenceAt,
        endedAt: null
      })
      .where(eq(recurrenceRules.id, existingRule.id))
      .returning();
    if (!updated) throw clientError(`recurrence rule ${existingRule.id} not found`, 404);
    rule = updated;
  } else {
    const [inserted] = await db
      .insert(recurrenceRules)
      .values({
        workspaceId: scope.workspaceId,
        seriesId,
        currentOccurrenceId: task.id,
        enabled: true,
        rrule,
        dtstart,
        timezone,
        allDay: input.allDay,
        anchor: input.anchor,
        maxInstancesAhead: 1,
        generatedCount: 1,
        lastOccurrenceAt: null,
        nextOccurrenceAt,
        endedAt: null
      })
      .returning();
    if (!inserted) throw new Error("recurrence rule insert returned no row");
    rule = inserted;
  }

  await db
    .update(entities)
    .set({
      ...(task.dueAt ? {} : { dueAt: dtstart }),
      metadata: withRecurrenceMetadata(task, {
        ruleId: rule.id,
        seriesId: rule.seriesId,
        role: "occurrence",
        occurrenceAt: (task.dueAt ?? rule.dtstart).toISOString(),
        occurrenceIndex: 1
      })
    })
    .where(eq(entities.id, task.id));

  return rule;
}

export async function updateRecurrenceRule(
  scope: Scope,
  db: Database["db"],
  ruleId: string,
  input: UpdateRecurrenceInput
): Promise<RecurrenceRule> {
  const rows = await db.select().from(recurrenceRules).where(ruleInScope(scope, ruleId)).limit(1);
  const current = rows[0];
  if (!current) throw clientError(`recurrence rule ${ruleId} not found`, 404);
  const currentOccurrence = current.currentOccurrenceId
    ? await findEntityInScope(scope, db, current.currentOccurrenceId)
    : null;
  const dtstart = input.dtstart
    ? normalizeDueAt(input.dtstart)!
    : currentOccurrence?.dueAt ?? current.dtstart;
  const nextRRuleInput: RecurrenceInput = {
    rrule: input.rrule ?? current.rrule,
    preset: input.preset,
    interval: input.interval ?? 1,
    byWeekday: input.byWeekday,
    byMonthDay: input.byMonthDay,
    bySetPos: input.bySetPos,
    byMonth: input.byMonth,
    until: input.until,
    count: input.count,
    dtstart,
    timezone: input.timezone ?? current.timezone,
    allDay: input.allDay ?? current.allDay,
    anchor: input.anchor ?? (current.anchor === "completion" ? "completion" : "scheduled")
  };
  const enabled = input.enabled ?? current.enabled;
  const changesRule = Boolean(input.rrule || input.preset);
  // A rule left running goes through the same gate as a new one, since its
  // start date may have moved. One that stays off may keep text this version
  // no longer accepts.
  const resolvedAllDay = input.allDay ?? current.allDay;
  const resolvedTimezone = input.timezone ?? current.timezone;
  const rrule = changesRule
    ? buildRRuleFromInput(nextRRuleInput, dtstart, resolvedTimezone)
    : enabled
      ? assertUsableRRule(current.rrule, dtstart, resolvedTimezone)
      : current.rrule;
  const ruleShape = { allDay: resolvedAllDay, timezone: resolvedTimezone };
  const nextOccurrenceAt =
    changesRule || enabled
      ? nextNormalizedAfter(
          ruleShape,
          buildRRule({ rrule, dtstart, timezone: resolvedTimezone }),
          dtstart,
          normalizeOccurrenceDueAt(ruleShape, dtstart)
        )
      : null;

  const [updated] = await db
    .update(recurrenceRules)
    .set({
      enabled,
      rrule,
      dtstart,
      timezone: resolvedTimezone,
      allDay: resolvedAllDay,
      anchor: input.anchor ?? current.anchor,
      nextOccurrenceAt,
      endedAt: input.enabled === true ? null : current.endedAt
    })
    .where(eq(recurrenceRules.id, ruleId))
    .returning();
  if (!updated) throw clientError(`recurrence rule ${ruleId} not found`, 404);
  return updated;
}

// ---------------------------------------------------------------------------
// Modified-exception helpers (scope='this' baseline management)
// ---------------------------------------------------------------------------

/**
 * Find the existing 'modified' exception row for a given entity.
 * Keyed by entityId (stable), not occurrenceAt.
 */
async function findModifiedExceptionForEntity(
  db: Executor,
  entityId: string
): Promise<{ id: string; metadata: Record<string, unknown> } | null> {
  const rows = await db
    .select({ id: recurrenceExceptions.id, metadata: recurrenceExceptions.metadata })
    .from(recurrenceExceptions)
    .where(
      and(
        eq(recurrenceExceptions.entityId, entityId),
        eq(recurrenceExceptions.action, "modified")
      )
    )
    .limit(1);
  if (!rows[0]) return null;
  const meta = rows[0].metadata;
  return {
    id: rows[0].id,
    metadata: (meta && typeof meta === "object" && !Array.isArray(meta))
      ? (meta as Record<string, unknown>)
      : {}
  };
}

/**
 * Upsert a 'modified' exception row recording the pre-edit (baseline) values
 * of content fields for this occurrence. Uses earliest-wins merge: only
 * adds a field to baseline if not already present.
 */
export async function upsertModifiedExceptionBaseline(
  db: Database["db"],
  rule: RecurrenceRule,
  occurrence: Entity,
  preEditValues: BaselineFields,
  changedFields: ContentFieldKey[]
): Promise<void> {
  const existing = await findModifiedExceptionForEntity(db, occurrence.id);

  if (existing) {
    const existingMeta = existing.metadata;
    const existingBaseline = (
      existingMeta.baseline && typeof existingMeta.baseline === "object" && !Array.isArray(existingMeta.baseline)
        ? existingMeta.baseline
        : {}
    ) as Record<string, unknown>;
    const existingChangedFields = Array.isArray(existingMeta.changedFields)
      ? (existingMeta.changedFields as string[])
      : [];

    // Merge: only add fields not already in baseline (earliest value wins)
    const mergedBaseline: Record<string, unknown> = { ...existingBaseline };
    const mergedChangedFields = new Set<string>(existingChangedFields);
    for (const field of changedFields) {
      if (!(field in mergedBaseline)) {
        mergedBaseline[field] = (preEditValues as Record<string, unknown>)[field] ?? null;
      }
      mergedChangedFields.add(field);
    }

    await db
      .update(recurrenceExceptions)
      .set({
        metadata: {
          scope: "this",
          baseline: mergedBaseline,
          changedFields: Array.from(mergedChangedFields),
          actorKind: "human"
        }
      })
      .where(eq(recurrenceExceptions.id, existing.id));
  } else {
    const baseline: Record<string, unknown> = {};
    for (const field of changedFields) {
      baseline[field] = (preEditValues as Record<string, unknown>)[field] ?? null;
    }
    await db.insert(recurrenceExceptions).values({
      ruleId: rule.id,
      occurrenceAt: occurrence.dueAt ?? rule.dtstart,
      action: "modified",
      entityId: occurrence.id,
      metadata: {
        scope: "this",
        baseline,
        changedFields,
        actorKind: "human"
      }
    });
  }
}

/**
 * Remove the given fields from an existing 'modified' exception's baseline.
 * If baseline becomes empty after removal, delete the row.
 */
export async function clearModifiedExceptionFields(
  db: Database["db"],
  _rule: RecurrenceRule,
  occurrence: Entity,
  changedFields: ContentFieldKey[]
): Promise<void> {
  const existing = await findModifiedExceptionForEntity(db, occurrence.id);
  if (!existing) return;

  const existingMeta = existing.metadata;
  const existingBaseline = (
    existingMeta.baseline && typeof existingMeta.baseline === "object" && !Array.isArray(existingMeta.baseline)
      ? existingMeta.baseline
      : {}
  ) as Record<string, unknown>;
  const existingChangedFields = Array.isArray(existingMeta.changedFields)
    ? (existingMeta.changedFields as string[])
    : [];

  const newBaseline: Record<string, unknown> = { ...existingBaseline };
  const newChangedFields = existingChangedFields.filter((f) => !changedFields.includes(f as ContentFieldKey));
  for (const field of changedFields) {
    delete newBaseline[field];
  }

  if (Object.keys(newBaseline).length === 0) {
    await db.delete(recurrenceExceptions).where(eq(recurrenceExceptions.id, existing.id));
  } else {
    await db
      .update(recurrenceExceptions)
      .set({
        metadata: {
          ...existingMeta,
          baseline: newBaseline,
          changedFields: newChangedFields
        }
      })
      .where(eq(recurrenceExceptions.id, existing.id));
  }
}

/**
 * Fetch the baseline stored in the 'modified' exception for the given template
 * occurrence. Returns null if no such exception exists.
 */
async function fetchBaselineForTemplate(
  db: Executor,
  _rule: RecurrenceRule,
  template: Entity
): Promise<BaselineFields | null> {
  const existing = await findModifiedExceptionForEntity(db, template.id);
  if (!existing) return null;
  const meta = existing.metadata;
  if (!meta.baseline || typeof meta.baseline !== "object" || Array.isArray(meta.baseline)) {
    return null;
  }
  return meta.baseline as BaselineFields;
}

async function insertNextOccurrence(
  db: Executor,
  rule: RecurrenceRule,
  occurrence: Entity,
  nextDueAt: Date,
  baseline?: BaselineFields
): Promise<Entity> {
  const occurrenceIndex = rule.generatedCount + 1;
  const idempotencyKey = `recurrence:${rule.id}:${nextDueAt.toISOString()}`;
  const metadata = {
    ...metadataObject(occurrence.metadata),
    recurrence: {
      ruleId: rule.id,
      seriesId: rule.seriesId,
      role: "occurrence",
      occurrenceAt: nextDueAt.toISOString(),
      occurrenceIndex
    } satisfies RecurrenceMarker
  };

  const values = {
    workspaceId: rule.workspaceId,
    kind: "task",
    projectId: occurrence.projectId,
    title: baseline && "title" in baseline ? baseline.title : occurrence.title,
    body: baseline && "body" in baseline ? (baseline.body ?? "") : occurrence.body,
    tags: baseline && "tags" in baseline ? (baseline.tags ?? []) : occurrence.tags,
    status: "open",
    parentId: occurrence.parentId,
    actorKind: "system",
    authorUserId: occurrence.authorUserId,
    assigneeUserId: occurrence.assigneeUserId,
    metadata,
    dueAt: nextDueAt,
    priority: (baseline && "priority" in baseline ? baseline.priority : null) ?? occurrence.priority,
    pinned: false,
    completedAt: null,
    idempotencyKey
  };
  const findExisting = async () =>
    (
      await db
        .select()
        .from(entities)
        .where(
          and(eq(entities.idempotencyKey, idempotencyKey), eq(entities.workspaceId, rule.workspaceId))
        )
        .limit(1)
    )[0];
  // The sequence trigger runs before ON CONFLICT drops the row, so every
  // conflicting insert would burn a KEY-SEQ number. Look first.
  const before = await findExisting();
  if (before) return before;
  const inserted = await db
    .insert(entities)
    .values(values)
    .onConflictDoNothing()
    .returning();
  if (inserted[0]) return inserted[0];
  const existing = await findExisting();
  if (!existing) throw new Error("recurrence idempotent insert returned no row");
  return existing;
}

async function advanceRuleFromOccurrence(
  db: Database["db"],
  rule: RecurrenceRule,
  occurrence: Entity,
  completedAt: Date
): Promise<Entity | null> {
  if (!rule.enabled) return null;
  let nextDueAt: Date | null;
  try {
    nextDueAt = computeNextOccurrenceAt(rule, occurrence, completedAt);
  } catch (err) {
    // A stored rule that can no longer be evaluated must not stop its
    // occurrence from being closed: the series ends here instead.
    if (!(err instanceof RecurrenceRuleError)) throw err;
    nextDueAt = null;
  }
  if (!nextDueAt) {
    await db
      .update(recurrenceRules)
      .set({
        enabled: false,
        currentOccurrenceId: null,
        lastOccurrenceAt: occurrence.dueAt ?? rule.dtstart,
        nextOccurrenceAt: null,
        endedAt: completedAt
      })
      .where(eq(recurrenceRules.id, rule.id));
    return null;
  }

  const baseline = await fetchBaselineForTemplate(db, rule, occurrence);
  const next = await insertNextOccurrence(db, rule, occurrence, nextDueAt, baseline ?? undefined);
  await db
    .update(recurrenceRules)
    .set({
      currentOccurrenceId: next.id,
      generatedCount: Math.max(rule.generatedCount + 1, rule.generatedCount),
      lastOccurrenceAt: occurrence.dueAt ?? rule.dtstart,
      nextOccurrenceAt: nextDueAt
    })
    .where(eq(recurrenceRules.id, rule.id));
  return next;
}

export interface MaterializeHooks {
  /** Called for a rule whose pass failed; the sweep carries on with the next rule. */
  onRuleError?: (ruleId: string, err: unknown) => void;
}

/**
 * Create the occurrences every scheduled-anchor rule owes up to `upTo`.
 *
 * Each rule is processed in its own transaction under SELECT ... FOR UPDATE
 * SKIP LOCKED: a concurrent pass (another daemon instance, or the startup
 * pass overlapping the interval timer) skips rules already being advanced
 * instead of waiting and then re-generating the same occurrences with a
 * double-bumped generated_count.
 *
 * One rule never takes more than MAX_OCCURRENCES_PER_RULE_PER_PASS of the
 * budget, and a rule that throws is reported and passed over, so neither a
 * far-backdated series nor a broken one keeps the others from materializing.
 */
export async function materializeScheduledRecurrences(
  db: Database["db"],
  upTo: Date,
  limit = 100,
  hooks: MaterializeHooks = {}
): Promise<Entity[]> {
  const due = () =>
    and(
      eq(recurrenceRules.enabled, true),
      eq(recurrenceRules.anchor, "scheduled"),
      lte(recurrenceRules.nextOccurrenceAt, upTo)
    );
  const candidates = await db
    .select({ id: recurrenceRules.id })
    .from(recurrenceRules)
    .where(due())
    .orderBy(asc(recurrenceRules.nextOccurrenceAt))
    .limit(limit * CANDIDATES_PER_BUDGET);

  const created: Entity[] = [];
  for (const { id } of candidates) {
    if (created.length >= limit) break;
    const budget = Math.min(limit - created.length, MAX_OCCURRENCES_PER_RULE_PER_PASS);
    try {
      const batch = await db.transaction(async (tx) => {
        const [rule] = await tx
          .select()
          .from(recurrenceRules)
          .where(and(eq(recurrenceRules.id, id), due()))
          .limit(1)
          .for("update", { skipLocked: true });
        if (!rule) return [];
        return materializeRule(tx, rule, upTo, budget);
      });
      created.push(...batch);
    } catch (err) {
      hooks.onRuleError?.(id, err);
      // An unusable RRULE fails the same way on every pass: end the series
      // rather than let it sit at the head of the queue forever.
      if (err instanceof RecurrenceRuleError) await endUnusableRule(db, id, hooks);
    }
  }

  return created;
}

async function endUnusableRule(db: Database["db"], ruleId: string, hooks: MaterializeHooks): Promise<void> {
  try {
    await db
      .update(recurrenceRules)
      .set({ enabled: false, nextOccurrenceAt: null, endedAt: new Date() })
      .where(eq(recurrenceRules.id, ruleId));
  } catch (err) {
    hooks.onRuleError?.(ruleId, err);
  }
}

/**
 * The normalized due dates a rule owes from its nextOccurrenceAt through
 * `upTo`, oldest first, following the same chain the materializer walks one
 * occurrence at a time.
 */
function owedDueDates(rule: RecurrenceRule, upTo: Date): Date[] {
  if (!rule.nextOccurrenceAt) return [];
  let last = normalizeOccurrenceDueAt(rule, rule.nextOccurrenceAt);
  if (last.getTime() > upTo.getTime()) return [];
  const owed = [last];
  buildRRule(rule).scan(last, false, (occurrence) => {
    const due = normalizeOccurrenceDueAt(rule, occurrence);
    if (due.getTime() <= last.getTime()) return true;
    if (due.getTime() > upTo.getTime()) return false;
    owed.push(due);
    last = due;
    return true;
  });
  return owed;
}

async function materializeRule(
  db: Executor,
  originalRule: RecurrenceRule,
  upTo: Date,
  limit: number
): Promise<Entity[]> {
  const created: Entity[] = [];
  let rule = originalRule;
  let template = await fetchEntity(db, rule.currentOccurrenceId ?? rule.seriesId).catch(() =>
    fetchEntity(db, rule.seriesId)
  );

  // Fast-forward a rule that owes more than one pass may create: keep its
  // latest occurrences and count the older misses as generated, so COUNT and
  // occurrenceIndex stay in step with the rule's own expansion.
  const count = countLimit(rule);
  const owed = owedDueDates(rule, upTo);
  const allowed = count == null ? owed.length : Math.min(owed.length, Math.max(0, count - rule.generatedCount));
  const skipped = allowed - MAX_OCCURRENCES_PER_RULE_PER_PASS;
  if (skipped > 0) {
    const [advanced] = await db
      .update(recurrenceRules)
      .set({ generatedCount: rule.generatedCount + skipped, nextOccurrenceAt: owed[skipped] })
      .where(eq(recurrenceRules.id, rule.id))
      .returning();
    if (!advanced) return created;
    rule = advanced;
  }

  while (
    rule.enabled &&
    rule.nextOccurrenceAt &&
    rule.nextOccurrenceAt.getTime() <= upTo.getTime() &&
    created.length < limit
  ) {
    if (count != null && rule.generatedCount >= count) {
      await db
        .update(recurrenceRules)
        .set({ nextOccurrenceAt: null })
        .where(eq(recurrenceRules.id, rule.id));
      break;
    }

    const nextDueAt = normalizeOccurrenceDueAt(rule, rule.nextOccurrenceAt!);
    const baseline = await fetchBaselineForTemplate(db, rule, template);
    const next = await insertNextOccurrence(db, rule, template, nextDueAt, baseline ?? undefined);
    created.push(next);

    const generatedCount = rule.generatedCount + 1;
    const following =
      count != null && generatedCount >= count ? null : computeNextScheduledAfter(rule, nextDueAt);
    const [updated] = await db
      .update(recurrenceRules)
      .set({
        currentOccurrenceId: next.id,
        generatedCount,
        lastOccurrenceAt: template.dueAt ?? rule.dtstart,
        nextOccurrenceAt: following
      })
      .where(eq(recurrenceRules.id, rule.id))
      .returning();
    if (!updated) break;
    rule = updated;
    template = next;
  }

  return created;
}

export async function advanceRecurrenceOnCompletion(
  scope: Scope,
  db: Database["db"],
  occurrence: Entity,
  completedAt = occurrence.completedAt ?? new Date()
): Promise<Entity | null> {
  if (occurrence.kind !== "task") return null;
  const rule = await findRuleForTask(scope, db, occurrence, false);
  if (!rule) return null;
  if (rule.currentOccurrenceId && rule.currentOccurrenceId !== occurrence.id) return null;
  return advanceRuleFromOccurrence(db, rule, occurrence, completedAt);
}

export async function skipOccurrence(
  scope: Scope,
  db: Database["db"],
  taskId: string,
  input: { reason?: string; actorKind?: string } = {}
): Promise<{ skipped: Entity; next: Entity | null; rule: RecurrenceRule }> {
  const task = await fetchEntityInScope(scope, db, taskId);
  if (task.kind !== "task") throw clientError("only tasks can be skipped", 400);
  if (task.status === "done" || task.status === "rejected") {
    throw clientError("this occurrence is already closed", 409);
  }
  const own = await findRuleForTask(scope, db, task);
  // Changing the schedule of a scheduled series freezes its rule and leaves
  // the live occurrence on it; the rule that replaced it carries the series on.
  const rule = own?.enabled
    ? own
    : own &&
      (
        await db
          .select()
          .from(recurrenceRules)
          .where(
            and(
              eq(recurrenceRules.seriesId, own.seriesId),
              eq(recurrenceRules.enabled, true),
              eq(recurrenceRules.currentOccurrenceId, task.id)
            )
          )
          .limit(1)
      )[0];
  if (!own || !rule) throw clientError("task is not an occurrence of an active recurrence", 409);
  if (rule.currentOccurrenceId && rule.currentOccurrenceId !== task.id) {
    throw clientError("only the current recurring occurrence can be skipped", 409);
  }

  await db.insert(recurrenceExceptions).values({
    ruleId: own.id,
    occurrenceAt: task.dueAt ?? rule.dtstart,
    action: "skipped",
    entityId: task.id,
    metadata: { reason: input.reason ?? null, actorKind: input.actorKind ?? "human" }
  });

  const [skipped] = await db
    .update(entities)
    .set({
      status: "rejected",
      updatedAt: new Date(),
      metadata: {
        ...metadataObject(task.metadata),
        recurrence: recurrenceMarker(task),
        skippedAt: new Date().toISOString(),
        skipReason: input.reason ?? null
      }
    })
    .where(eq(entities.id, task.id))
    .returning();
  if (!skipped) throw new Error(`entity ${task.id} not found`);

  // Skipping closes the occurrence, which its assignee should hear about when
  // someone else did it.
  if (scope.userId && task.assigneeUserId && task.assigneeUserId !== scope.userId) {
    await emitNotification(db, {
      workspaceId: scope.workspaceId,
      recipientUserId: task.assigneeUserId,
      type: "status_changed",
      entityId: task.id,
      actorUserId: scope.userId,
      payload: { from: task.status, to: "rejected" }
    });
  }

  // A replaced rule has no next occurrence of its own: the daemon creates the
  // new schedule's first one when it comes due.
  const next = own.enabled ? await advanceRuleFromOccurrence(db, own, skipped, new Date()) : null;
  return { skipped, next, rule };
}

export async function stopRecurrence(
  scope: Scope,
  db: Database["db"],
  ruleId: string,
  _input: StopRecurrenceInput = {}
): Promise<RecurrenceRule> {
  const [updated] = await db
    .update(recurrenceRules)
    .set({
      enabled: false,
      nextOccurrenceAt: null,
      endedAt: new Date()
    })
    .where(ruleInScope(scope, ruleId))
    .returning();
  if (!updated) throw clientError(`recurrence rule ${ruleId} not found`, 404);
  return updated;
}

/**
 * Fork a recurrence series at its current occurrence: freeze the old rule and
 * apply a new cadence going forward, keeping the same series so the UI still
 * shows one continuous timeline (history + future).
 *
 * Mechanics:
 *  - The old rule is bounded with UNTIL at the fork point and disabled. It stays
 *    as frozen history (its already-materialized occurrences are untouched).
 *  - A new enabled rule is created sharing the SAME series_id (UI continuity)
 *    with the new RRULE. The live occurrence is kept as its template/display
 *    source.
 *  - The new rule has a distinct id, so its occurrences live in a disjoint
 *    idempotency-key space (`recurrence:<ruleId>:<dueAt>`): no duplicate or
 *    orphan occurrence can appear at the fork even if a date coincides.
 *  - Scheduled forks let the materializer grow the new rule from the first
 *    occurrence after the fork; the live occurrence stays on the old rule as the
 *    tail of history. Completion forks re-home the live occurrence onto the new
 *    rule so completing it advances the new cadence.
 *
 * The whole operation runs in one transaction: the old rule is disabled before
 * the new one is inserted, so the partial-unique "one enabled rule per series"
 * index holds at every step.
 */
export async function splitRecurrence(
  scope: Scope,
  db: Database["db"],
  ruleId: string,
  input: SplitRecurrenceInput
): Promise<RecurrenceRule> {
  return db.transaction(async (tx) => {
    const ruleRows = await tx
      .select()
      .from(recurrenceRules)
      .where(ruleInScope(scope, ruleId))
      .limit(1);
    const oldRule = ruleRows[0];
    if (!oldRule) throw clientError(`recurrence rule ${ruleId} not found`, 404);
    if (!oldRule.enabled) throw clientError("only an active recurrence can be split", 409);
    if (!oldRule.currentOccurrenceId) {
      throw clientError("recurrence has no current occurrence to fork from", 409);
    }

    const occRows = await tx
      .select()
      .from(entities)
      .where(eq(entities.id, oldRule.currentOccurrenceId))
      .limit(1);
    const current = occRows[0];
    if (!current) throw clientError("recurrence has no current occurrence to fork from", 409);

    const forkAfter = current.dueAt ?? oldRule.dtstart;
    const allDay = input.allDay ?? oldRule.allDay;
    const timezone = input.timezone ?? oldRule.timezone;
    const anchor: "scheduled" | "completion" =
      input.anchor ?? (oldRule.anchor === "completion" ? "completion" : "scheduled");
    const ruleShape = { allDay, timezone };

    // The forward cadence.
    const newRrule = buildRRuleFromInput(input, forkAfter, timezone);

    // Resolve the new rule's anchoring before mutating anything, so a bounded
    // new rule with no occurrences after the fork fails cleanly (no half-split).
    let dtstart: Date;
    let nextOccurrenceAt: Date | null;
    let generatedCount: number;
    if (anchor === "completion") {
      // Completion series advance on completion, not on a schedule; the re-homed
      // live occurrence (below) carries the chain.
      dtstart = forkAfter;
      nextOccurrenceAt = null;
      generatedCount = oldRule.generatedCount;
    } else {
      const firstNext = nextNormalizedAfter(
        ruleShape,
        buildRRule({ rrule: newRrule, dtstart: forkAfter, timezone }),
        forkAfter,
        normalizeOccurrenceDueAt(ruleShape, forkAfter)
      );
      if (!firstNext) {
        throw clientError("new recurrence has no occurrences after the fork point", 400);
      }
      dtstart = firstNext;
      nextOccurrenceAt = dtstart;
      // The new rule has generated nothing yet — the scheduler materializes its
      // first occurrence (index 1) at dtstart. Starting at 0 keeps COUNT on the
      // new rule consistent with rrule expansion. UI continuity comes from the
      // shared series_id, not from this counter.
      generatedCount = 0;
    }

    // 1) Freeze the old rule. Must run before the insert so the partial-unique
    //    (one enabled rule per series) index is satisfied at every step.
    await tx
      .update(recurrenceRules)
      .set({
        enabled: false,
        rrule: withUntil(oldRule.rrule, oldRule.dtstart, forkAfter),
        currentOccurrenceId: anchor === "completion" ? null : oldRule.currentOccurrenceId,
        lastOccurrenceAt: current.dueAt ?? oldRule.dtstart,
        nextOccurrenceAt: null,
        endedAt: new Date()
      })
      .where(eq(recurrenceRules.id, oldRule.id));

    // 2) Insert the new enabled rule, same series_id.
    const [created] = await tx
      .insert(recurrenceRules)
      .values({
        workspaceId: oldRule.workspaceId,
        seriesId: oldRule.seriesId,
        currentOccurrenceId: current.id,
        enabled: true,
        rrule: newRrule,
        dtstart,
        timezone,
        allDay,
        anchor,
        maxInstancesAhead: 1,
        generatedCount,
        lastOccurrenceAt: anchor === "completion" ? oldRule.lastOccurrenceAt : null,
        nextOccurrenceAt,
        endedAt: null
      })
      .returning();
    if (!created) throw new Error("recurrence rule insert returned no row");

    // 3) Completion fork: re-home the live occurrence onto the new rule so its
    //    completion advances the new cadence (findRuleForTask routes by the
    //    marker's ruleId). Scheduled forks leave it on the old rule as history.
    if (anchor === "completion") {
      const marker = recurrenceMarker(current);
      await tx
        .update(entities)
        .set({
          metadata: withRecurrenceMetadata(current, {
            ruleId: created.id,
            seriesId: created.seriesId,
            role: "occurrence",
            occurrenceAt: marker?.occurrenceAt ?? (current.dueAt ?? created.dtstart).toISOString(),
            occurrenceIndex: marker?.occurrenceIndex ?? created.generatedCount
          })
        })
        .where(eq(entities.id, current.id));
    }

    return created;
  });
}

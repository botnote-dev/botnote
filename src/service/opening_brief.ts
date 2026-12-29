import { and, asc, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { Database } from "../db/client.js";
import { entities, type Entity, type Project } from "../db/schema.js";
import { blockersFor, type Blocker } from "./blockers.js";
import { briefOkr, type BriefOkr } from "./okr.js";
import { callerIdentity, formatIdentity, type CallerIdentity } from "./identity.js";
import { dayIn, dueDay } from "./dates.js";
import { getProject, listProjects } from "./projects.js";
import { entityInScope, type Scope } from "./scope.js";
import { readSessionSnapshot } from "./session_snapshot.js";
import { tokenLabels } from "./tokens.js";
import { userNames } from "./members.js";
import { decisionsFor, type BriefDecisions } from "./notifications.js";
import {
  contentLanguageRule,
  DEFAULT_WORKSPACE_TIMEZONE,
  getWorkspaceSettings
} from "./workspace_settings.js";
import type { OpeningBriefInput } from "./types.js";

export interface ProjectSummary {
  key: string;
  name: string;
  description: string;
  /** Everyone's unfinished tasks. */
  openTasks: number;
  /** Those assigned to the caller. Absent on an instance without accounts. */
  myOpenTasks?: number;
}

/** Unfinished tasks in the brief's scope by whose they are, seen from the caller. */
export interface AssigneeCounts {
  mine: number;
  unassigned: number;
  others: number;
}

export interface OpeningBrief {
  project: Project | null;
  /** The projects this session can see, on the workspace brief only: an agent
   *  that starts there has to find the project its work belongs to. */
  projects: ProjectSummary[];
  pinnedNotes: Entity[];
  openTasks: Entity[];
  /** How many tasks `openTasks` was cut from. Larger than its length when the
   *  project has more unfinished tasks than a brief lists. */
  openTaskTotal: number;
  /** Tasks nobody has started that are due today or earlier, by the workspace's
   *  calendar. Queried apart from `openTasks`, whose cut puts started work first
   *  and could otherwise drop them. */
  dueTasks: Entity[];
  /** How many tasks `dueTasks` was cut from. */
  dueTaskTotal: number;
  /** `openTasks` leaves out what is assigned to other people; this says how
   *  much that is. Null on an instance without accounts. */
  assigneeCounts: AssigneeCounts | null;
  /** User id -> name, for the assignees of the listed and recent tasks. */
  assigneeNames: Record<string, string>;
  /** Latest worklog entry per listed task that has one, so a resuming session
   *  sees where the previous one stopped, also on a task put back to open. */
  latestWorklog: Entity[];
  /** Open task id → unfinished tasks that `blocks` it. Absent when unblocked. */
  blockedBy: Record<string, Blocker[]>;
  recent: Entity[];
  /** Quarter objectives and current KRs (project brief) or the tier list and
   *  this week's Top 5 (workspace brief). Null when no OKR is recorded. */
  okr: BriefOkr | null;
  /** Worklog entry id -> who wrote it: the person's name, or the token's name
   *  on an instance without accounts. Absent when neither is known. */
  actorLabels: Record<string, string>;
  generatedAt: Date;
  timezone: string;
  /** Language code agents write content in, or null when the instance has none. */
  contentLanguage: string | null;
  /** Who the session acts as. Null when the request has no person and no token. */
  identity: CallerIdentity | null;
  /** Questions the caller's agents asked their person, and the answers. */
  decisions?: BriefDecisions;
}

function formatSnapshot(snap: NonNullable<ReturnType<typeof readSessionSnapshot>>): string {
  const when = snap.at.slice(0, 16).replace("T", " ");
  const summary = snap.summary.trim().replace(/\s+/g, " ");
  let line = `session activity after the last log, ${when} (${snap.client}, auto-captured)`;
  if (summary) line += `: ${summary.length > 300 ? `${summary.slice(0, 300)}…` : summary}`;
  const filesLine = snap.changedFiles
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => /\b(changed|untracked)\b/.test(l))
    .join("; ");
  if (filesLine) line += ` [${filesLine}]`;
  return line;
}

async function projectSummaries(scope: Scope, db: Database["db"]): Promise<ProjectSummary[]> {
  const visible = await listProjects(scope, db);
  if (visible.length === 0) return [];
  const counts = await db
    .select({
      projectId: entities.projectId,
      n: sql<number>`count(*)::int`,
      mine: scope.userId
        ? sql<number>`count(*) FILTER (WHERE ${entities.assigneeUserId} = ${scope.userId}::uuid)::int`
        : sql<number>`0`
    })
    .from(entities)
    .where(
      and(
        entityInScope(scope),
        eq(entities.kind, "task"),
        inArray(entities.status, ["open", "in_progress"]),
        inArray(
          entities.projectId,
          visible.map((p) => p.id)
        ),
        isNull(entities.deletedAt)
      )
    )
    .groupBy(entities.projectId);
  const open = new Map(counts.map((c) => [c.projectId, c]));
  return visible.map((p) => ({
    key: p.key,
    name: p.name,
    description: p.description,
    openTasks: open.get(p.id)?.n ?? 0,
    ...(scope.userId ? { myOpenTasks: open.get(p.id)?.mine ?? 0 } : {})
  }));
}

export async function openingBrief(
  scope: Scope,
  db: Database["db"],
  input: OpeningBriefInput,
  caller: { tokenId?: string | null } = {}
): Promise<OpeningBrief> {
  const project = input.projectId ? await getProject(scope, db, input.projectId) : null;

  const inWorkspace = entityInScope(scope);
  const projectFilter = and(
    inWorkspace,
    input.projectId ? eq(entities.projectId, input.projectId) : isNull(entities.projectId)
  )!;

  const everyonesUnfinished = and(
    projectFilter,
    eq(entities.kind, "task"),
    inArray(entities.status, ["open", "in_progress"]),
    isNull(entities.deletedAt)
  );
  const unfinishedTasks = and(
    everyonesUnfinished,
    // In a shared project a session opens with its own person's work,
    // plus what nobody has taken yet.
    scope.userId
      ? or(eq(entities.assigneeUserId, scope.userId), isNull(entities.assigneeUserId))
      : undefined
  );

  const settings = await getWorkspaceSettings(scope, db).catch(() => ({
    timezone: DEFAULT_WORKSPACE_TIMEZONE,
    contentLanguage: null
  }));
  const generatedAt = new Date();
  // The same rule as dueDay: noon UTC is a date without a time.
  const dueByToday = and(
    unfinishedTasks,
    eq(entities.status, "open"),
    sql`CASE WHEN (${entities.dueAt} AT TIME ZONE 'UTC')::time = '12:00'
      THEN (${entities.dueAt} AT TIME ZONE 'UTC')::date
      ELSE (${entities.dueAt} AT TIME ZONE ${settings.timezone})::date
    END <= ${dayIn(generatedAt, settings.timezone)}::date`
  );
  const byUrgency = [
    asc(entities.dueAt),
    sql`CASE ${entities.priority} WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 WHEN 'low' THEN 3 ELSE 4 END`,
    desc(entities.createdAt)
  ];

  const [pinnedNotes, openTasks, dueTasks, dueCount, assigneeRows, recentRows] = await Promise.all([
    db
      .select()
      .from(entities)
      .where(and(projectFilter, eq(entities.pinned, true), isNull(entities.deletedAt)))
      .orderBy(desc(entities.updatedAt))
      .limit(20),
    db
      .select()
      .from(entities)
      .where(unfinishedTasks)
      // in_progress first (that's what a resuming session needs), then by
      // urgency: earliest due date (overdue sorts first naturally), then
      // priority, then recency. Tasks without a due date rank after dated ones.
      .orderBy(
        sql`CASE WHEN ${entities.status} = 'in_progress' THEN 0 ELSE 1 END`,
        sql`CASE WHEN ${entities.dueAt} IS NULL THEN 1 ELSE 0 END`,
        ...byUrgency
      )
      .limit(OPEN_TASK_LIMIT),
    db
      .select()
      .from(entities)
      .where(dueByToday)
      .orderBy(...byUrgency)
      .limit(OPEN_TASK_LIMIT),
    db.select({ n: sql<number>`count(*)::int` }).from(entities).where(dueByToday),
    db
      .select({ assigneeUserId: entities.assigneeUserId, n: sql<number>`count(*)::int` })
      .from(entities)
      .where(everyonesUnfinished)
      .groupBy(entities.assigneeUserId),
    db
      .select()
      .from(entities)
      .where(and(projectFilter, isNull(entities.deletedAt)))
      .orderBy(desc(entities.createdAt))
      .limit(input.recentLimit)
  ]);

  const counts: AssigneeCounts = { mine: 0, unassigned: 0, others: 0 };
  for (const row of assigneeRows) {
    if (row.assigneeUserId === null) counts.unassigned += row.n;
    else if (row.assigneeUserId === scope.userId) counts.mine += row.n;
    else counts.others += row.n;
  }
  // Without accounts nothing is filtered out, so everything counts as listed.
  const openTaskTotal = counts.mine + counts.unassigned + (scope.userId ? 0 : counts.others);
  const assigneeNames = scope.userId
    ? Object.fromEntries(
        await userNames(
          db,
          [...openTasks, ...dueTasks, ...recentRows].map((e) => e.assigneeUserId).filter((id): id is string => !!id)
        )
      )
    : {};

  const listedIds = [...new Set([...openTasks, ...dueTasks].map((t) => t.id))];
  const blockedBy = Object.fromEntries(
    await blockersFor(
      scope,
      db,
      listedIds
    )
  );
  let latestWorklog: Entity[] = [];
  if (listedIds.length > 0) {
    latestWorklog = await db
      .selectDistinctOn([entities.parentId])
      .from(entities)
      .where(
        and(
          inWorkspace,
          eq(entities.kind, "worklog"),
          inArray(entities.parentId, listedIds),
          isNull(entities.deletedAt)
        )
      )
      .orderBy(entities.parentId, desc(entities.createdAt));
  }

  const okr = await briefOkr(scope, db, input.projectId ?? null);
  const decisions = await decisionsFor(scope, db, input.projectId ?? null);
  const identity = await callerIdentity(scope, db, caller.tokenId);
  const projectIndex = input.projectId ? [] : await projectSummaries(scope, db);

  const actorLabels: Record<string, string> = {};
  const people = await userNames(
    db,
    latestWorklog.map((w) => w.authorUserId).filter((id): id is string => !!id)
  );
  const unnamed = latestWorklog.filter((w) => !(w.authorUserId && people.has(w.authorUserId)));
  const tokens = unnamed.some((w) => w.actorTokenId) ? await tokenLabels(scope, db) : new Map();
  for (const w of latestWorklog) {
    const person = w.authorUserId ? people.get(w.authorUserId) : undefined;
    const token = w.actorTokenId ? tokens.get(w.actorTokenId) : undefined;
    if (person) actorLabels[w.id] = person;
    else if (token) actorLabels[w.id] = token;
  }

  return {
    project,
    projects: projectIndex,
    pinnedNotes,
    openTasks,
    openTaskTotal: Math.max(openTaskTotal, openTasks.length),
    dueTasks,
    dueTaskTotal: dueCount[0]?.n ?? 0,
    assigneeCounts: scope.userId ? counts : null,
    assigneeNames,
    latestWorklog,
    blockedBy,
    recent: recentRows,
    okr,
    actorLabels,
    generatedAt,
    timezone: settings.timezone,
    contentLanguage: settings.contentLanguage,
    identity,
    ...(decisions.items.length || decisions.waitingElsewhere.length ? { decisions } : {})
  };
}

/**
 * Human-readable reference: KEY-SEQ (e.g. BOT-55) when the project key is
 * known, otherwise kind/uuid-prefix. Both forms resolve as entity refs.
 */
function refFor(e: Entity, projectKey: string | null): string {
  if (projectKey && e.sequenceId != null) return `${projectKey}-${e.sequenceId}`;
  return `${e.kind}/${e.id.slice(0, 8)}`;
}

// The brief is cut to fit a session-start hook's output, so the tasks come
// before the pinned notes and stay few: a cut then costs note text, not the
// work the session is here to resume.
const OPEN_TASK_LIMIT = 10;

const STALE_AFTER_DAYS = 2;

const STARTED_LOG_CHARS = 300;
const OPEN_LOG_CHARS = 150;

// Character budgets for pinned-note bodies. Pinned notes are injected into
// every session start, so an unbounded dump can eat a large slice of the
// agent's context window. Chars ≈ tokens × 4.
const PINNED_NOTE_CHAR_BUDGET = 2000;
const PINNED_TOTAL_CHAR_BUDGET = 8000;

function titleFor(e: Entity): string {
  if (e.title && e.title.trim()) return e.title;
  const firstLine = e.body.split("\n").find((l) => l.trim())?.trim() ?? "";
  if (firstLine) return firstLine.length > 60 ? `${firstLine.slice(0, 60)}…` : firstLine;
  return "(untitled)";
}

function formatOkrSection(okr: BriefOkr, isProject: boolean): string[] {
  const lines: string[] = [];
  const rule = "_Rule: higher tier goes first. New ideas go to backlog; adding to this week's Top 5 means dropping another._";
  if (isProject) {
    lines.push(`## OKR ${okr.quarter} — this month (${okr.month})`);
    for (const o of okr.objectives) {
      lines.push(`**${o.tier} objective:** ${o.title ?? "(untitled)"} [${o.key ?? o.id.slice(0, 8)}]`);
      if (!o.keyResults.length) lines.push(`- (no key results for ${okr.month})`);
      for (const kr of o.keyResults) {
        const parts = [`- [${kr.key ?? kr.id.slice(0, 8)}] ${kr.title ?? "(untitled)"}`];
        if (kr.dueAt) parts.push(`(due ${kr.dueAt.toISOString().slice(0, 10)})`);
        parts.push(kr.score === null ? "· unscored" : `· ${kr.score}%`);
        if (kr.status !== "open") parts.push(`· ${kr.status}`);
        lines.push(parts.join(" "));
      }
    }
    if (!okr.objectives.length) lines.push("_No objective for this project this quarter._");
    lines.push(rule);
    return lines;
  }
  if (okr.objectives.length) {
    lines.push(`## OKR ${okr.quarter} — tiers`);
    for (const o of okr.objectives) {
      const project = o.project ? `${o.project.key} ${o.project.name}` : "workspace";
      lines.push(`- ${o.tier} · ${project}: ${o.title ?? "(untitled)"} [${o.key ?? o.id.slice(0, 8)}]`);
    }
    lines.push(rule);
  }
  if (okr.topFive) {
    if (lines.length) lines.push("");
    const label = okr.topFive.current
      ? `this week (${okr.topFive.period})`
      : `latest: ${okr.topFive.period}; no review for ${okr.week} yet`;
    lines.push(`## Top 5 — ${label}`);
    okr.topFive.items.forEach((item, i) => {
      const refs = item.refs.length ? ` (${item.refs.join(", ")})` : "";
      lines.push(`${i + 1}. ${item.title}${refs}`);
    });
  }
  return lines;
}

function majorMinor(version: string | undefined): [number, number] | null {
  const m = /^v?(\d+)\.(\d+)\.\d+/.exec(version?.trim() ?? "");
  return m ? [Number(m[1]), Number(m[2])] : null;
}

/**
 * One line for a plugin at least a minor version behind this server within
 * the same major, or null. Skills and hooks ship with the plugin, so an old
 * copy calls tools the server has since dropped. A patch behind, a newer
 * plugin and a version that does not parse all stay silent.
 */
export function pluginUpdateNotice(pluginVersion: string | undefined, serverVersion: string): string | null {
  const plugin = majorMinor(pluginVersion);
  const server = majorMinor(serverVersion);
  if (!plugin || !server || plugin[0] !== server[0] || plugin[1] >= server[1]) return null;
  return `botnote plugin ${pluginVersion!.trim()} is older than this server (${serverVersion}), so its skills and hooks may be out of date. Update the plugin and start a new session: see https://botnote.net/docs/agents/updating or run \`botnote setup\`.`;
}

function formatDecisions(decisions: BriefDecisions): string[] {
  const stamp = (d: Date) => d.toISOString().slice(0, 16).replace("T", " ");
  const lines: string[] = [];
  if (decisions.items.length) {
    lines.push(`## Decisions (${decisions.items.length})`);
    for (const d of decisions.items) {
      if (d.state === "waiting") {
        lines.push(
          `- [${d.ref}] WAITING since ${stamp(d.askedAt)}: "${d.question}" Do not decide this yourself; work on something else or ask the user.`
        );
      } else if (d.state === "answered") {
        const by = d.answeredBy ? ` by ${d.answeredBy}` : "";
        const at = d.answeredAt ? ` ${stamp(d.answeredAt)}` : "";
        lines.push(`- [${d.ref}] ANSWERED${by}${at}: "${d.answer}" (asked: "${d.question}")`);
      } else {
        lines.push(
          `- [${d.ref}] DISMISSED without an answer; ask the user if it still matters (asked: "${d.question}")`
        );
      }
    }
  }
  if (decisions.waitingElsewhere.length) {
    lines.push(
      `Decisions waiting in: ${decisions.waitingElsewhere.map((p) => `${p.key} (${p.count})`).join(", ")}`
    );
  }
  return lines;
}

export function formatOpeningBrief(brief: OpeningBrief): string {
  const lines: string[] = [];
  const projectKey = brief.project?.key ?? null;
  if (brief.project) {
    lines.push(`# Project: ${brief.project.key} — ${brief.project.name}`);
    if (brief.project.description) lines.push("", brief.project.description);
  } else {
    lines.push(`# Workspace`);
  }
  lines.push("");
  // One-line temporal context so agents can resolve relative dates immediately.
  lines.push(`_Server time: ${brief.generatedAt.toISOString()} · timezone: ${brief.timezone}_`);
  const identityLine = formatIdentity(brief.identity ?? null);
  if (identityLine) lines.push(`_Acting as: ${identityLine}_`);
  lines.push("");
  const languageRule = contentLanguageRule(brief.contentLanguage);
  if (languageRule) {
    lines.push(`**Content language.** ${languageRule}`);
    lines.push("");
  }

  // First, so a session-start hook that cuts the brief never drops an answer
  // the person took the trouble to give.
  if (brief.decisions) lines.push(...formatDecisions(brief.decisions), "");

  if (!brief.project) {
    lines.push(`## Projects (${brief.projects.length})`);
    for (const p of brief.projects) {
      const about = p.description ? `: ${p.description}` : "";
      const total = p.openTasks === 1 ? "1 open task" : `${p.openTasks} open tasks`;
      const open =
        p.myOpenTasks !== undefined && p.openTasks > 0 ? `${total}, ${p.myOpenTasks} assigned to you` : total;
      lines.push(`- ${p.key} — ${p.name}${about} (${open})`);
    }
    lines.push(
      brief.projects.length
        ? "_This brief covers only what sits outside every project. Find the project this session's work belongs to (match its name and description to the repository or the request) and call opening_brief again with its key. If none fits, ask the user which project to use, or offer to create one; do not file project work at workspace level._"
        : "_No projects yet. Before filing tasks or notes for a piece of work, offer to create a project for it with create_project._"
    );
    lines.push("");
  }

  if (brief.okr) lines.push(...formatOkrSection(brief.okr, Boolean(brief.project)), "");

  // Blocked tasks sink below unblocked ones within their group: a resuming
  // agent should not pick up work whose blocker is still open.
  const blockersOf = (t: Entity): Blocker[] => brief.blockedBy?.[t.id] ?? [];
  const unblockedFirst = (rows: Entity[]): Entity[] => [
    ...rows.filter((t) => blockersOf(t).length === 0),
    ...rows.filter((t) => blockersOf(t).length > 0)
  ];
  const inProgress = unblockedFirst(brief.openTasks.filter((t) => t.status === "in_progress"));
  const due = unblockedFirst(brief.dueTasks);
  const dueIds = new Set(due.map((t) => t.id));
  const openOnly = unblockedFirst(
    brief.openTasks.filter((t) => t.status !== "in_progress" && !dueIds.has(t.id))
  );

  const assigneeLabel = (e: Entity): string | null => {
    if (!brief.assigneeCounts || e.kind !== "task") return null;
    if (!e.assigneeUserId) return "unassigned";
    const name = brief.assigneeNames[e.assigneeUserId] ?? "another member";
    return `assigned to ${name}${e.assigneeUserId === brief.identity?.user?.id ? " (you)" : ""}`;
  };

  const now = brief.generatedAt.getTime();
  const today = dayIn(brief.generatedAt, brief.timezone);
  const taskLine = (t: Entity): string => {
    const parts = [`- [${refFor(t, projectKey)}] ${titleFor(t)}`];
    if (t.dueAt) {
      const day = dueDay(t.dueAt, brief.timezone);
      parts.push(day < today ? `(OVERDUE ${day})` : day === today ? `(DUE TODAY ${day})` : `(due ${day})`);
    }
    if (t.priority && t.priority !== "none") parts.push(`!${t.priority}`);
    if (t.tags.length) parts.push(`[${t.tags.join(", ")}]`);
    const assigned = assigneeLabel(t);
    if (assigned) parts.push(`(${assigned})`);
    const blockers = blockersOf(t);
    if (blockers.length) parts.push(`(BLOCKED by ${blockers.map((b) => b.ref).join(", ")})`);
    return parts.join(" ");
  };

  const worklogByTask = new Map(brief.latestWorklog.map((w) => [w.parentId as string, w]));
  const logLine = (t: Entity, maxChars: number): string[] => {
    const log = worklogByTask.get(t.id);
    if (!log) return [];
    const when = log.createdAt.toISOString().slice(0, 16).replace("T", " ");
    const who = brief.actorLabels[log.id] ?? log.actorKind;
    const excerpt = log.body.trim().replace(/\s+/g, " ");
    return [
      `  ↳ last log ${when} by ${who}: ${excerpt.length > maxChars ? `${excerpt.slice(0, maxChars)}…` : excerpt}`
    ];
  };

  const counts = brief.assigneeCounts;
  if (counts && counts.mine + counts.unassigned + counts.others > 0) {
    lines.push(
      `_Unfinished tasks here: ${counts.mine} assigned to you, ${counts.unassigned} unassigned, ${counts.others} assigned to others.${
        counts.others > 0
          ? " The others' tasks are not listed below; list_tasks with assignee='everyone' shows them."
          : ""
      }_`
    );
    lines.push("");
  }

  if (due.length) {
    const count = brief.dueTaskTotal > due.length ? `${due.length} of ${brief.dueTaskTotal}` : `${due.length}`;
    lines.push(`## Due (${count})`);
    lines.push(
      `_Due by ${today} (${brief.timezone}). Raise these with the user yourself: answer their request first, then once per session say in a line or two what is due, which ones you could do right away and how, and which need a decision from them. Start one only after they agree. If a date no longer holds, propose a new one._`
    );
    for (const t of due) lines.push(taskLine(t), ...logLine(t, OPEN_LOG_CHARS));
    lines.push("");
  }

  if (inProgress.length) {
    lines.push(`## In Progress (${inProgress.length})`);
    lines.push("_Work already started. Check these before picking up anything new._");
    let anyStale = false;
    for (const t of inProgress) {
      lines.push(taskLine(t));
      const log = worklogByTask.get(t.id);
      lines.push(...logLine(t, STARTED_LOG_CHARS));
      const snap = readSessionSnapshot(t);
      if (snap && (!log || new Date(snap.at).getTime() > log.createdAt.getTime())) {
        lines.push(`  ↳ ${formatSnapshot(snap)}`);
      }
      const lastTouched = Math.max(
        t.updatedAt.getTime(),
        log?.createdAt.getTime() ?? 0,
        snap ? new Date(snap.at).getTime() : 0
      );
      const quietDays = Math.floor((now - lastTouched) / 86_400_000);
      if (quietDays >= STALE_AFTER_DAYS) {
        anyStale = true;
        lines.push(`  ↳ STALE: nothing recorded for ${quietDays} days`);
      }
    }
    if (anyStale) {
      lines.push(
        "_Settle each STALE task before you finish this session. Delivered, with evidence (merged, released, or its log says so): mark it done and tell the user. Only a later check or review left: mark it done and create a task for that date with parentId. Waiting on what someone must get or do elsewhere: set it back to open and log who and what. Not sure: ask the user._"
      );
    }
    lines.push("");
  }

  // A long backlog is cut to the most urgent tasks. Say so: read as the whole
  // backlog, the list makes an agent file a second task for work that is
  // already planned further down.
  const unlisted = brief.openTaskTotal - inProgress.length - due.length - openOnly.length;
  if (openOnly.length) {
    const count = unlisted > 0 ? `${openOnly.length} of ${openOnly.length + unlisted}` : `${openOnly.length}`;
    lines.push(`## Open Tasks (${count})`);
    for (const t of openOnly) lines.push(taskLine(t), ...logLine(t, OPEN_LOG_CHARS));
    lines.push("");
  }
  if (unlisted > 0) {
    lines.push(
      `_${unlisted} more open ${unlisted === 1 ? "task is" : "tasks are"} not listed here. Before you create a task, search for one that already covers the work._`
    );
    lines.push("");
  }

  if (brief.pinnedNotes.length) {
    lines.push(`## Pinned Notes (${brief.pinnedNotes.length})`);
    lines.push("_These are pinned by the user as always-relevant context for this project. Read them before acting._");
    lines.push("");
    let remaining = PINNED_TOTAL_CHAR_BUDGET;
    for (const n of brief.pinnedNotes) {
      const ref = refFor(n, projectKey);
      const body = n.body.trim();
      if (remaining <= 0) {
        lines.push(`### 📌 ${titleFor(n)}`);
        lines.push(`_[body omitted — pinned budget spent; fetch ${ref} to read it]_`);
        lines.push("");
        continue;
      }
      lines.push(`### 📌 ${titleFor(n)}`);
      if (body) {
        const cap = Math.min(PINNED_NOTE_CHAR_BUDGET, remaining);
        if (body.length > cap) {
          lines.push(body.slice(0, cap));
          lines.push(`_[truncated — fetch ${ref} for the full note]_`);
          remaining -= cap;
        } else {
          lines.push(body);
          remaining -= body.length;
        }
      }
      lines.push("");
    }
  }

  if (brief.recent.length) {
    lines.push(`## Recent Activity (${brief.recent.length})`);
    for (const r of brief.recent) {
      const when = r.createdAt.toISOString().slice(0, 16).replace("T", " ");
      const assigned = assigneeLabel(r);
      lines.push(`- ${when} · ${refFor(r, projectKey)} · ${titleFor(r)}${assigned ? ` (${assigned})` : ""}`);
    }
    lines.push("");
  }

  lines.push(
    "_Reminders: when discussion turns into work, or new out-of-scope work appears mid-task, create a task for it, then tell the user in one line (keep each task ≤1 focused session; ask first only when the project is unclear). Refer to entities by KEY-SEQ (e.g. BOT-55), never UUID._"
  );
  lines.push("");
  lines.push(`_Generated at ${brief.generatedAt.toISOString()}_`);
  return lines.join("\n");
}

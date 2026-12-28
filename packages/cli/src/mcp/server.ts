import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  BotnoteHttpClient,
  BotnoteHttpError,
  type EntityDTO,
  type RecurrenceDetailsDTO,
  type RecurrenceRuleDTO,
  type LinkKind,
  type OkrQuarterDTO,
  type VirtualOccurrenceDTO,
  serializeEntity
} from "./http-client.js";
import { BotnoteUnreachableError } from "../config.js";
import { VERSION } from "../version.js";

export interface McpServerContext {
  client: BotnoteHttpClient;
  version?: string;
}

// Inline kind constants so the MCP package can be packaged without pulling
// drizzle / the db schema module at runtime.
const ENTITY_KINDS = [
  "task",
  "note",
  "worklog",
  "feedback",
  "objective",
  "key_result",
  "okr_review"
] as const;
const FEEDBACK_CATEGORIES = ["bug", "feature", "friction", "idea"] as const;
const ACTOR_KINDS = ["human", "agent", "system"] as const;
const TASK_STATUSES = [
  "open",
  "in_progress",
  "done",
  "rejected"
] as const;
const PRIORITIES = ["urgent", "high", "medium", "low", "none"] as const;
const EDGE_KINDS = ["blocks", "references", "parent_of", "supersedes"] as const;
const RECURRENCE_ANCHORS = ["scheduled", "completion"] as const;
const PROJECT_STATUSES = ["planned", "active", "watching", "paused", "archived"] as const;
/** Accepts a full UUID, a unique UUID prefix (≥8 hex chars), or a human-readable KEY-SEQ such as BOT-55. */
const EntityRef = z
  .string()
  .min(1)
  .max(40)
  .describe("UUID, unique UUID prefix, or human-readable KEY-SEQ such as BOT-55.");

/**
 * Split a human-readable KEY-SEQ identifier (BOT-55) into its parts, or null
 * when the string is not one. Case-insensitive: agents copy identifiers out of
 * prose, so `bot-55` has to resolve the same as `BOT-55`.
 */
function parseKeySeq(ref: string): { projectKey: string; sequenceId: number } | null {
  const m = /^([A-Za-z][A-Za-z0-9_]*)-(\d+)$/.exec(ref.trim());
  if (!m) return null;
  return { projectKey: m[1]!.toUpperCase(), sequenceId: parseInt(m[2]!, 10) };
}

/**
 * Resolve an entity reference to a UUID (or pass through for the backend to handle).
 * If `ref` matches the KEY-SEQ pattern (e.g. BOT-55), it calls getEntityByKey and
 * returns the resolved UUID. Otherwise it passes `ref` through unchanged so the
 * backend can resolve UUID / prefix as before.
 */
/**
 * `id` plus its tolerated aliases, for the worklog tools. Every field is
 * optional at the schema level and `pickEntityRef` enforces that one arrived,
 * so a wrong-but-reasonable param name produces a useful error instead of a
 * schema rejection the agent cannot act on.
 */
const TargetEntityRef = EntityRef.optional().describe(
  "Parent task/note: UUID, unique UUID prefix, or KEY-SEQ such as BOT-55. Required (aliases: entityId, parentId)."
);
const TargetEntityAlias = EntityRef.optional().describe("Alias for `id`.");

const KIND_PREFIX_RE = /^[a-z_]+\//;
// What the REST routes accept as an entity id: a UUID or the start of one.
const ENTITY_ID_RE = /^[0-9a-fA-F-]{8,36}$/;
const PROJECT_KEY_RE = /^[A-Z][A-Z0-9_]{0,19}$/;

/** Accepts every form tool output prints: KEY-SEQ, `kind/uuid-prefix`, a bare
 *  UUID prefix, or a full UUID. Nothing else: the result becomes part of a
 *  REST path, so a ref that is not one of these never reaches the daemon. */
async function resolveEntityRef(
  c: BotnoteHttpClient,
  ref: string
): Promise<string> {
  const bare = ref.trim().replace(KIND_PREFIX_RE, "");
  const keySeq = parseKeySeq(bare);
  if (keySeq) {
    const entity = await c.getEntityByKey(keySeq.projectKey, keySeq.sequenceId);
    return entity.id;
  }
  if (!ENTITY_ID_RE.test(bare)) {
    throw new ToolInputError(
      `"${ref}" is not an entity reference: pass a KEY-SEQ such as BOT-55, a UUID, or the first 8+ characters of one.`
    );
  }
  return bare;
}

/**
 * Tools that act on one entity historically took `id`, while sibling tools take
 * entity-suffixed names (`projectId`, `parentId`), so agents guess wrong and hit
 * a schema rejection instead of the operation they meant. Accept every spelling
 * and resolve here.
 */
function pickEntityRef(input: {
  id?: string;
  entityId?: string;
  parentId?: string;
}): string {
  const ref = input.id ?? input.entityId ?? input.parentId;
  if (!ref) {
    throw new Error(
      "missing target entity: pass `id` (aliases: `entityId`, `parentId`) as a UUID, UUID prefix, or KEY-SEQ such as BOT-55."
    );
  }
  return ref;
}

function displayTitle(e: { title: string | null; body: string }): string {
  if (e.title && e.title.trim()) return e.title;
  const firstLine = e.body.split("\n").find((l) => l.trim())?.trim() ?? "";
  if (firstLine) return firstLine.length > 60 ? `${firstLine.slice(0, 60)}…` : firstLine;
  return "(untitled)";
}

/**
 * Human-readable reference for an entity: KEY-SEQ (e.g. BOT-55) when the
 * project key is known, otherwise kind/uuid-prefix. Both forms are accepted
 * back as EntityRef inputs, so tool output never needs the full UUID.
 */
function entityRefLabel(e: EntityDTO, projectKey: string | null): string {
  if (projectKey && e.sequenceId != null) return `${projectKey}-${e.sequenceId}`;
  return `${e.kind}/${e.id.slice(0, 8)}`;
}

/** Drops the seconds and milliseconds a stored timestamp rarely carries. */
function shortStamp(iso: string): string {
  return iso.replace(/(:00)?\.\d{3}Z$/, "Z");
}

/** Every task says whose it is: a silent default made the caller's own tasks
 *  read the same as unassigned ones. Null on an instance without accounts. */
function assigneeLabel(e: EntityDTO): string | null {
  if (e.assignee === undefined) return null;
  if (e.assignee === null) return "unassigned";
  return `assigned to ${e.assignee.name}${e.assignee.me ? " (you)" : ""}`;
}

/** `exactTimes` prints timestamps instead of dates, for the one-entity view. */
function summarizeEntity(e: EntityDTO, projectKey: string | null, exactTimes = false): string {
  const when = (iso: string) => (exactTimes ? shortStamp(iso) : iso.slice(0, 10));
  const tagPart = e.tags.length ? ` [${e.tags.join(", ")}]` : "";
  const base = `${entityRefLabel(e, projectKey)} · ${displayTitle(e)}${tagPart}`;
  if (e.kind === "objective" || e.kind === "key_result" || e.kind === "okr_review") {
    return `${base} (${e.kind.replace("_", " ")}, ${e.status})`;
  }
  if (e.kind !== "task") return `${base} (note)`;
  // Compact task suffix: status, optional priority, and due/completedAt date.
  const parts: string[] = [e.status];
  if (e.priority && e.priority !== "none") parts.push(e.priority);
  if (e.status === "done" && e.completedAt) {
    parts.push(`done ${when(e.completedAt)}`);
  } else if (e.dueAt) {
    parts.push(`due ${when(e.dueAt)}`);
  }
  if (e.blockedBy?.length) {
    parts.push(`BLOCKED by ${e.blockedBy.map((b) => b.ref).join(", ")}`);
  }
  const assigned = assigneeLabel(e);
  if (assigned) parts.push(assigned);
  return `${base} (${parts.join(", ")})`;
}

/**
 * Format a caught error from a write-tool handler into a structured isError
 * response. For BotnoteHttpError produces a human-readable hint keyed to the
 * status code; for everything else falls back to the error message.
 *
 * Unexpected failures (5xx / non-HTTP errors) additionally nudge the agent to
 * file the problem with submit_feedback: the error text is the one message an
 * agent is guaranteed to read at the exact moment botnote friction occurs.
 * Client errors (400/404/422) are the caller's mistake and get no nudge.
 */
const FEEDBACK_NUDGE =
  "\n\nIf this looks like a botnote bug rather than a mistake in your request, file it with submit_feedback (category 'bug', include the tool name and this error text).";

/** A request the tool itself turns down: the caller's to fix, not a bug. */
class ToolInputError extends Error {}

function formatToolError(err: unknown): { isError: true; content: Array<{ type: "text"; text: string }> } {
  let text: string;
  let unexpected = false;
  if (err instanceof ToolInputError) {
    text = err.message;
  } else if (err instanceof BotnoteHttpError) {
    const body = err.body?.trim() || err.statusText;
    if (err.status === 404) {
      text = `not found: ${body}`;
    } else if (err.status === 400 || err.status === 422) {
      text = `invalid request: ${body}`;
    } else {
      text = `HTTP ${err.status} ${err.statusText}: ${body}`;
      unexpected = err.status >= 500;
    }
  } else if (err instanceof BotnoteUnreachableError) {
    text = err.message;
  } else {
    const e = err as Error | undefined;
    text = String(e?.message ?? err);
    unexpected = true;
  }
  if (unexpected) text += FEEDBACK_NUDGE;
  return { isError: true, content: [{ type: "text", text }] };
}

/**
 * Task-capture nudges appended to tool results. Server instructions are read
 * once at session start and fade as the conversation grows; a tool result sits
 * in recent context at the exact moment a task should be created. This works
 * in every MCP client, unlike client-specific hooks.
 */
const TASK_NUDGE_BRIEF =
  "Task capture: if this session starts work that has no matching task, create one with create_task before you begin. The list above can be partial: when it says tasks are not listed, search before you decide none matches. Log out-of-scope follow-ups as tasks too, with parentId set to the current task.";
const TASK_NUDGE_SEARCH =
  "No matching task. If you are about to start this work, create a task for it first.";

function taskNudgeAfterDone(ref: string): string {
  return `Follow-ups: if this work surfaced anything still to do (bugs, deferred items, next steps), create tasks for them now with parentId=${ref}.`;
}

function taskNudgeAfterWorklog(ref: string): string {
  return `This entry mentions remaining work. Create a task for each follow-up that is not tracked yet, with parentId=${ref}.`;
}

/**
 * The worklog nudge fires on a statement of unfinished work that nobody is
 * tracking, and on nothing else. Wrap-up entries nearly all say "next",
 * "later" or "follow-up", so matching those words alone nudged on every entry
 * and taught agents to skip the line. A missed nudge costs little.
 */
const UNFINISHED_EN = new RegExp(
  [
    String.raw`\b(todo|fixme)\b\s*[:：(-]`,
    String.raw`^\s*(?:[-*]\s*)?(todo|fixme)\b`,
    String.raw`\b(left|added) an? (todo|fixme)\b`,
    String.raw`\bstill (needs?|has to|have to|missing|lacks?|fails?|failing|broken|unresolved)\b`,
    String.raw`\bneeds? (more )?(tests?|testing|a fix|fixing|work|cleanup|a migration|docs|documentation)\b`,
    String.raw`\bnot (yet )?(done|implemented|handled|covered|tested|fixed|wired|migrated|finished|addressed|started)\b`,
    String.raw`\b(have|has)(n't| not) [^\n]{0,60}\byet\b`,
    String.raw`\b(did not|didn't|could not|couldn't) get to\b`,
    String.raw`\b(remaining|left to do|still to do|outstanding)\s*:`,
    String.raw`\bleft to do\b`,
    String.raw`\bremaining (work|items?|tasks?|issues?|bugs?|failures?|gaps?)\b`,
    String.raw`\bremains to be\b`,
    String.raw`\b(unfinished|incomplete)\b`,
    String.raw`\bblocked (on|by)\b`,
    String.raw`\bblockers?\s*:`,
    String.raw`\bfollow[- ]?ups?\s*:`,
    String.raw`\bfollow[- ]?ups? (is |are )?(needed|required)\b`,
    String.raw`\bneeds? an? follow[- ]?up\b`,
    String.raw`\b(deferred|postponed|punted|out of scope)\b`,
    String.raw`\bknown (issues?|bugs?|gaps?|limitations?)\b`,
    String.raw`\b(do|fix|handle|add|revisit|address|tackle|clean up|come back to|deal with)\b[^.\n]{0,60}\blater\b`
  ].join("|"),
  "im"
);
const UNFINISHED_ZH =
  /还需要?|还要|还得|仍需|尚需|还没|尚未|暂未|未完成|没做完|还差|还剩|剩余(工作|问题)|遗留|待办|待处理|待修复|待补|后续(需要|需|要|再|补|跟进|处理)|(之后|以后|稍后|回头|下次)再|暂时(跳过|搁置|不处理|没有?处理)|卡在|阻塞|受阻/;
const NOTHING_LEFT_EN =
  /\b(no|nothing|none|zero|without)\b[^,;\n]{0,25}\b(todos?|follow[- ]?ups?|remaining|left|outstanding|blockers?|blocked|known (issues?|bugs?)|unfinished)\b|\b(no longer|not) blocked\b/i;
const NOTHING_LEFT_ZH = /(没有|无|没|已无|不再有?)(任何)?(遗留|待办|阻塞|未完成|剩余|后续)|不需要|无需/;
/** The step belongs to someone else: a status line, not work to capture. */
const WAITING_ON_SOMEONE =
  /\b(boss|user|owner|reviewer|maintainer|customer|client)\b(?!-)|\b(wait(ing|s)? (for|on)|await(ing|s)?|review|approval|sign[- ]off|merged?)\b|老板|用户|确认|审核|审批|评审|合并|验收|批准/i;
const ALREADY_TRACKED =
  /\b(filed|created|opened|logged|added|split)\b[^.\n]{0,40}\b(sub-?tasks?|tasks?|tickets?|issues?)\b|已(建|创建|新建|提|记录|拆)[^。\n]{0,10}任务|任务已(建|创建)/i;
const KEY_SEQ_MENTION = /\b([A-Z][A-Z0-9_]+)-\d+\b/g;
const NOT_PROJECT_KEYS = new Set(["UTF", "ISO", "SHA", "RFC", "HTTP", "CVE", "PR", "TLS", "AES", "MD", "ES", "GPT"]);
const SENTENCE_END = /\n+|(?<=[.!?;])\s+|[。！？；]/;

/**
 * True when a worklog body states unfinished work that is not tracked yet.
 * `ownRef` is the task the entry is written on: naming any other task means
 * the follow-ups were already filed.
 */
export function mentionsRemainingWork(body: string, ownRef?: string): boolean {
  const own = ownRef?.trim().toUpperCase();
  for (const mention of body.matchAll(KEY_SEQ_MENTION)) {
    if (mention[0] !== own && !NOT_PROJECT_KEYS.has(mention[1]!)) return false;
  }
  if (ALREADY_TRACKED.test(body)) return false;
  return body.split(SENTENCE_END).some((sentence) => {
    if (WAITING_ON_SOMEONE.test(sentence)) return false;
    if (NOTHING_LEFT_EN.test(sentence) || NOTHING_LEFT_ZH.test(sentence)) return false;
    return UNFINISHED_EN.test(sentence) || UNFINISHED_ZH.test(sentence);
  });
}

const QUARTER_RE = /^\d{4}Q[1-4]$/;
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const ProjectRef = z
  .string()
  .min(1)
  .max(40)
  .describe("Project key such as BOT, or the project's UUID.");
const RecurrenceSpec = z.object({
  rrule: z
    .string()
    .min(1)
    .max(1000)
    .describe(
      "RRULE such as FREQ=WEEKLY;BYDAY=MO. FREQ is DAILY, WEEKLY, MONTHLY or YEARLY; no BYHOUR/BYMINUTE/BYSECOND. COUNT= or UNTIL= ends the series."
    ),
  anchor: z
    .enum(RECURRENCE_ANCHORS)
    .optional()
    .describe("'scheduled' (default) repeats on the calendar; 'completion' counts from when the task was done."),
  timezone: z.string().min(1).max(80).optional().describe("IANA zone; defaults to the workspace's."),
  allDay: z.boolean().optional()
});
type RecurrenceSpec = z.infer<typeof RecurrenceSpec>;
const OKR_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function formatScore(score: number | null): string {
  return score === null ? "unscored" : `${score}%`;
}

/** Markdown view of one quarter's OKR, tier by tier. */
export function formatOkr(view: OkrQuarterDTO, includeDetails = false): string {
  const lines = [`# OKR ${view.quarter} (${view.months.join(" · ")})`];
  if (!view.objectives.length) {
    lines.push("", "No objectives for this quarter yet.");
    return lines.join("\n");
  }
  for (const o of view.objectives) {
    const project = o.project ? `${o.project.key} ${o.project.name}` : "no project";
    const ref = o.key ?? `objective/${o.id.slice(0, 8)}`;
    lines.push("", `## ${o.tier} · ${project} — ${o.title ?? "(untitled)"} [${ref}] (${o.status})`);
    if (includeDetails && o.body.trim()) lines.push(o.body.trim());
    if (!o.keyResults.length) {
      lines.push("- (no key results)");
      continue;
    }
    for (const kr of o.keyResults) {
      const krRef = kr.key ?? `key_result/${kr.id.slice(0, 8)}`;
      const due = kr.dueAt ? ` · due ${kr.dueAt.slice(0, 10)}` : "";
      const refs = kr.refs?.length ? ` (${kr.refs.map((r) => r.ref).join(", ")})` : "";
      lines.push(
        `- ${kr.month} · [${krRef}] ${kr.title ?? "(untitled)"}${refs}${due} · ${formatScore(kr.score)} · ${kr.status}`
      );
      if (includeDetails && kr.body.trim()) {
        lines.push(...kr.body.trim().split("\n").map((l) => `  ${l}`));
      }
    }
  }
  return lines.join("\n");
}

interface ReviewMetaDTO {
  schemaVersion?: number;
  type?: string;
  period?: string;
  outcomePeriod?: string | null;
  summary?: string;
  outcomes?: Array<{ title: string; status: string; note?: string; refIds?: string[] }>;
  top5?: Array<{ title: string; refIds?: string[] }>;
  blockers?: string[];
  decisions?: string[];
}

function formatReview(e: EntityDTO, refLabels: Map<string, string>): string {
  const meta = e.metadata as ReviewMetaDTO;
  const labelFor = (id: string) => e.refs?.[id]?.ref ?? refLabels.get(id) ?? id.slice(0, 8);
  const lines = [`## ${e.title ?? "Review"} (review/${e.id.slice(0, 8)})`];
  if (meta.summary?.trim()) lines.push(meta.summary.trim());
  const outcomes = meta.outcomes ?? [];
  if (outcomes.length) {
    lines.push(meta.outcomePeriod ? `Outcomes (${meta.outcomePeriod}):` : "Outcomes:");
    for (const o of outcomes) {
      const refs = o.refIds?.length ? ` (${o.refIds.map(labelFor).join(", ")})` : "";
      const note = o.note ? ` — ${o.note}` : "";
      lines.push(`- [${o.status}] ${o.title}${refs}${note}`);
    }
  }
  const top5 = meta.top5 ?? [];
  if (top5.length) {
    lines.push("Top 5:");
    top5.forEach((t, i) => {
      const refs = t.refIds?.length ? ` (${t.refIds.map(labelFor).join(", ")})` : "";
      lines.push(`${i + 1}. ${t.title}${refs}`);
    });
  }
  if (meta.blockers?.length) {
    lines.push("Blockers:");
    for (const b of meta.blockers) lines.push(`- ${b}`);
  }
  if (meta.decisions?.length) {
    lines.push("Decisions:");
    for (const d of meta.decisions) lines.push(`- ${d}`);
  }
  if ((meta.schemaVersion ?? 1) < 2 && e.body.trim()) {
    const trimmed = e.body.trim();
    lines.push("", trimmed.length > 400 ? `${trimmed.slice(0, 397)}…` : trimmed);
  }
  return lines.join("\n");
}

const ProjectKey = z
  .string()
  .min(1)
  .max(20)
  .regex(/^[A-Z][A-Z0-9_]*$/);
const HexColor = z.string().regex(/^#[0-9a-fA-F]{6}$/);
const IconName = z.string().min(1).max(40).regex(/^[a-z0-9_-]+$/);

/**
 * Server-level behavioral guidance, surfaced to MCP clients at initialize time
 * (Claude Code injects it into the agent's context). Keep it short — this is
 * always-on context for every session that connects to botnote.
 */
const SERVER_INSTRUCTIONS = `botnote is the user's task + memory system. Use it in every session, without being asked.

Session start:
- Call opening_brief before anything else. Without a project it lists the projects you can see: pick the one this session's work belongs to (match name and description to the repository or the request) and call opening_brief again with its key.
- File tasks and memories under that project, never at workspace level. If no project fits, ask the user which to use or offer create_project. Do not guess between two plausible projects.

Tasks (create first, then tell the user):
- Before starting work the user asked for (build, fix, change, investigate), make sure it has a task (search if the brief lists only some open tasks). If none matches, create_task, then report it in one line ("Added BOT-55: <title>"). Skip trivial asks finished in the same turn.
- Work that emerges outside the current task's scope (a bug found, a follow-up, a "later" item) gets its own task linked via parentId, unless one already exists.
- Keep tasks to one focused session; split bigger work into a parent task plus subtasks.
- Set in_progress when you start and done when finished. Your client's todo list does not replace botnote tasks.

Worklog vs memory:
- What happened → add_worklog on the task: what was done, what's next, blockers. Write one when pausing or finishing.
- A conclusion to apply next time (decision and its reason, user preference, gotcha, convention) → remember, the moment you draw it, with the source task as parentId. Pin (pinned=true) conventions every session in the project must follow.
- When a memory is outdated, remember the new fact with supersedes=<old id> instead of keeping both.

Talking to the user:
- Refer to tasks and notes by KEY-SEQ (BOT-55), never by UUID. Status \`rejected\` means cancelled: say "cancelled".

If botnote itself misbehaves or lacks something, file it with submit_feedback (check list_feedback first), not as a task in the user's projects.
`;

/** Harmless when a tool does not declare them: the skills in installed plugins
 *  pass the first two to every write, older agents still send the third. */
const IGNORED_PARAMETERS = new Set(["actorKind", "idempotencyKey", "needsDecision"]);

/**
 * The SDK drops arguments a tool does not declare. An agent that writes
 * `project` for `projectId` would then be told its task was created while it
 * sits outside the project, so an unknown name is an error that lists the
 * right ones.
 */
function knownParametersOnly(shape: z.ZodRawShape) {
  const names = Object.keys(shape);
  const accepted = names.length > 0 ? `This tool accepts: ${names.join(", ")}.` : "This tool takes no parameters.";
  return z.looseObject(shape).superRefine((args, issues) => {
    const unknown = Object.keys(args).filter((key) => !(key in shape) && !IGNORED_PARAMETERS.has(key));
    if (unknown.length === 0) return;
    issues.addIssue({
      code: "custom",
      message: `Unknown parameter ${unknown.map((key) => `"${key}"`).join(", ")}; nothing was done. ${accepted}`
    });
  });
}

export function buildMcpServer(ctx: McpServerContext): McpServer {
  const server = new McpServer(
    {
      name: "botnote",
      version: ctx.version ?? VERSION
    },
    { instructions: SERVER_INSTRUCTIONS }
  );
  const registerTool = server.registerTool.bind(server) as (...args: unknown[]) => never;
  server.registerTool = ((
    name: string,
    config: { inputSchema?: z.ZodRawShape },
    handler: (args: Record<string, unknown>, extra: unknown) => unknown
  ) => {
    const shape = config.inputSchema ?? {};
    return registerTool(
      name,
      { ...config, inputSchema: knownParametersOnly(shape) },
      (args: Record<string, unknown>, extra: unknown) =>
        handler(Object.fromEntries(Object.entries(args).filter(([key]) => key in shape)), extra)
    );
  }) as typeof server.registerTool;
  const c = ctx.client;

  // projectId → key cache used to render human-readable KEY-SEQ refs (BOT-55)
  // in tool output. Loaded lazily; refreshed whenever an unknown projectId
  // shows up (e.g. a project created after the cache was filled).
  let projectKeyCache: Map<string, string> | null = null;

  async function projectKeysFor(rows: EntityDTO[]): Promise<Map<string, string>> {
    const cache = projectKeyCache;
    if (!cache || rows.some((e) => e.projectId && !cache.has(e.projectId))) {
      const projects = await c.listProjects({ includeArchived: true });
      projectKeyCache = new Map(projects.map((p) => [p.id, p.key]));
    }
    return projectKeyCache!;
  }

  async function summarizeAll(rows: EntityDTO[]): Promise<string[]> {
    const keys = await projectKeysFor(rows);
    return rows.map((e) =>
      summarizeEntity(e, e.projectId ? (keys.get(e.projectId) ?? null) : null)
    );
  }

  async function summarize(e: EntityDTO): Promise<string> {
    return (await summarizeAll([e]))[0]!;
  }

  async function refLabel(e: EntityDTO): Promise<string> {
    const keys = await projectKeysFor([e]);
    return entityRefLabel(e, e.projectId ? (keys.get(e.projectId) ?? null) : null);
  }

  /** id → printable reference. An id that no longer resolves is left out, so
   *  the caller falls back to its own short form. */
  async function refLabelsFor(ids: string[]): Promise<Map<string, string>> {
    const found = await Promise.all([...new Set(ids)].map((id) => c.getEntity(id).catch(() => null)));
    const rows = found.filter((e): e is NonNullable<typeof e> => e !== null);
    const keys = await projectKeysFor(rows);
    return new Map(
      rows.map((e) => [e.id, entityRefLabel(e, e.projectId ? (keys.get(e.projectId) ?? null) : null)])
    );
  }

  /**
   * Text view of one entity for the get tools: a summary line, the fields that
   * carry information, then the whole body. Everything is quoted by reference,
   * so an agent never needs a UUID, and the storage-only fields stay out.
   */
  async function describeEntity(e: EntityDTO): Promise<string> {
    const keys = await projectKeysFor([e]);
    const projectKey = e.projectId ? (keys.get(e.projectId) ?? null) : null;
    const lines = [summarizeEntity(e, projectKey, true)];
    if (e.parentId) {
      lines.push(`parent: ${(await refLabelsFor([e.parentId])).get(e.parentId) ?? e.parentId.slice(0, 8)}`);
    }
    if (projectKey && e.sequenceId == null) lines.push(`project: ${projectKey}`);
    const done = e.kind === "task" && e.status === "done" && e.completedAt;
    if (e.dueAt && (e.kind !== "task" || done)) lines.push(`due: ${shortStamp(e.dueAt)}`);
    if (e.completedAt && !done) lines.push(`completed: ${shortStamp(e.completedAt)}`);
    if (e.pinned) lines.push("pinned");
    if (e.deletedAt) lines.push(`in trash since ${e.deletedAt.slice(0, 10)}`);

    const metadata: Record<string, unknown> = { ...e.metadata };
    // The opening brief already shows the auto-captured session snapshot as
    // one line. In full it is up to 6000 characters of a session's last
    // reply, which often has nothing to do with the task.
    delete metadata.sessionSnapshot;
    const details = e.kind === "task" && metadata.recurrence ? await recurrenceOf(e.id) : null;
    if (details) {
      delete metadata.recurrence;
      const { rule } = details;
      const current = rule.currentOccurrenceId
        ? ((await refLabelsFor([rule.currentOccurrenceId])).get(rule.currentOccurrenceId) ?? null)
        : null;
      const schedule = [rule.anchor, rule.timezone, ...(rule.allDay ? ["all day"] : [])].join(", ");
      lines.push(
        `repeats: ${rule.rrule} (${schedule}), ${rule.enabled ? "active" : "stopped"}` +
          `, next: ${rule.nextOccurrenceAt ? shortStamp(rule.nextOccurrenceAt) : "-"}` +
          (current ? `, current: ${current}` : "")
      );
    }
    if (Object.keys(metadata).length) lines.push(`metadata: ${JSON.stringify(metadata)}`);

    const created = e.createdAt.slice(0, 10);
    const updated = e.updatedAt.slice(0, 10);
    lines.push(
      `by ${e.actor?.label ?? e.actorKind} · created ${created}` + (updated === created ? "" : ` · updated ${updated}`)
    );
    return e.body.trim() ? `${lines.join("\n")}\n\n${e.body}` : lines.join("\n");
  }

  async function recurrenceOf(taskId: string): Promise<RecurrenceDetailsDTO | null> {
    try {
      return await c.getRecurrence(taskId);
    } catch (err: unknown) {
      if (err instanceof BotnoteHttpError && err.status === 404) return null;
      throw err;
    }
  }

  function recurrenceLine(rule: RecurrenceRuleDTO): string {
    return `repeats: ${rule.rrule} (${rule.anchor}), next: ${rule.nextOccurrenceAt ?? "-"}`;
  }

  /** A series that is already running is forked, so the occurrences it has
   *  produced keep the rule they were made under. */
  async function setRecurrence(taskId: string, spec: RecurrenceSpec): Promise<string> {
    const current = await recurrenceOf(taskId);
    const rule = current?.rule.enabled
      ? await c.splitRecurrence(current.rule.id, spec)
      : await c.configureRecurrence(taskId, spec);
    return recurrenceLine(rule);
  }

  async function stopRecurrence(taskId: string): Promise<string> {
    const current = await recurrenceOf(taskId);
    if (!current?.rule.enabled) throw new ToolInputError("this task has no active recurrence to stop");
    const rule = await c.stopRecurrence(current.rule.id);
    return `stopped repeating (${rule.rrule})`;
  }

  const projectIdByKey = new Map<string, string>();

  async function resolveProjectRef(ref: string): Promise<string> {
    const trimmed = ref.trim();
    if (OKR_UUID_RE.test(trimmed)) return trimmed;
    const key = trimmed.toUpperCase();
    if (!PROJECT_KEY_RE.test(key)) {
      throw new ToolInputError(
        `"${ref}" is not a project: pass a project key such as BOT, or the project's UUID.`
      );
    }
    const cached = projectIdByKey.get(key);
    if (cached) return cached;
    const { id } = await c.getProjectByKey(key);
    projectIdByKey.set(key, id);
    return id;
  }

  async function projectIdOf(ref: string | null | undefined): Promise<string | null> {
    return ref ? resolveProjectRef(ref) : null;
  }

  /**
   * Markdown section listing an entity's child work items (subtasks/notes via
   * parentId or parent_of edges, worklog entries excluded), or "" when it has none.
   * Surfaced from get_entity so "can this milestone be closed?" never needs a
   * whole-project dump.
   */
  async function childrenSection(entityId: string): Promise<string> {
    const children = await c.listChildren(entityId).catch(() => [] as EntityDTO[]);
    if (!children.length) return "";
    const tasks = children.filter((ch) => ch.kind === "task");
    const closed = tasks.filter((ch) => ch.status === "done" || ch.status === "rejected");
    const header = tasks.length
      ? `## Children (${closed.length}/${tasks.length} tasks closed)`
      : "## Children";
    const lines = await summarizeAll(children);
    return `\n\n${header}\n${lines.map((s) => `- ${s}`).join("\n")}`;
  }

  // ----- 1. opening_brief -----

  server.registerTool(
    "opening_brief",
    {
      title: "Opening Brief",
      description:
        "CALL THIS FIRST. With a project: its description, PINNED NOTES (full text, user-curated must-read context like deployment steps, important conventions), open tasks and recent activity. Without one: the list of projects plus what sits outside every project; then call it again with the project the work belongs to. Returns markdown.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      },
      inputSchema: {
        projectId: ProjectRef.optional().describe(
          "Project key such as BOT, or its UUID; omit for the workspace-wide brief."
        )
      }
    },
    async ({ projectId }) => {
      const brief = await c.openingBrief({ projectId: await projectIdOf(projectId), recentLimit: 10 });
      return { content: [{ type: "text", text: `${brief.markdown}\n\n---\n${TASK_NUDGE_BRIEF}` }] };
    }
  );

  // ----- 2. search -----

  server.registerTool(
    "search",
    {
      title: "Hybrid Search",
      description:
        "Find tasks and notes by free-text query; a KEY-SEQ identifier in the query (e.g. DEMO-12) ranks that exact item first. Uses BM25 + vector cosine + time decay merged via RRF. Pass kind='note' or kind='task' to narrow; omit to search both.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      },
      inputSchema: {
        query: z.string().min(1),
        projectId: ProjectRef.optional(),
        kind: z.enum(ENTITY_KINDS).optional(),
        limit: z.number().int().min(1).max(50).default(10)
      }
    },
    async ({ query, projectId, kind, limit }) => {
      const { hits, embeddingUsed } = await c.search({
        query,
        projectId: await projectIdOf(projectId),
        kind,
        limit
      });
      const summaries = await summarizeAll(hits.map((h) => h.entity));
      const lines = hits.map(
        (h, i) =>
          `${h.score.toFixed(4)} ${summaries[i]}\n    ${h.entity.body.slice(0, 200).replace(/\n/g, " ")}`
      );
      let text = hits.length
        ? `${hits.length} hit(s). embedding=${embeddingUsed ? "on" : "off"}\n\n${lines.join("\n\n")}`
        : `no hits. embedding=${embeddingUsed ? "on" : "off"}`;
      const lookingForTasks = kind === undefined || kind === "task";
      if (lookingForTasks && !hits.some((h) => h.entity.kind === "task")) {
        text += `\n\n${TASK_NUDGE_SEARCH}`;
      }
      return { content: [{ type: "text", text }] };
    }
  );

  // ----- 3. recent -----

  server.registerTool(
    "recent",
    {
      title: "Recent Entities",
      description:
        "List entities newest first. Filter by project, kinds, tags, since (ISO date), or whether they sit under a parent. A full page ends with the `offset` for the next one.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      },
      inputSchema: {
        projectId: ProjectRef.optional(),
        since: z.string().datetime().optional(),
        kinds: z.array(z.enum(ENTITY_KINDS)).optional(),
        tags: z.array(z.string().min(1)).optional().describe("Only entities carrying all of these tags."),
        hasParent: z.boolean().optional().describe("false: only entities under no parent; true: only those under one."),
        limit: z.number().int().min(1).max(50).default(20),
        offset: z.number().int().min(0).default(0).describe("Rows to skip, for the next page.")
      }
    },
    async ({ projectId, since, kinds, tags, hasParent, limit, offset }) => {
      const rows = await c.recent({
        projectId: await projectIdOf(projectId),
        since: since ?? null,
        kinds,
        tags,
        hasParent,
        limit,
        offset
      });
      if (!rows.length) {
        return { content: [{ type: "text", text: offset ? "no more entities" : "no recent entities" }] };
      }
      const summaries = await summarizeAll(rows);
      const lines = rows.map((r, i) => `${r.createdAt.slice(0, 16).replace("T", " ")} · ${summaries[i]}`);
      if (rows.length === limit) lines.push(`\nThere may be more: call again with offset=${offset + limit}.`);
      return { content: [{ type: "text", text: lines.join("\n") }] };
    }
  );

  // ----- stats -----

  server.registerTool(
    "stats",
    {
      title: "Count Entities",
      description:
        "Count entities: the total, or one count per groupBy value. Filters as in `recent`; since/until (ISO dates) bound creation time.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      },
      inputSchema: {
        groupBy: z.enum(["project", "kind", "status", "tag", "month"]).optional(),
        projectId: z.string().nullable().optional().describe("Key or UUID; null: no project; omitted: all."),
        kinds: z.array(z.string()).optional(),
        tags: z.array(z.string()).optional(),
        hasParent: z.boolean().optional(),
        status: z.enum(TASK_STATUSES).optional(),
        since: z.string().optional(),
        until: z.string().optional()
      }
    },
    async ({ projectId, ...filters }) => {
      const res = await c.stats({
        ...filters,
        ...(projectId === undefined ? {} : { projectId: projectId === null ? null : await resolveProjectRef(projectId) })
      });
      if (!res.groupBy) return { content: [{ type: "text", text: `total: ${res.total}` }] };
      const lines = res.groups.map((g) => `${g.key ?? "(none)"}: ${g.count}`);
      if (res.groupsTotal > res.groups.length) lines.push(`… ${res.groupsTotal - res.groups.length} more groups`);
      lines.push(`total: ${res.total}`);
      return { content: [{ type: "text", text: lines.join("\n") }] };
    }
  );

  // ----- 4. list_projects -----

  server.registerTool(
    "list_projects",
    {
      title: "List Projects",
      description:
        "List non-archived projects in the workspace with key, status, name, color and icon. Pass includeArchived=true only when you need archived projects too.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      },
      inputSchema: {
        includeArchived: z.boolean().default(false)
      }
    },
    async ({ includeArchived }) => {
      const projects = await c.listProjects({ includeArchived });
      const lines = projects.map(
        (p) =>
          `${p.key.padEnd(10)} ${p.name}  (status: ${p.status}${p.visibility ? `, ${p.visibility}` : ""}, icon: ${p.icon}, color: ${p.color}${
            p.archivedAt ? `, archived: ${p.archivedAt}` : ""
          })${p.description ? `\n${" ".repeat(11)}${p.description}` : ""}`
      );
      return {
        content: [{ type: "text", text: projects.length ? lines.join("\n") : "no projects" }]
      };
    }
  );

  // ----- 5. get_project -----

  server.registerTool(
    "get_project",
    {
      title: "Get Project",
      description:
        "Fetch a single project with its description. Accepts either the UUID or the human-readable key (e.g. 'BOT').",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      },
      inputSchema: {
        projectId: ProjectRef.optional(),
        key: ProjectKey.optional()
      }
    },
    async ({ projectId, key }) => {
      if (!projectId && !key) {
        return { isError: true, content: [{ type: "text", text: "pass projectId or key" }] };
      }
      try {
        const p = projectId
          ? await c.getProject(await resolveProjectRef(projectId))
          : await c.getProjectByKey(key!);
        return { content: [{ type: "text", text: JSON.stringify(p, null, 2) }] };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return { isError: true, content: [{ type: "text", text: `project not found: ${msg}` }] };
      }
    }
  );

  // ----- 6. create_project -----

  server.registerTool(
    "create_project",
    {
      title: "Create Project",
      description:
        "Create a new project. Call `list_projects` first to verify the project does not already exist or fit an existing bucket. Only create a new project when the work is large enough to deserve its own backlog.\n" +
        "\n" +
        "Conventions:\n" +
        "- `key`: short uppercase identifier, e.g. 'BOT', 'DOCS', 'OPS'. Unique across the workspace.\n" +
        "- `name`: human-readable.\n" +
        "- `status`: planned, active, watching, paused, or archived. Use archived for completed, canceled, or historical projects.\n" +
        "- `color`: hex like '#5e6ad2' (Linear blue) by default. Pick a color that contrasts with the existing palette.\n" +
        "- `icon`: lowercase kebab name from lucide-react (e.g. 'rocket', 'brain', 'package', 'archive').\n" +
        "- `description`: one line saying what the project is, e.g. 'Marketing site for the bakery, Next.js repo acme/site'. Agents use it to match work to the project. Conventions agents must follow go in pinned memories, not here.\n" +
        "- `visibility`: omit for private (only the person you work for sees it). Pass 'shared' only when they ask to share the project with everyone on the instance.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false
      },
      inputSchema: {
        key: ProjectKey,
        name: z.string().min(1).max(200),
        status: z.enum(PROJECT_STATUSES).default("active"),
        color: HexColor.default("#5e6ad2"),
        icon: IconName.default("circle"),
        description: z.string().max(300).default(""),
        visibility: z.enum(["private", "shared"]).optional()
      }
    },
    async ({ key, name, status, color, icon, description, visibility }) => {
      try {
        const existing = await c.getProjectByKey(key);
        return {
          content: [{ type: "text", text: `project ${existing.key} already exists` }]
        };
      } catch {
        // Not found → continue to create.
      }
      const p = await c.createProject({
        key,
        name,
        status,
        color,
        icon,
        description,
        ...(visibility ? { visibility } : {})
      });
      return {
        content: [
          {
            type: "text",
            text: `created project ${p.key} · ${p.name}${p.visibility ? ` · ${p.visibility}` : ""}`
          }
        ]
      };
    }
  );

  // ----- 7. update_project -----

  server.registerTool(
    "update_project",
    {
      title: "Update Project",
      description:
        "Update a project's status, name, description, color, icon, or visibility. Use status='archived' for completed, canceled, or historical projects. Only the project's owner can change `visibility` ('private' or 'shared'); change it only when asked.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false
      },
      inputSchema: {
        projectId: ProjectRef,
        name: z.string().min(1).max(200).optional(),
        status: z.enum(PROJECT_STATUSES).optional(),
        color: HexColor.optional(),
        icon: IconName.optional(),
        description: z.string().max(300).optional(),
        visibility: z.enum(["private", "shared"]).optional()
      }
    },
    async ({ projectId, ...fields }) => {
      const defined: Record<string, unknown> = Object.fromEntries(
        Object.entries(fields).filter(([, v]) => v !== undefined)
      );
      const p = await c.updateProject(await resolveProjectRef(projectId), defined);
      return {
        content: [
          {
            type: "text",
            text: `updated project ${p.key} · ${p.name} · ${p.status}${p.visibility ? ` · ${p.visibility}` : ""}${p.archivedAt ? " (archived)" : ""}`
          }
        ]
      };
    }
  );

  // ----- 8. get_entity -----

  server.registerTool(
    "get_entity",
    {
      title: "Get Entity",
      description: "Fetch a single task or note by its UUID, unique UUID prefix, or human-readable KEY-SEQ (e.g. BOT-55).",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      },
      inputSchema: { id: EntityRef }
    },
    async ({ id }) => {
      try {
        const resolvedId = await resolveEntityRef(c, id);
        const entity = await c.getEntity(resolvedId);
        const text = (await describeEntity(entity)) + (await childrenSection(entity.id));
        return { content: [{ type: "text", text }] };
      } catch {
        return { isError: true, content: [{ type: "text", text: `entity ${id} not found` }] };
      }
    }
  );

  // ----- 9. get_entity_by_key -----

  server.registerTool(
    "get_entity_by_key",
    {
      title: "Get Entity by Identifier",
      description:
        "Fetch a task or note by its human-readable identifier. Pass the whole identifier as `key`: \"DEMO-12\" — the form every doc, brief, and UI shows. The split `projectKey` + `sequenceId` form still works.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      },
      inputSchema: {
        key: z
          .string()
          .min(1)
          .max(40)
          .optional()
          .describe("Full identifier such as DEMO-12. Preferred form."),
        id: z
          .string()
          .min(1)
          .max(40)
          .optional()
          .describe("Alias of key, for callers that name every identifier id."),
        projectKey: z
          .string()
          .min(1)
          .max(40)
          .optional()
          .describe("Split form: project key alone (DEMO), paired with sequenceId."),
        sequenceId: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Split form: sequence number, paired with projectKey.")
      }
    },
    async ({ key, id, projectKey, sequenceId }) => {
      // Tolerate every spelling agents actually produce: key: "DEMO-12",
      // id: "DEMO-12", projectKey + sequenceId, and projectKey: "DEMO-12"
      // with the sequence already baked in.
      const ref = key ?? id ?? projectKey;
      if (!ref) {
        return {
          isError: true,
          content: [
            { type: "text", text: 'missing identifier: pass key: "DEMO-12" (or projectKey + sequenceId).' }
          ]
        };
      }
      const parsed =
        parseKeySeq(ref) ??
        (sequenceId !== undefined && /^[A-Za-z][A-Za-z0-9_]*$/.test(ref.trim())
          ? { projectKey: ref.trim().toUpperCase(), sequenceId }
          : null);
      if (!parsed) {
        return {
          isError: true,
          content: [
            { type: "text", text: `not an entity identifier: ${ref} — expected KEY-SEQ such as DEMO-12.` }
          ]
        };
      }
      try {
        const entity = await c.getEntityByKey(parsed.projectKey, parsed.sequenceId);
        const text = (await describeEntity(entity)) + (await childrenSection(entity.id));
        return { content: [{ type: "text", text }] };
      } catch {
        return {
          isError: true,
          content: [
            { type: "text", text: `entity ${parsed.projectKey}-${parsed.sequenceId} not found` }
          ]
        };
      }
    }
  );

  // ----- 10. create_task -----

  server.registerTool(
    "create_task",
    {
      title: "Create Task",
      description:
        "Create a task — a structured work item with status, optional due date, priority, and tags. Use this for anything with a state machine (open/in_progress/done). For conclusions to reuse (decisions, preferences, gotchas) call `remember`; for a record of progress on a task call `add_worklog`. Call it proactively — when the user asks for work that has no task yet, or a follow-up surfaces mid-task — without waiting to be asked.\n" +
        "\n" +
        "Conventions (follow strictly):\n" +
        "- `projectId`: required. Pass the project key (e.g. BOT); call `list_projects` first if you don't know it. If user-supplied context doesn't pin a project, ask before creating.\n" +
        "- `title`: an executable verb phrase, NOT a vague topic ('Fix DEMO-12 null-pointer' ✓, 'Process demo stuff' ✗). Max ~100 chars.\n" +
        "- `priority`: infer from urgency cues — ASAP/blocker -> urgent; this week -> high; soon -> medium; backlog -> low; otherwise none.\n" +
        "- `status`: defaults to 'open'. Use 'in_progress' only if work has actually started in this turn.\n" +
        "- `dueAt`: include when the user mentions a date. Use an ISO datetime in UTC.\n" +
        "- `tags`: 2-4 short lowercase kebab-case tokens. Re-use existing tags when possible — search first if unsure.\n" +
        "- `parentId`: include when this task is a follow-up under another task or note.\n" +
        "- `recurrence`: only when the user asks for a repeating task and states the cadence. Needs `dueAt`, which is the first occurrence.\n" +
        "- `assignee`: omit it. The task then belongs to the person you work for. Pass a member's name or email only when they ask to give the task to someone else, or 'none' to leave it unassigned.\n" +
        "\n" +
        "Scope — keep tasks small:\n" +
        "- One task = one focused work session (roughly ≤1 hour). If the work spans multiple hours, days, or deliverables, propose a split into smaller executable tasks and get the user's agreement before creating anything.\n" +
        "- For a large goal, create a parent milestone task (no dueAt needed), then attach small executable subtasks via `parentId`.\n" +
        "- Heuristic: if the title needs 'and' to chain multiple verbs, it should be several tasks.\n" +
        "\n" +
        "When reporting a created task to the user, refer to it by its KEY-SEQ identifier (e.g. BOT-55), never the UUID.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      },
      inputSchema: {
        projectId: ProjectRef.optional(),
        title: z.string().min(1).max(500),
        body: z.string().default(""),
        tags: z.array(z.string()).default([]),
        status: z.enum(TASK_STATUSES).default("open"),
        parentId: EntityRef.optional().describe("Link this task under another entity. Accepts UUID, UUID prefix, or KEY-SEQ such as BOT-55."),
        actorKind: z.enum(ACTOR_KINDS).default("agent"),
        dueAt: z.string().datetime().optional().describe("ISO datetime."),
        priority: z.enum(PRIORITIES).default("none"),
        assignee: z
          .string()
          .max(320)
          .optional()
          .describe("'me' (default), 'none', or another member's name or email."),
        completedAt: z
          .string()
          .datetime()
          .optional()
          .describe(
            "Only with status 'done': when the work was actually finished (ISO datetime). Use to backdate completions, e.g. the user says they finished it yesterday. Defaults to now."
          ),
        recurrence: RecurrenceSpec.optional().describe("Make the task repeat."),
        idempotencyKey: z.string().min(1).max(200).optional()
      }
    },
    async (input) => {
      try {
        if (input.recurrence && !input.dueAt) {
          throw new ToolInputError("a repeating task needs `dueAt`: it is the first occurrence.");
        }
        if (input.recurrence && (input.status === "done" || input.status === "rejected")) {
          throw new ToolInputError("a task created as done or cancelled cannot repeat.");
        }
        const resolvedParentId = input.parentId
          ? await resolveEntityRef(c, input.parentId)
          : null;
        const entity = await c.createTask({
          projectId: await projectIdOf(input.projectId),
          title: input.title,
          body: input.body,
          tags: input.tags,
          status: input.status,
          parentId: resolvedParentId,
          actorKind: input.actorKind,
          dueAt: input.dueAt ?? null,
          priority: input.priority,
          completedAt: input.completedAt ?? null,
          ...(input.assignee ? { assignee: input.assignee } : {}),
          idempotencyKey: input.idempotencyKey
        });
        const text = `created task ${await summarize(entity)}`;
        if (!input.recurrence) return { content: [{ type: "text", text }] };
        try {
          const rule = await c.configureRecurrence(entity.id, input.recurrence);
          return { content: [{ type: "text", text: `${text}\n${recurrenceLine(rule)}` }] };
        } catch (err: unknown) {
          const failure = formatToolError(err);
          failure.content[0]!.text =
            `${text}\nThe task exists but does not repeat: ${failure.content[0]!.text}\n` +
            "Set the schedule with update_entity (`recurrence`) instead of creating the task again.";
          return failure;
        }
      } catch (err: unknown) {
        return formatToolError(err);
      }
    }
  );

  // ----- 11. remember (= create_note) -----

  server.registerTool(
    "remember",
    {
      title: "Remember (Store Memory)",
      description:
        "Store a memory: a conclusion you would apply again — a rule, a decision and its reason, a user preference, a gotcha, a convention. Project-level or wider. A record of what happened on a task (done / next / blocked) goes to `add_worklog` instead.\n" +
        "\n" +
        "Conventions:\n" +
        "- `body`: the fact, with the WHY. Markdown OK. `title` only when the body is long-form.\n" +
        "- `tags`: 2-4 short lowercase kebab-case tokens; re-use existing ones.\n" +
        "- `projectId`: the project the memory is about. Omit it only when you pass `parentId` (the memory then takes that task's project) or when the memory applies to every project, such as a preference of the user. If no project fits, ask the user instead of leaving it out.\n" +
        "- `parentId`: the task this memory came out of, if any. It records the source and shows the memory on that task; the memory still applies beyond it.\n" +
        "- `pinned=true`: ONLY for must-read context (deploy steps, hidden gotchas, conventions). Pinned memories appear in every opening_brief.\n" +
        "- `supersedes`: the id of an outdated memory this one replaces. The old one is downweighted in search but stays readable.\n" +
        "\n" +
        "If the result lists similar existing memories, supersede or update one of them instead of keeping duplicates.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      },
      inputSchema: {
        projectId: ProjectRef.optional(),
        title: z.string().max(500).optional().describe("Optional; first body line is used as fallback."),
        body: z.string().default(""),
        tags: z.array(z.string()).default([]),
        parentId: EntityRef.optional().describe("Source task this memory came out of. Accepts UUID, UUID prefix, or KEY-SEQ such as BOT-55."),
        actorKind: z.enum(ACTOR_KINDS).default("agent"),
        pinned: z.boolean().default(false).describe("Pin to project opening brief (must-read context)."),
        supersedes: EntityRef.optional().describe("Existing memory this one replaces. Accepts UUID, UUID prefix, or KEY-SEQ such as BOT-55. The old memory is downweighted in search."),
        idempotencyKey: z.string().min(1).max(200).optional()
      }
    },
    async (input) => {
      try {
        const resolvedParentId = input.parentId
          ? await resolveEntityRef(c, input.parentId)
          : null;
        const resolvedSupersedes = input.supersedes
          ? await resolveEntityRef(c, input.supersedes)
          : null;
        const entity = await c.remember({
          projectId: await projectIdOf(input.projectId),
          title: input.title ?? null,
          body: input.body,
          tags: input.tags,
          parentId: resolvedParentId,
          actorKind: input.actorKind,
          pinned: input.pinned,
          supersedes: resolvedSupersedes,
          idempotencyKey: input.idempotencyKey
        });
        let text = `remembered ${await summarize(entity)}`;
        if (resolvedSupersedes) {
          const labels = await refLabelsFor([resolvedSupersedes]);
          text += `\nsupersedes: ${labels.get(resolvedSupersedes) ?? input.supersedes}`;
        }
        const similar = entity.similar ?? [];
        if (similar.length > 0) {
          const lines = (await summarizeAll(similar)).map((line) => `- ${line}`);
          text +=
            `\n\nsimilar existing memories (possible duplicates):\n${lines.join("\n")}\n` +
            `If one covers the same fact, run link(fromId=${await refLabel(entity)}, toId=<its reference>, kind='supersedes') or update the existing memory instead of keeping both.`;
        }
        return { content: [{ type: "text", text }] };
      } catch (err: unknown) {
        return formatToolError(err);
      }
    }
  );

  // ----- 12. update_entity -----

  server.registerTool(
    "update_entity",
    {
      title: "Update Entity",
      description:
        "Update fields on an existing task or note. Pass ONLY the fields you want to change — omitted fields are left untouched.\n" +
        "\n" +
        "Common transitions:\n" +
        "- task completion: `status='done'`. Add a closing `add_worklog` entry summarizing what was done.\n" +
        "- task cancellation / give up: `status='rejected'` (the stored value for a cancelled task; call it cancelled when reporting to the user).\n" +
        "- start work: `status='in_progress'` ONLY when work actually begins in this turn (not just on every mention).\n" +
        "- move between projects: pass `projectId` (or `null` to move to workspace scope). The entity gets a new KEY-SEQ in the target project; use the new one afterwards.\n" +
        "- re-parent: pass `parentId` (or `null` to detach).\n" +
        "- pin/unpin: `pinned: true/false`. Pinned notes drive opening_brief — use sparingly.\n" +
        "- assign a task: `assignee` = 'me', 'none', or another member's name or email. Only when asked; the person must be able to see the task's project.\n" +
        "- title=null clears the title (notes only).\n" +
        "- fix completion time: `completedAt` overrides the automatic stamp on a done task (e.g. the user actually finished it yesterday). Combine with `status='done'` in the same call to complete-and-backdate at once.\n" +
        "- repeat: `recurrence` makes a dated task repeat, or changes the schedule of a repeating one from its current occurrence on (earlier occurrences are kept). `recurrence: null` stops the series. Only when the user asks.",
      // An update overwrites fields, but the title, body and tags it replaces are
      // kept as a revision, so nothing is lost. Marked destructive, a client that
      // asks before every destructive call (Codex) asks on each status change and
      // refuses them all when it runs headless.
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false
      },
      inputSchema: {
        id: EntityRef,
        projectId: ProjectRef.nullable()
          .optional()
          .describe("Move to a project (key such as BOT, or its UUID), or pass null for workspace scope."),
        title: z
          .string()
          .max(500)
          .nullable()
          .optional()
          .describe("Pass null to clear the title (notes only)."),
        body: z.string().optional().describe("Replace the entire body. Mutually exclusive with bodyAppend."),
        bodyAppend: z
          .string()
          .optional()
          .describe(
            "Atomically append text to the existing body, separated by a blank line when the current body is non-empty. Mutually exclusive with body."
          ),
        tags: z.array(z.string()).optional(),
        status: z.enum(TASK_STATUSES).optional(),
        parentId: EntityRef.nullable().optional().describe("Re-link or unlink (null) parent. Accepts UUID, UUID prefix, or KEY-SEQ such as BOT-55."),
        dueAt: z.string().datetime().nullable().optional().describe("ISO datetime or null to clear."),
        priority: z.enum(PRIORITIES).optional(),
        pinned: z.boolean().optional().describe("Pin or unpin from project opening brief."),
        assignee: z
          .string()
          .max(320)
          .optional()
          .describe("Tasks only: 'me', 'none', or another member's name or email."),
        completedAt: z
          .string()
          .datetime()
          .nullable()
          .optional()
          .describe(
            "Override the completion timestamp of a done task (ISO datetime), e.g. to backdate when the work actually finished; null clears it. Only valid when the task is done (or becomes done in this call)."
          ),
        recurrenceScope: z
          .enum(["this", "future"])
          .optional()
          .describe(
            "For recurring task occurrences: 'this' applies the edit to this occurrence only (does not propagate to future); 'future' (default) propagates the edit to future occurrences."
          ),
        recurrence: RecurrenceSpec.nullable().optional().describe("Set or change the repeat schedule; null stops it.")
      }
    },
    async ({ id, parentId, recurrence, ...fields }) => {
      try {
        const resolvedId = await resolveEntityRef(c, id);
        const resolvedParentId =
          parentId === null ? null : parentId !== undefined ? await resolveEntityRef(c, parentId) : undefined;
        const defined: Record<string, unknown> = Object.fromEntries(
          Object.entries(fields).filter(([, v]) => v !== undefined)
        );
        if (typeof defined.projectId === "string") defined.projectId = await resolveProjectRef(defined.projectId);
        if (resolvedParentId !== undefined) defined.parentId = resolvedParentId;
        const before = defined.projectId !== undefined ? await c.getEntity(resolvedId) : null;
        const onlyRecurrence = recurrence !== undefined && Object.keys(defined).length === 0;
        const updated = onlyRecurrence ? await c.getEntity(resolvedId) : await c.updateEntity(resolvedId, defined);
        let text = `updated ${await summarize(updated)}`;
        if (recurrence !== undefined) {
          text += `\n${recurrence === null ? await stopRecurrence(resolvedId) : await setRecurrence(resolvedId, recurrence)}`;
        }
        if (before && before.projectId !== updated.projectId) {
          const keys = await projectKeysFor([before, updated]);
          const label = (e: EntityDTO) =>
            entityRefLabel(e, e.projectId ? (keys.get(e.projectId) ?? null) : null);
          text += `\nmoved ${label(before)} → ${label(updated)}; the old reference no longer resolves.`;
        }
        // Closing a milestone parent with open children is usually a mistake —
        // warn (don't block) so the agent can double-check with the user.
        if (defined.status === "done" && updated.kind === "task") {
          const children = await c.listChildren(updated.id).catch(() => [] as EntityDTO[]);
          const openKids = children.filter(
            (ch) => ch.kind === "task" && ch.status !== "done" && ch.status !== "rejected"
          );
          if (openKids.length) {
            const lines = await summarizeAll(openKids);
            text +=
              `\n\nWarning: this task still has ${openKids.length} unfinished child task(s):\n` +
              lines.map((s) => `- ${s}`).join("\n");
          }
          const keys = await projectKeysFor([updated]);
          const ref = entityRefLabel(updated, updated.projectId ? (keys.get(updated.projectId) ?? null) : null);
          text += `\n\n${taskNudgeAfterDone(ref)}`;
        }
        return { content: [{ type: "text", text }] };
      } catch (err: unknown) {
        return formatToolError(err);
      }
    }
  );

  server.registerTool(
    "add_worklog",
    {
      title: "Add Worklog Entry",
      description:
        "Append a worklog entry to a task: what was done, what's next, what's blocking. Write one when pausing or finishing work — the opening brief shows the latest entry per in_progress task, so this is how the next session resumes. A conclusion drawn from the work (a rule, decision, or gotcha to apply next time) goes to `remember` instead.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false
      },
      inputSchema: {
        id: TargetEntityRef,
        entityId: TargetEntityAlias,
        parentId: TargetEntityAlias,
        body: z.string().min(1).describe("The worklog entry text. Markdown allowed."),
        actorKind: z.enum(ACTOR_KINDS).default("agent"),
        idempotencyKey: z.string().min(1).max(200).optional()
      }
    },
    async ({ body, actorKind, idempotencyKey, ...target }) => {
      try {
        const ref = pickEntityRef(target);
        const resolvedId = await resolveEntityRef(c, ref);
        const entry = await c.addWorklogEntry(resolvedId, { body, actorKind, idempotencyKey });
        let text = `added worklog entry ${entry.id.slice(0, 8)} on ${ref}`;
        if (mentionsRemainingWork(body, ref)) text += `\n\n${taskNudgeAfterWorklog(ref)}`;
        return { content: [{ type: "text", text }] };
      } catch (err: unknown) {
        return formatToolError(err);
      }
    }
  );

  server.registerTool(
    "list_worklog",
    {
      title: "List Worklog",
      description:
        "List the worklog entries on a task or note, oldest first. Read this when resuming an in_progress task to see what previous sessions did.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      },
      inputSchema: {
        id: TargetEntityRef,
        entityId: TargetEntityAlias,
        parentId: TargetEntityAlias
      }
    },
    async (target) => {
      try {
        const resolvedId = await resolveEntityRef(c, pickEntityRef(target));
        const rows = await c.listWorklog(resolvedId);
        if (rows.length === 0) {
          return { content: [{ type: "text", text: "no worklog entries" }] };
        }
        const lines = rows.map((r) => {
          const when = (r.createdAt ?? "").slice(0, 16).replace("T", " ");
          const who = r.actor?.label ?? r.actorKind;
          return `[${when} · ${who}]\n${r.body}`;
        });
        return { content: [{ type: "text", text: lines.join("\n\n---\n\n") }] };
      } catch (err: unknown) {
        return formatToolError(err);
      }
    }
  );

  server.registerTool(
    "submit_feedback",
    {
      title: "Submit Feedback",
      description:
        "File product feedback about botnote ITSELF — not about the user's projects. Use it when botnote misbehaves (bug), lacks a capability you needed (feature), makes a workflow awkward (friction), or you see how it could serve agents better (idea). This feeds botnote's own iteration backlog.\n" +
        "\n" +
        "Conventions:\n" +
        "- `title`: one concrete, actionable sentence (e.g. \"search ignores KEY-SEQ refs in queries\").\n" +
        "- `body`: what you tried, what happened, what you expected. Include the exact tool call when reporting a bug.\n" +
        "- `tool`: the tool or surface involved (e.g. \"search\", \"opening_brief\", \"web-ui\").\n" +
        "- `projectId`: the project you were working in when it surfaced, if any.\n" +
        "Check list_feedback first if you suspect it is already known; do not re-file duplicates.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      },
      inputSchema: {
        category: z.enum(FEEDBACK_CATEGORIES),
        title: z.string().min(1).max(500),
        body: z.string().default(""),
        projectId: ProjectRef.optional(),
        tool: z.string().max(100).optional(),
        actorKind: z.enum(ACTOR_KINDS).default("agent"),
        idempotencyKey: z.string().min(1).max(200).optional()
      }
    },
    async (input) => {
      try {
        const entity = await c.submitFeedback({
          category: input.category,
          title: input.title,
          body: input.body,
          projectId: await projectIdOf(input.projectId),
          tool: input.tool ?? null,
          actorKind: input.actorKind,
          idempotencyKey: input.idempotencyKey
        });
        return {
          content: [
            {
              type: "text",
              text: `feedback filed (${input.category}): ${await summarize(entity)}`
            }
          ]
        };
      } catch (err: unknown) {
        return formatToolError(err);
      }
    }
  );

  server.registerTool(
    "list_feedback",
    {
      title: "List Feedback",
      description:
        "List filed botnote product feedback for triage, newest first. Filter by category (bug/feature/friction/idea) and status (open/in_progress/done/rejected). Check this before submit_feedback to avoid duplicates; use update_entity to change a feedback item's status when triaging.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      },
      inputSchema: {
        category: z.enum(FEEDBACK_CATEGORIES).optional(),
        status: z.enum(["open", "in_progress", "done", "rejected"]).optional(),
        limit: z.number().int().min(1).max(100).default(20)
      }
    },
    async (input) => {
      try {
        const rows = await c.listFeedback({
          category: input.category,
          status: input.status,
          limit: input.limit
        });
        if (rows.length === 0) {
          return { content: [{ type: "text", text: "no feedback found" }] };
        }
        const keys = await projectKeysFor(rows);
        const lines = rows.map((r) => {
          const category = (r.metadata as { category?: string }).category ?? "?";
          const tool = (r.metadata as { tool?: string }).tool;
          const when = (r.createdAt ?? "").slice(0, 10);
          const ref = entityRefLabel(r, r.projectId ? (keys.get(r.projectId) ?? null) : null);
          return `- ${ref} [${category}${tool ? ` · ${tool}` : ""}] ${r.title} (${r.status}, ${when})`;
        });
        return { content: [{ type: "text", text: lines.join("\n") }] };
      } catch (err: unknown) {
        return formatToolError(err);
      }
    }
  );

  // ----- 13. recurrence -----

  server.registerTool(
    "skip_occurrence",
    {
      title: "Skip Recurring Occurrence",
      description:
        "Skip the current occurrence of a repeating task without marking it done; the series moves on to the next one. To set, change or stop the schedule, pass `recurrence` to `update_entity`.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false
      },
      inputSchema: {
        taskId: EntityRef.describe("Task UUID, unique UUID prefix, or KEY-SEQ such as BOT-55."),
        reason: z.string().max(500).optional()
      }
    },
    async ({ taskId, reason }) => {
      try {
        const resolvedTaskId = await resolveEntityRef(c, taskId);
        const result = await c.skipOccurrence(resolvedTaskId, { reason, actorKind: "agent" });
        return {
          content: [
            {
              type: "text",
              text: `skipped ${await summarize(result.skipped)}\nnext: ${
                result.next
                  ? await summarize(result.next)
                  : result.rule.enabled && result.rule.nextOccurrenceAt
                    ? `${result.rule.nextOccurrenceAt} (created when it comes due)`
                    : "-"
              }`
            }
          ]
        };
      } catch (err: unknown) {
        return formatToolError(err);
      }
    }
  );

  // ----- 14. related -----

  server.registerTool(
    "related",
    {
      title: "Related Entities",
      description:
        "List entities whose parent_id is the given id or unique UUID prefix. Use this after opening a task to surface the relevant notes/context.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      },
      inputSchema: { id: EntityRef }
    },
    async ({ id }) => {
      const resolvedId = await resolveEntityRef(c, id);
      const rows = await c.listRelated(resolvedId);
      const summaries = await summarizeAll(rows);
      return {
        content: [
          {
            type: "text",
            text: rows.length
              ? summaries.map((s) => `- ${s}`).join("\n")
              : "no related entities"
          }
        ]
      };
    }
  );

  // ----- 15. link -----

  server.registerTool(
    "link",
    {
      title: "Link Entities",
      description:
        "Create a typed edge between two entities. `blocks` = source blocks target, `references` = source references target (citation/see-also), `parent_of` = source is the parent (e.g. task is parent of a sub-note), `supersedes` = source replaces target (the outdated entity is downweighted in search but stays readable).",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      },
      inputSchema: {
        fromId: EntityRef.describe("Source entity: UUID, UUID prefix, or KEY-SEQ such as BOT-55."),
        toId: EntityRef.describe("Target entity: UUID, UUID prefix, or KEY-SEQ such as BOT-55."),
        kind: z.enum(EDGE_KINDS)
      }
    },
    async ({ fromId, toId, kind }) => {
      try {
        const resolvedFromId = await resolveEntityRef(c, fromId);
        const resolvedToId = await resolveEntityRef(c, toId);
        const result = await c.link(resolvedFromId, { toId: resolvedToId, kind: kind as LinkKind });
        return {
          content: [
            {
              type: "text",
              text: result.created
                ? `linked ${fromId} -[${kind}]-> ${toId}`
                : `link already exists`
            }
          ]
        };
      } catch (err: unknown) {
        return formatToolError(err);
      }
    }
  );

  // ----- 16. list_tasks -----

  server.registerTool(
    "list_tasks",
    {
      title: "List Tasks",
      description:
        "Return tasks split into Overdue / Scheduled / Backlog buckets for a given date range. By default only the tasks of the person you work for, plus unassigned ones; pass assignee='everyone' to include other members' tasks in shared projects. Scheduled includes tasks whose display date falls in [from, to). Overdue is unfinished work before the range start (or before now when from is omitted). Backlog is undated tasks (when includeBacklog is true). Cancelled (status `rejected`) and archived tasks never appear in any bucket — use the project views to inspect cancelled work.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      },
      inputSchema: {
        projectId: ProjectRef.optional().describe("Scope to a single project: key such as BOT, or its UUID."),
        projectIds: z.array(ProjectRef).optional().describe("Scope to several projects: keys or UUIDs."),
        from: z.string().datetime().optional().describe("Range start (ISO datetime, inclusive)."),
        to: z.string().datetime().optional().describe("Range end (ISO datetime, exclusive)."),
        includeBacklog: z.boolean().default(true).describe("Include undated tasks."),
        includeDone: z.boolean().default(false).describe("Include completed tasks."),
        includeVirtualRecurrences: z.boolean().default(false).describe("Include ephemeral future ghost occurrences for recurring tasks."),
        assignee: z
          .string()
          .max(320)
          .default("mine")
          .describe("'mine' (yours plus unassigned), 'everyone', 'me', 'unassigned', or a member's name or email.")
      }
    },
    async ({ projectId, projectIds, from, to, includeBacklog, includeDone, includeVirtualRecurrences, assignee }) => {
      // Merge projectId into projectIds for the REST call
      const ids: string[] = [];
      for (const ref of [projectId, ...(projectIds ?? [])]) {
        if (ref) ids.push(await resolveProjectRef(ref));
      }

      const result = await c.tasksRange({
        from: from ?? null,
        to: to ?? null,
        projectIds: ids.length ? ids : null,
        includeBacklog,
        includeDone,
        includeVirtualRecurrences,
        ...(assignee === "everyone" ? {} : { assignee })
      });

      const lines: string[] = [];

      const buckets: Array<[string, EntityDTO[]]> = [
        ["## Overdue", result.overdue.map(serializeEntity)],
        ["## Scheduled", result.scheduled.map(serializeEntity)],
        ["## Backlog", result.backlog.map(serializeEntity)]
      ];
      for (const [header, rows] of buckets) {
        if (!rows.length) continue;
        lines.push(header);
        for (const s of await summarizeAll(rows)) lines.push(`- ${s}`);
      }

      if (result.virtualOccurrences.length) {
        lines.push("## Virtual Occurrences (upcoming, not yet materialized)");
        for (const v of result.virtualOccurrences as VirtualOccurrenceDTO[]) {
          lines.push(`- ${v.title ?? "(untitled)"} · ${v.dueAt.slice(0, 10)} [virtual]`);
        }
      }

      const text = lines.length
        ? lines.join("\n")
        : "no tasks";

      return { content: [{ type: "text", text }] };
    }
  );

  // ----- 17. list_tags -----

  server.registerTool(
    "list_tags",
    {
      title: "List Tags",
      description:
        "Return distinct tags across all entities, ordered by usage count (most-used first). Optionally scope to a single project. Useful for discovering existing tag vocabulary before creating tasks or notes.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      },
      inputSchema: {
        projectId: ProjectRef.optional().describe("Scope to a single project: key such as BOT, or its UUID.")
      }
    },
    async ({ projectId }) => {
      const tags = await c.listTags(await projectIdOf(projectId));
      const text = tags.length
        ? tags.map((t) => `${t.tag} (${t.count})`).join("\n")
        : "no tags";
      return { content: [{ type: "text", text }] };
    }
  );

  // ----- 18. get_links -----

  server.registerTool(
    "get_links",
    {
      title: "Get Links",
      description:
        "Read typed graph edges for an entity. direction='outgoing' returns edges where the entity is the source; direction='incoming' returns edges where the entity is the target; direction='both' (default) returns all. Filter by kind when you only need a specific edge type (blocks, references, or parent_of).",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      },
      inputSchema: {
        id: EntityRef,
        kind: z.enum(EDGE_KINDS).optional().describe("Edge type filter: blocks, references, parent_of, or supersedes."),
        direction: z.enum(["outgoing", "incoming", "both"]).default("both").describe("Edge direction relative to the given entity.")
      }
    },
    async ({ id, kind, direction }) => {
      const resolvedId = await resolveEntityRef(c, id);
      const links = await c.getLinks(resolvedId, { kind: kind ?? null, direction });
      const summaries = await summarizeAll(links.map((l) => serializeEntity(l.entity)));
      const text = links.length
        ? links
            .map((l, i) => `- [${l.kind} ▸ ${l.direction}] ${summaries[i]}`)
            .join("\n")
        : "no links";
      return { content: [{ type: "text", text }] };
    }
  );

  // ----- 19. update_entities (batch) -----

  const UpdateEntityItem = z.object({
    id: EntityRef,
    projectId: ProjectRef.nullable()
      .optional()
      .describe("Move to a project (key such as BOT, or its UUID), or pass null for workspace scope."),
    title: z.string().max(500).nullable().optional().describe("Pass null to clear the title (notes only)."),
    body: z.string().optional().describe("Replace the entire body. Mutually exclusive with bodyAppend."),
    bodyAppend: z.string().optional().describe("Atomically append text to the body. Mutually exclusive with body."),
    tags: z.array(z.string()).optional(),
    status: z.enum(TASK_STATUSES).optional(),
    parentId: EntityRef.nullable().optional().describe("Re-link or unlink (null) parent."),
    dueAt: z.string().datetime().nullable().optional().describe("ISO datetime or null to clear."),
    priority: z.enum(PRIORITIES).optional(),
    pinned: z.boolean().optional(),
    assignee: z.string().max(320).optional(),
    completedAt: z
      .string()
      .datetime()
      .nullable()
      .optional()
      .describe("Override the completion timestamp of a done task; null clears it."),
    recurrenceScope: z.enum(["this", "future"]).optional()
  });

  const EntityRefs = z
    .array(EntityRef)
    .min(1)
    .max(50)
    .describe("1-50 references: KEY-SEQ such as BOT-55, UUID, or UUID prefix.");

  /** Runs `act` on each reference on its own, so one bad reference does not
   *  hold up the rest, and reports every outcome plus a tally. */
  async function eachEntity(
    ids: string[],
    act: (entity: EntityDTO) => Promise<string>
  ): Promise<{ content: Array<{ type: "text"; text: string }> }> {
    const lines: string[] = [];
    let failed = 0;
    for (const ref of ids) {
      try {
        lines.push(`✓ ${await act(await c.getEntity(await resolveEntityRef(c, ref)))}`);
      } catch (err: unknown) {
        failed++;
        const notFound = err instanceof BotnoteHttpError && err.status === 404;
        lines.push(`✗ ${ref}: ${notFound ? "not found" : err instanceof Error ? err.message : String(err)}`);
      }
    }
    lines.push(`\n${ids.length - failed} ok, ${failed} failed`);
    return { content: [{ type: "text", text: lines.join("\n") }] };
  }

  server.registerTool(
    "delete_entities",
    {
      title: "Delete Entities",
      description:
        "Move tasks or notes to the trash. Only when the user asks to delete, and after showing them the list of what will go; to end a task without deleting it, set its status to done or rejected. `restore_entities` brings trashed items back until the daemon empties the trash (30 days by default).",
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false
      },
      inputSchema: { ids: EntityRefs }
    },
    ({ ids }) =>
      eachEntity(ids, async (entity) => {
        const summary = await summarize(entity);
        if (entity.deletedAt) return `already in trash: ${summary}`;
        await c.deleteEntity(entity.id);
        return `trashed ${summary}`;
      })
  );

  server.registerTool(
    "restore_entities",
    {
      title: "Restore Entities",
      description: "Bring tasks or notes back from the trash, under the references they had before.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      },
      inputSchema: { ids: EntityRefs }
    },
    ({ ids }) =>
      eachEntity(ids, async (entity) => {
        if (!entity.deletedAt) return `not in trash: ${await summarize(entity)}`;
        return `restored ${await summarize(await c.restoreEntity(entity.id))}`;
      })
  );

  server.registerTool(
    "update_entities",
    {
      title: "Batch Update Entities",
      description:
        "Apply per-item patches to multiple tasks or notes in a single call. Each item specifies an entity ref (UUID, UUID prefix, or KEY-SEQ like BOT-55) and the fields to change — same as update_entity. A per-item failure does NOT abort the rest; partial success is reported. Returns one line per item plus a final tally.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false
      },
      inputSchema: {
        items: z
          .array(UpdateEntityItem)
          .min(1)
          .max(50)
          .describe("List of entities to update (1–50 items).")
      }
    },
    async ({ items }) => {
      try {
        const lines: string[] = [];
        let okCount = 0;
        let failCount = 0;

        for (const item of items) {
          const { id, parentId, ...fields } = item;
          try {
            const resolvedId = await resolveEntityRef(c, id);
            const resolvedParentId =
              parentId === null ? null : parentId !== undefined ? await resolveEntityRef(c, parentId) : undefined;
            const defined: Record<string, unknown> = Object.fromEntries(
              Object.entries(fields).filter(([, v]) => v !== undefined)
            );
            if (typeof defined.projectId === "string") defined.projectId = await resolveProjectRef(defined.projectId);
            if (resolvedParentId !== undefined) defined.parentId = resolvedParentId;
            const updated = await c.updateEntity(resolvedId, defined);
            lines.push(`✓ ${await summarize(updated)}`);
            okCount++;
          } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            lines.push(`✗ ${id}: ${msg}`);
            failCount++;
          }
        }

        lines.push(`\n${okCount} ok, ${failCount} failed`);
        return { content: [{ type: "text", text: lines.join("\n") }] };
      } catch (err: unknown) {
        return formatToolError(err);
      }
    }
  );

  // ----- 20. context -----

  server.registerTool(
    "context",
    {
      title: "Server Context",
      description:
        "Return the current server time, workspace timezone, botnote version, the member and token this session acts as, and project list. Call this tool first to resolve relative dates ('tomorrow', 'next Monday') and to pick the correct project key before creating tasks.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      },
      inputSchema: {}
    },
    async () => {
      const ctx = await c.getContext();
      const projectLines = ctx.projects.map(
        (p) => `  ${p.key} — ${p.name} [${p.status}]`
      );
      const text = [
        `now: ${ctx.now}`,
        `timezone: ${ctx.timezone}`,
        `version: ${ctx.version}`,
        ...(ctx.identityLine ? [`acting as: ${ctx.identityLine}`] : []),
        ...(ctx.contentLanguageRule ? [`content language: ${ctx.contentLanguageRule}`] : []),
        `projects:`,
        ...projectLines
      ].join("\n");
      return { content: [{ type: "text", text }] };
    }
  );

  // ----- OKR -----

  function defined(fields: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
  }

  server.registerTool(
    "get_okr",
    {
      title: "Get OKR",
      description:
        "Read one quarter's objectives and key results sorted by tier. Defaults to the current quarter.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      },
      inputSchema: {
        quarter: z.string().regex(QUARTER_RE).optional().describe("e.g. 2026Q4."),
        project: ProjectRef.optional(),
        includeClosed: z.boolean().default(true),
        includeDetails: z.boolean().default(false).describe("Include objective/KR body notes.")
      }
    },
    async ({ quarter, project, includeClosed, includeDetails }) => {
      try {
        const projectId = project ? await resolveProjectRef(project) : undefined;
        const view = await c.getOkr({ quarter, projectId, includeClosed });
        return { content: [{ type: "text", text: formatOkr(view, includeDetails) }] };
      } catch (err: unknown) {
        return formatToolError(err);
      }
    }
  );

  server.registerTool(
    "upsert_objective",
    {
      title: "Create or Update Objective",
      description:
        "Create a quarterly objective (omit id) or update one (pass id). Provide a reason when changing an objective.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false
      },
      inputSchema: {
        id: EntityRef.optional(),
        project: ProjectRef.optional().describe("Required on create."),
        quarter: z.string().regex(QUARTER_RE).optional(),
        title: z.string().trim().min(1).max(100).optional().describe("Single-line outcome (<=100 chars)."),
        body: z.string().trim().max(240).optional().describe("Optional scope notes (<=240 chars)."),
        tier: z.string().min(1).max(40).optional().describe("e.g. P0, P1, Side 1. Required on create."),
        tierRank: z.number().int().min(0).max(999).nullable().optional(),
        ownerId: z.guid().nullable().optional(),
        status: z.enum(TASK_STATUSES).optional(),
        reason: z.string().trim().min(1).max(240).optional(),
        actorKind: z.enum(ACTOR_KINDS).default("agent"),
        idempotencyKey: z.string().min(1).max(200).optional()
      }
    },
    async (input) => {
      try {
        if (input.id) {
          const id = await resolveEntityRef(c, input.id);
          const updated = await c.updateObjective(
            id,
            defined({
              title: input.title,
              body: input.body,
              tier: input.tier,
              tierRank: input.tierRank,
              ownerId: input.ownerId,
              status: input.status,
              reason: input.reason,
              actorKind: input.actorKind
            })
          );
          return { content: [{ type: "text", text: `updated ${await summarize(updated)}` }] };
        }
        if (!input.project || !input.title || !input.tier) {
          return {
            isError: true,
            content: [{ type: "text", text: "creating an objective needs project, title and tier" }]
          };
        }
        const projectId = await resolveProjectRef(input.project);
        const quarter = input.quarter ?? (await c.currentOkrPeriods()).quarter;
        const created = await c.createObjective(
          defined({
            projectId,
            quarter,
            title: input.title,
            body: input.body,
            tier: input.tier,
            tierRank: input.tierRank,
            ownerId: input.ownerId,
            actorKind: input.actorKind,
            idempotencyKey: input.idempotencyKey
          })
        );
        return {
          content: [{ type: "text", text: `created ${await summarize(created)} for ${quarter}` }]
        };
      } catch (err: unknown) {
        return formatToolError(err);
      }
    }
  );

  server.registerTool(
    "upsert_key_result",
    {
      title: "Create or Update Key Result",
      description:
        "Create a monthly key result under an objective (omit id) or update one (pass id). Plan edits require a reason; put linked task IDs in refs, not title.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false
      },
      inputSchema: {
        id: EntityRef.optional(),
        objectiveId: EntityRef.optional().describe("Required on create."),
        title: z.string().trim().min(1).max(100).optional().describe("Single-line outcome (<=100 chars, no task IDs)."),
        body: z.string().trim().max(160).optional().describe("Optional criteria (<=160 chars)."),
        month: z.string().regex(MONTH_RE).optional().describe("YYYY-MM inside the objective's quarter."),
        dueAt: z.string().datetime().nullable().optional(),
        refs: z.array(EntityRef).max(10).optional().describe("Linked task/note IDs, e.g. BOT-42."),
        status: z.enum(TASK_STATUSES).optional(),
        score: z.number().int().min(0).max(100).optional().describe("Create only (0-100%)."),
        reason: z.string().trim().min(1).max(240).optional(),
        actorKind: z.enum(ACTOR_KINDS).default("agent"),
        idempotencyKey: z.string().min(1).max(200).optional()
      }
    },
    async (input) => {
      try {
        let refIds: string[] | undefined;
        if (input.refs !== undefined) {
          refIds = [];
          for (const ref of input.refs) refIds.push(await resolveEntityRef(c, ref));
        }
        if (input.id) {
          const id = await resolveEntityRef(c, input.id);
          const updated = await c.updateKeyResult(
            id,
            defined({
              title: input.title,
              body: input.body,
              month: input.month,
              dueAt: input.dueAt,
              refIds,
              status: input.status,
              reason: input.reason,
              actorKind: input.actorKind
            })
          );
          return { content: [{ type: "text", text: `updated ${await summarize(updated)}` }] };
        }
        if (!input.objectiveId || !input.title) {
          return {
            isError: true,
            content: [{ type: "text", text: "creating a key result needs objectiveId and title" }]
          };
        }
        const objectiveId = await resolveEntityRef(c, input.objectiveId);
        const month = input.month ?? (await c.currentOkrPeriods()).month;
        const created = await c.createKeyResult(
          defined({
            objectiveId,
            title: input.title,
            body: input.body,
            month,
            dueAt: input.dueAt,
            refIds,
            score: input.score,
            actorKind: input.actorKind,
            idempotencyKey: input.idempotencyKey
          })
        );
        return {
          content: [{ type: "text", text: `created ${await summarize(created)} for ${month}` }]
        };
      } catch (err: unknown) {
        return formatToolError(err);
      }
    }
  );

  server.registerTool(
    "score_key_result",
    {
      title: "Score Key Result",
      description:
        "Score a key result from 0 to 100% (70%+ is on target; null clears it) and record a short note in its change log.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false
      },
      inputSchema: {
        id: EntityRef,
        score: z.number().int().min(0).max(100).nullable().describe("Whole percentage 0-100, or null to clear."),
        note: z.string().trim().max(160).optional().describe("Short rationale (<=160 chars)."),
        actorKind: z.enum(ACTOR_KINDS).default("agent")
      }
    },
    async ({ id, score, note, actorKind }) => {
      try {
        const resolved = await resolveEntityRef(c, id);
        const updated = await c.scoreKeyResult(resolved, { score, note, actorKind });
        return {
          content: [{ type: "text", text: `scored ${await summarize(updated)}: ${score === null ? "cleared" : `${score}%`}` }]
        };
      } catch (err: unknown) {
        return formatToolError(err);
      }
    }
  );

  server.registerTool(
    "record_review",
    {
      title: "Record OKR Review",
      description:
        "Record a structured weekly review or monthly check (replaces same period). Uses concise fields (total <=1000 chars); store long analysis in a linked note.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false
      },
      inputSchema: {
        type: z.enum(["weekly", "monthly"]),
        period: z.string().max(20).optional().describe("2026-W44 or 2026-11."),
        outcomePeriod: z.string().max(20).optional().describe("Reviewed period (defaults to previous week / current month)."),
        summary: z.string().trim().max(140).optional().describe("One-line headline (<=140 chars)."),
        outcomes: z
          .array(
            z.object({
              title: z.string().trim().min(1).max(80),
              status: z.enum(["hit", "partial", "missed"]),
              note: z.string().trim().max(120).optional(),
              refs: z.array(EntityRef).max(10).default([])
            })
          )
          .max(5)
          .default([]),
        top5: z
          .array(
            z.object({
              title: z.string().trim().min(1).max(80),
              refs: z.array(EntityRef).max(10).default([])
            })
          )
          .max(5)
          .default([])
          .describe("Weekly only."),
        blockers: z.array(z.string().trim().min(1).max(100)).max(3).default([]),
        decisions: z.array(z.string().trim().min(1).max(100)).max(3).default([]),
        actorKind: z.enum(ACTOR_KINDS).default("agent"),
        idempotencyKey: z.string().min(1).max(200).optional()
      }
    },
    async ({ type, period, outcomePeriod, summary, outcomes, top5, blockers, decisions, actorKind, idempotencyKey }) => {
      try {
        let resolvedPeriod = period;
        if (!resolvedPeriod) {
          const current = await c.currentOkrPeriods();
          resolvedPeriod = type === "weekly" ? current.week : current.month;
        }
        const resolvedTop5 = [];
        for (const item of top5) {
          const refIds = [];
          for (const ref of item.refs) refIds.push(await resolveEntityRef(c, ref));
          resolvedTop5.push({ title: item.title, refIds });
        }
        const resolvedOutcomes = [];
        for (const item of outcomes) {
          const refIds = [];
          for (const ref of item.refs) refIds.push(await resolveEntityRef(c, ref));
          resolvedOutcomes.push({
            title: item.title,
            status: item.status,
            ...(item.note ? { note: item.note } : {}),
            refIds
          });
        }
        const review = await c.recordReview(
          defined({
            type,
            period: resolvedPeriod,
            outcomePeriod,
            summary,
            outcomes: resolvedOutcomes,
            top5: resolvedTop5,
            blockers,
            decisions,
            actorKind,
            idempotencyKey
          })
        );
        return { content: [{ type: "text", text: `recorded ${review.title} (${await refLabel(review)})` }] };
      } catch (err: unknown) {
        return formatToolError(err);
      }
    }
  );

  server.registerTool(
    "list_reviews",
    {
      title: "List OKR Reviews",
      description:
        "List recent weekly reviews and monthly checks, newest first. Filter by quarter or type.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      },
      inputSchema: {
        quarter: z.string().regex(QUARTER_RE).optional(),
        type: z.enum(["weekly", "monthly"]).optional(),
        limit: z.number().int().min(1).max(50).default(5)
      }
    },
    async ({ quarter, type, limit }) => {
      try {
        const reviews = await c.listReviews({ quarter, type, limit });
        const refIds = reviews.flatMap((r) => {
          const meta = r.metadata as ReviewMetaDTO;
          return [
            ...(meta.top5 ?? []).flatMap((t) => t.refIds ?? []),
            ...(meta.outcomes ?? []).flatMap((o) => o.refIds ?? [])
          ];
        });
        const labels = await refLabelsFor(refIds);
        const text = reviews.length ? reviews.map((r) => formatReview(r, labels)).join("\n\n") : "no reviews";
        return { content: [{ type: "text", text }] };
      } catch (err: unknown) {
        return formatToolError(err);
      }
    }
  );

  // ----- bonus resource: workspace overview -----

  server.registerResource(
    "workspace_overview",
    "botnote://workspace",
    {
      title: "Workspace Overview",
      description: "List of non-archived projects + most recent activity across the workspace.",
      mimeType: "text/markdown"
    },
    async (uri) => {
      const projects = await c.listProjects();
      const recentRows = await c.recent({
        projectId: null,
        since: null,
        kinds: undefined,
        limit: 20
      });
      const lines: string[] = ["# botnote workspace", ""];
      lines.push("## Projects");
      for (const p of projects) {
        lines.push(`- ${p.key} — ${p.name} [${p.status}]`);
      }
      lines.push("");
      lines.push("## Recent (workspace-wide)");
      const summaries = await summarizeAll(recentRows);
      for (let i = 0; i < recentRows.length; i++) {
        lines.push(
          `- ${recentRows[i]!.createdAt.slice(0, 16).replace("T", " ")} · ${summaries[i]}`
        );
      }
      return { contents: [{ uri: uri.href, mimeType: "text/markdown", text: lines.join("\n") }] };
    }
  );

  return server;
}

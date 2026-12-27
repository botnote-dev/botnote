export interface Paint {
  bold(s: string): string;
  dim(s: string): string;
  red(s: string): string;
  green(s: string): string;
  yellow(s: string): string;
  cyan(s: string): string;
}

/** Colour only for a person at a terminal: https://no-color.org */
export function colorEnabled(
  stream: { isTTY?: boolean },
  env: Record<string, string | undefined>
): boolean {
  return Boolean(stream.isTTY) && !env.NO_COLOR;
}

export function makePaint(enabled: boolean): Paint {
  const wrap = (open: number, close: number) => (s: string) =>
    enabled ? `\u001b[${open}m${s}\u001b[${close}m` : s;
  return {
    bold: wrap(1, 22),
    dim: wrap(2, 22),
    red: wrap(31, 39),
    green: wrap(32, 39),
    yellow: wrap(33, 39),
    cyan: wrap(36, 39)
  };
}

export const TASK_STATUSES = ["open", "in_progress", "done", "rejected"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

const STATUS_WORDS: Record<string, string> = {
  open: "open",
  in_progress: "in progress",
  done: "done",
  rejected: "cancelled"
};

/** The word people read; the API value `rejected` is shown as `cancelled`. */
export function statusWord(status: string): string {
  return STATUS_WORDS[status] ?? status.replace(/_/g, " ");
}

/** Accepts the API values and the word `cancelled`. */
export function parseStatus(value: string): TaskStatus {
  const v = value.trim().toLowerCase();
  if (v === "cancelled" || v === "canceled") return "rejected";
  if ((TASK_STATUSES as readonly string[]).includes(v)) return v as TaskStatus;
  throw new Error(`--status must be one of: open, in_progress, done, cancelled; got ${value}`);
}

export function isFinished(status: string): boolean {
  return status === "done" || status === "rejected";
}

export interface RowEntity {
  kind: string;
  title: string | null;
  body: string;
  status: string;
  dueAt: string | null;
  priority: string;
  /** Null for nobody; absent on an instance without accounts. */
  assignee?: { name: string } | null;
}

export function displayTitle(e: { title: string | null; body: string }): string {
  if (e.title && e.title.trim()) return e.title;
  const first = e.body.split("\n").find((l) => l.trim())?.trim() ?? "";
  return first ? (first.length > 60 ? `${first.slice(0, 60)}…` : first) : "(untitled)";
}

/** `[open]` for a task; a memory or a worklog entry has no status worth showing. */
export function marker(e: { kind: string; status: string }): string {
  if (e.kind === "task") return `[${statusWord(e.status)}]`;
  return `[${e.kind === "note" ? "memory" : e.kind.replace(/_/g, " ")}]`;
}

const MARKER_WIDTH = "[in progress]".length;

function paintMarker(e: { kind: string; status: string }, text: string, paint: Paint): string {
  if (e.kind !== "task") return paint.dim(text);
  if (e.status === "in_progress") return paint.yellow(text);
  if (e.status === "done") return paint.green(text);
  if (e.status === "rejected") return paint.dim(text);
  return text;
}

export function isOverdue(e: { status: string; dueAt: string | null }, now: Date): boolean {
  return Boolean(e.dueAt) && !isFinished(e.status) && new Date(e.dueAt!).getTime() < now.getTime();
}

export interface Row {
  entity: RowEntity;
  /** KEY-SEQ, or a short id for an entity outside any project. */
  ref: string;
}

/** The one row shape every list prints: status marker, KEY, title, then due / priority / assignee. */
export function formatRows(rows: Row[], paint: Paint, now = new Date()): string[] {
  const refWidth = Math.max(0, ...rows.map((r) => r.ref.length));
  return rows.map(({ entity: e, ref }) => {
    const meta: string[] = [];
    if (e.kind === "task") {
      if (e.dueAt) {
        const due = `due ${e.dueAt.slice(0, 10)}`;
        meta.push(isOverdue(e, now) ? paint.red(due) : due);
      }
      if (e.priority && e.priority !== "none") {
        meta.push(e.priority === "urgent" || e.priority === "high" ? paint.yellow(e.priority) : e.priority);
      }
      if (e.assignee !== undefined) meta.push(e.assignee ? e.assignee.name : "unassigned");
    }
    const tail = meta.length ? ` ${paint.dim("(")}${meta.join(paint.dim(" · "))}${paint.dim(")")}` : "";
    const title = isFinished(e.status) && e.kind === "task" ? paint.dim(displayTitle(e)) : displayTitle(e);
    return `${paintMarker(e, marker(e).padEnd(MARKER_WIDTH), paint)} ${paint.cyan(ref.padEnd(refWidth))} ${title}${tail}`;
  });
}

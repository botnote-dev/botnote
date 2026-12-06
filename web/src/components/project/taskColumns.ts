import type { Entity } from "../../api/types";

export type ProjectTaskView = "board" | "list";

export const TASK_COLUMNS = [
  { status: "open", label: "Open", finished: false },
  { status: "in_progress", label: "In progress", finished: false },
  { status: "done", label: "Done", finished: true },
  { status: "rejected", label: "Cancelled", finished: true }
] as const;

export type ColumnStatus = (typeof TASK_COLUMNS)[number]["status"];

/** Which columns are folded away. A status missing here follows `isCollapsed`'s default. */
export type CollapsedColumns = Partial<Record<ColumnStatus, boolean>>;

/** Finished work starts folded so the open work gets the screen. */
export function isCollapsed(collapsed: CollapsedColumns, status: ColumnStatus): boolean {
  return collapsed[status] ?? TASK_COLUMNS.find((c) => c.status === status)!.finished;
}

/** Tasks per column. An unknown status lands in Open; Done reads newest completion first. */
export function groupByColumn(tasks: Entity[]): Record<ColumnStatus, Entity[]> {
  const groups: Record<ColumnStatus, Entity[]> = { open: [], in_progress: [], done: [], rejected: [] };
  for (const task of tasks) {
    const column = TASK_COLUMNS.find((c) => c.status === task.status)?.status ?? "open";
    groups[column].push(task);
  }
  groups.done.sort(
    (a, b) => +new Date(b.completedAt ?? b.updatedAt) - +new Date(a.completedAt ?? a.updatedAt)
  );
  return groups;
}

/** Reads `?view=`; without it a narrow screen gets the list and a wide one the board. */
export function readProjectView(search: URLSearchParams, narrow: boolean): ProjectTaskView {
  const raw = search.get("view");
  if (raw === "board" || raw === "list") return raw;
  return narrow ? "list" : "board";
}

/** Writes the view to the query string, leaving the screen's default out and other parameters alone. */
export function writeProjectView(
  search: URLSearchParams,
  view: ProjectTaskView,
  narrow: boolean
): URLSearchParams {
  const next = new URLSearchParams(search);
  if (view === readProjectView(new URLSearchParams(), narrow)) next.delete("view");
  else next.set("view", view);
  return next;
}

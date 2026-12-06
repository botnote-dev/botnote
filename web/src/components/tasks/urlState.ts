import { format, isSameDay, isValid, parse } from "date-fns";
import type { CalendarView } from "./utils";

export const DEFAULT_VIEW: CalendarView = "week";
const VIEWS: CalendarView[] = ["day", "week", "month"];
const DATE_FORMAT = "yyyy-MM-dd";

export interface TasksUrlState {
  view: CalendarView;
  anchor: Date;
  /** Project keys; null means every project. */
  projectKeys: string[] | null;
}

/** Reads the Tasks page state from `?view=&date=&project=`; anything missing or malformed is the default. */
export function readTasksUrl(search: URLSearchParams, today: Date): TasksUrlState {
  const rawView = search.get("view") as CalendarView | null;
  const view = rawView && VIEWS.includes(rawView) ? rawView : DEFAULT_VIEW;

  const rawDate = search.get("date");
  const parsed = rawDate ? parse(rawDate, DATE_FORMAT, today) : null;
  const anchor = parsed && isValid(parsed) ? parsed : today;

  const keys = (search.get("project") ?? "")
    .split(",")
    .map((k) => k.trim())
    .filter(Boolean);

  return { view, anchor, projectKeys: keys.length > 0 ? keys : null };
}

/** Applies a change to the query string, leaving defaults out and other parameters alone. */
export function writeTasksUrl(
  search: URLSearchParams,
  patch: Partial<TasksUrlState>,
  today: Date
): URLSearchParams {
  const next = new URLSearchParams(search);
  if (patch.view !== undefined) {
    if (patch.view === DEFAULT_VIEW) next.delete("view");
    else next.set("view", patch.view);
  }
  if (patch.anchor !== undefined) {
    if (isSameDay(patch.anchor, today)) next.delete("date");
    else next.set("date", format(patch.anchor, DATE_FORMAT));
  }
  if (patch.projectKeys !== undefined) {
    if (!patch.projectKeys || patch.projectKeys.length === 0) next.delete("project");
    else next.set("project", patch.projectKeys.join(","));
  }
  return next;
}

import { format } from "date-fns";

type TimeInput = string | number | Date;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const RELATIVE_WINDOW = 7 * DAY;

/** A `yyyy-MM-dd` value is a calendar day, not the UTC instant `new Date` would make of it. */
function toDate(value: TimeInput): Date {
  const day = typeof value === "string" ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(value) : null;
  return day ? new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3])) : new Date(value);
}

function plural(n: number, unit: string): string {
  return `${n} ${unit}${n === 1 ? "" : "s"}`;
}

/** "Dec 5", or "Dec 5, 2025" outside the current year. */
export function shortDate(value: TimeInput, now: Date = new Date()): string {
  const date = toDate(value);
  return format(date, date.getFullYear() === now.getFullYear() ? "MMM d" : "MMM d, yyyy");
}

/** For lists: relative within a week ("5 hours ago", "in 3 days"), a short date beyond it. */
export function listTime(value: TimeInput, now: Date = new Date()): string {
  const date = toDate(value);
  const diff = now.getTime() - date.getTime();
  const distance = Math.abs(diff);
  if (distance >= RELATIVE_WINDOW) return shortDate(date, now);
  if (distance < MINUTE) return "just now";
  const amount =
    distance < HOUR
      ? plural(Math.floor(distance / MINUTE), "minute")
      : distance < DAY
        ? plural(Math.floor(distance / HOUR), "hour")
        : plural(Math.floor(distance / DAY), "day");
  return diff > 0 ? `${amount} ago` : `in ${amount}`;
}

/** For detail fields: "Dec 5, 2026, 14:34". */
export function detailTime(value: TimeInput): string {
  return format(toDate(value), "MMM d, yyyy, HH:mm");
}

/** For detail fields that hold a calendar day: "Dec 5, 2026". */
export function detailDate(value: TimeInput): string {
  return format(toDate(value), "MMM d, yyyy");
}

/** For tooltips: the full timestamp, to the second, with the UTC offset. */
export function exactTime(value: TimeInput): string {
  return format(toDate(value), "EEEE, MMMM d, yyyy 'at' HH:mm:ss 'UTC'xxx");
}

/**
 * Whether an ISO timestamp uses the date-only storage convention (noon UTC,
 * or legacy midnight UTC before server normalization).
 */
export function isDateOnlyIso(iso: string): boolean {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return false;
  const h = d.getUTCHours();
  return (
    (h === 12 || h === 0) &&
    d.getUTCMinutes() === 0 &&
    d.getUTCSeconds() === 0 &&
    d.getUTCMilliseconds() === 0
  );
}

/**
 * Extract the calendar day ("yyyy-MM-dd") from a stored dueAt ISO timestamp in
 * the browser's local timezone — the same algorithm Today and calendar views use.
 */
export function dueDateInputValue(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : format(d, "yyyy-MM-dd");
}

/**
 * Convert a picked calendar day ("yyyy-MM-dd") back into a stored ISO
 * timestamp:
 * - Date-only tasks (no existing dueAt, or existing 12:00Z / 00:00Z unless
 *   explicitly marked timed via `allDay === false`) store as noon UTC so they
 *   stay on the same day across UTC-12..UTC+11.
 * - Timed tasks keep their original local wall-clock time on the new day.
 */
export function dueDateToIso(
  day: string,
  existingIso?: string | null,
  allDay?: boolean
): string | null {
  if (!day) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const date = Number(match[3]);

  const keepTime =
    Boolean(existingIso) &&
    allDay !== true &&
    (allDay === false || !isDateOnlyIso(existingIso!));

  if (keepTime) {
    const prev = new Date(existingIso!);
    if (!Number.isNaN(prev.getTime())) {
      return new Date(
        year,
        month - 1,
        date,
        prev.getHours(),
        prev.getMinutes(),
        prev.getSeconds(),
        prev.getMilliseconds()
      ).toISOString();
    }
  }
  return new Date(Date.UTC(year, month - 1, date, 12, 0, 0, 0)).toISOString();
}

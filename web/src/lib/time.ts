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

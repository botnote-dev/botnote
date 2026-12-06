import type { NotificationItem } from "../api/types";
import { STATUS_LABEL } from "../components/tasks/icons";

/** "Ben" for a person, "Ben (agent)" for something their agent did. */
export function actorName(item: NotificationItem): string {
  if (!item.actor) return "Someone";
  return item.actor.agent ? `${item.actor.name} (agent)` : item.actor.name;
}

const statusWord = (status: string | undefined): string =>
  (status && (STATUS_LABEL as Record<string, string>)[status]?.toLowerCase()) || status || "another status";

/** What happened, as the sentence shown on an Inbox row. */
export function sentence(item: NotificationItem): string {
  const who = actorName(item);
  switch (item.type) {
    case "assigned":
      return `${who} assigned this to you`;
    case "status_changed":
      return `${who} changed the status from ${statusWord(item.payload.from)} to ${statusWord(item.payload.to)}`;
    case "worklog_added":
      return item.eventCount > 1
        ? `${who} added ${item.eventCount} worklog entries`
        : `${who} added a worklog entry`;
    case "decision_requested":
      if (!item.read) return "Your agent is waiting for your decision";
      return item.payload.answerId ? "You answered your agent's question" : "Your agent's question was closed without an answer";
  }
}

export interface InboxSections {
  /** Unread decision requests: shown first, whatever their age. */
  decisions: NotificationItem[];
  days: Array<{ label: string; items: NotificationItem[] }>;
}

function dayLabel(date: Date, now: Date): string {
  const startOf = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((startOf(now) - startOf(date)) / 86_400_000);
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  return date.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    ...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" })
  });
}

export function groupInbox(items: NotificationItem[], now: Date = new Date()): InboxSections {
  const decisions = items.filter((i) => i.type === "decision_requested" && !i.read);
  const days: InboxSections["days"] = [];
  for (const item of items) {
    if (item.type === "decision_requested" && !item.read) continue;
    const label = dayLabel(new Date(item.lastEventAt), now);
    const last = days[days.length - 1];
    if (last?.label === label) last.items.push(item);
    else days.push({ label, items: [item] });
  }
  return { decisions, days };
}

export function badgeText(unread: number): string | null {
  if (unread <= 0) return null;
  return unread > 99 ? "99+" : String(unread);
}

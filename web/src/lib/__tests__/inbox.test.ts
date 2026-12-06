import { describe, expect, it } from "vitest";
import type { NotificationItem } from "../../api/types";
import { badgeText, groupInbox, sentence } from "../inbox";

const item = (over: Partial<NotificationItem>): NotificationItem => ({
  id: over.id ?? "n1",
  type: "assigned",
  read: false,
  eventCount: 1,
  createdAt: "2026-12-06T10:00:00.000Z",
  lastEventAt: "2026-12-06T10:00:00.000Z",
  payload: {},
  sourceId: null,
  actor: { name: "Ben", agent: false },
  entity: { id: "e1", ref: "BOT-1", title: "A task", status: "open", projectId: "p1" },
  excerpt: null,
  ...over
});

describe("sentence", () => {
  it("says what happened and who did it", () => {
    expect(sentence(item({}))).toBe("Ben assigned this to you");
    expect(sentence(item({ type: "status_changed", payload: { from: "open", to: "rejected" } }))).toBe(
      "Ben changed the status from open to cancelled"
    );
    expect(sentence(item({ type: "worklog_added" }))).toBe("Ben added a worklog entry");
    expect(
      sentence(item({ type: "worklog_added", eventCount: 10, actor: { name: "Ben", agent: true } }))
    ).toBe("Ben (agent) added 10 worklog entries");
    expect(sentence(item({ actor: null }))).toBe("Someone assigned this to you");
  });

  it("tells a waiting decision from an answered or a dismissed one", () => {
    const decision = { type: "decision_requested" as const };
    expect(sentence(item(decision))).toBe("Your agent is waiting for your decision");
    expect(sentence(item({ ...decision, read: true, payload: { answerId: "w1" } }))).toBe(
      "You answered your agent's question"
    );
    expect(sentence(item({ ...decision, read: true }))).toBe(
      "Your agent's question was closed without an answer"
    );
  });
});

describe("groupInbox", () => {
  const now = new Date(2026, 11, 6, 15, 0, 0);
  const at = (day: number, hour = 9) => new Date(2026, 11, day, hour).toISOString();

  it("puts waiting decisions first and groups the rest by day, newest first", () => {
    const { decisions, days } = groupInbox(
      [
        item({ id: "a", lastEventAt: at(6, 14) }),
        item({ id: "d", type: "decision_requested", lastEventAt: at(1) }),
        item({ id: "b", lastEventAt: at(6, 8) }),
        item({ id: "c", lastEventAt: at(5) }),
        item({ id: "done", type: "decision_requested", read: true, lastEventAt: at(5, 7) }),
        item({ id: "old", lastEventAt: at(2) }),
        item({ id: "ancient", lastEventAt: new Date(2025, 10, 30).toISOString() })
      ],
      now
    );
    expect(decisions.map((i) => i.id)).toEqual(["d"]);
    expect(days.map((d) => [d.label, d.items.map((i) => i.id)])).toEqual([
      ["Today", ["a", "b"]],
      ["Yesterday", ["c", "done"]],
      ["Dec 2", ["old"]],
      ["Nov 30, 2025", ["ancient"]]
    ]);
  });
});

describe("badgeText", () => {
  it("shows nothing at zero and caps at 99+", () => {
    expect(badgeText(0)).toBeNull();
    expect(badgeText(7)).toBe("7");
    expect(badgeText(99)).toBe("99");
    expect(badgeText(100)).toBe("99+");
  });
});

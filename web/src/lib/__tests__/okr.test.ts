import { describe, expect, it } from "vitest";
import type { KeyResult, Objective } from "../../api/types";
import {
  excerptMarkdown,
  formatIsoWeekRange,
  formatMonth,
  formatPercent,
  formatQuarter,
  formatReviewHeading,
  formatReviewShortPeriod,
  formatShortDate,
  formatShortMonth,
  normalizePercent,
  parseRefs,
  reviewMonthBucket,
  scoreBarTone,
  scoreTone,
  shiftQuarter,
  splitRefs,
  summarizeKeyResults,
  summarizeQuarter
} from "../okr";

const BASE_ENTITY = {
  projectId: "proj-1",
  parentId: null,
  sequenceId: 1,
  key: "BOT-1",
  title: "Ship docs",
  body: "",
  status: "open",
  priority: "none" as const,
  dueAt: null,
  completedAt: null,
  pinned: false,
  tags: [] as string[],
  metadata: {} as Record<string, unknown>,
  actorId: null,
  actorKind: "human" as const,
  idempotencyKey: null,
  lastAccessedAt: null,
  accessCount: 0,
  deletedAt: null,
  createdAt: "2026-10-01T00:00:00.000Z",
  updatedAt: "2026-10-01T00:00:00.000Z"
};

function makeKr(overrides: Partial<KeyResult> = {}): KeyResult {
  return {
    ...BASE_ENTITY,
    id: "kr-1",
    kind: "key_result",
    parentId: "obj-1",
    month: "2026-10",
    score: null,
    ...overrides
  };
}

function makeObjective(overrides: Partial<Objective> = {}): Objective {
  return {
    ...BASE_ENTITY,
    id: "obj-1",
    kind: "objective",
    title: "Launch self-hosted edition",
    quarter: "2026Q4",
    tier: "P0",
    tierRank: 0,
    ownerId: null,
    project: null,
    keyResults: [],
    ...overrides
  };
}

describe("okr helpers", () => {
  it("formats months, quarters, short dates, and ISO week ranges", () => {
    expect(formatMonth("2026-10")).toBe("Oct 2026");
    expect(formatMonth("bad")).toBe("bad");
    expect(formatShortMonth("2026-12")).toBe("Dec");
    expect(formatQuarter("2026Q4")).toBe("2026 Q4");
    expect(formatShortDate("2026-12-20T12:00:00.000Z", 2026)).toBe("Dec 20");
    expect(formatShortDate("2027-01-05T12:00:00.000Z", 2026)).toBe("Jan 5, 2027");
    expect(formatIsoWeekRange("2026-W51")).toBe("Dec 14–20");
    expect(formatReviewShortPeriod("weekly", "2026-W51")).toBe("W51");
    expect(formatReviewShortPeriod("monthly", "2026-11")).toBe("Nov check");
    expect(formatReviewHeading("weekly", "2026-W51")).toBe("Week 51");
    expect(formatReviewHeading("monthly", "2026-11")).toBe("November 2026 check");
    expect(reviewMonthBucket("weekly", "2026-W51")).toBe("December 2026");
    expect(reviewMonthBucket("monthly", "2026-11")).toBe("November 2026");
  });

  it("shifts quarters across year boundaries", () => {
    expect(shiftQuarter("2026Q4", 1)).toBe("2027Q1");
    expect(shiftQuarter("2026Q1", -1)).toBe("2025Q4");
    expect(shiftQuarter("2026Q2", 0)).toBe("2026Q2");
  });

  it("normalizes and tones 0–100% scores around the 70% target", () => {
    expect(normalizePercent(null)).toBeNull();
    expect(normalizePercent(70)).toBe(70);
    expect(normalizePercent(0.7)).toBe(70);
    expect(formatPercent(80)).toBe("80%");
    expect(formatPercent(null)).toBe("—");

    expect(scoreTone(null)).toContain("placeholder");
    expect(scoreTone(70)).toContain("success");
    expect(scoreTone(50)).toContain("warning");
    expect(scoreTone(10)).toContain("danger");

    expect(scoreBarTone(null)).toContain("line");
    expect(scoreBarTone(80)).toContain("success");
    expect(scoreBarTone(50)).toContain("warning");
    expect(scoreBarTone(20)).toContain("danger");
  });

  it("summarizes key results and quarters as whole percentages while excluding dropped items", () => {
    const krs = [
      makeKr({ id: "1", score: 80, status: "done" }),
      makeKr({ id: "2", score: 50, status: "open" }),
      makeKr({ id: "3", score: 20, status: "open" }),
      makeKr({ id: "4", score: null, status: "open" }),
      makeKr({ id: "5", score: 10, status: "rejected" })
    ];
    expect(summarizeKeyResults(krs)).toEqual({
      total: 4,
      scored: 3,
      done: 1,
      onTarget: 1,
      atRisk: 1,
      behind: 1,
      unscored: 1,
      average: 50
    });

    const summary = summarizeQuarter([
      makeObjective({ id: "o1", status: "open", keyResults: krs }),
      makeObjective({ id: "o2", status: "done", keyResults: [makeKr({ id: "6", score: 100, status: "done" })] }),
      makeObjective({ id: "o3", status: "rejected", keyResults: [makeKr({ id: "7", score: 0 })] })
    ]);
    expect(summary.objectivesTotal).toBe(3);
    expect(summary.objectivesActive).toBe(1);
    expect(summary.total).toBe(5);
    expect(summary.scored).toBe(4);
    expect(summary.average).toBe(63);
  });

  it("flattens Markdown into a concise single-line excerpt", () => {
    const md = "## Heading\n- **Goal**: ship [botnote](https://botnote.net) with `mcp` support\n- More details";
    expect(excerptMarkdown(md, 200)).toBe("Heading Goal: ship botnote with mcp support More details");
    expect(excerptMarkdown(md, 24)).toBe("Heading Goal: ship botn…");
    expect(excerptMarkdown("   \n  ")).toBe("");
  });

  it("splits and resolves refs, looking up KEY-SEQ identifiers", async () => {
    expect(splitRefs(" BOT-55, 3f2a91c0  T2DF-3 ")).toEqual(["BOT-55", "3f2a91c0", "T2DF-3"]);
    const ids = await parseRefs("bot-55, 3f2a91c0, BOT-55", async (key, seq) => ({ id: `${key}:${seq}` }));
    expect(ids).toEqual(["BOT:55", "3f2a91c0"]);
  });
});

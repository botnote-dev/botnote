import { describe, expect, it } from "vitest";
import type { KeyResult, Objective } from "../../api/types";
import {
  excerptMarkdown,
  formatMonth,
  formatShortMonth,
  parseRefs,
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
  it("formats months and short months", () => {
    expect(formatMonth("2026-10")).toBe("Oct 2026");
    expect(formatMonth("bad")).toBe("bad");
    expect(formatShortMonth("2026-12")).toBe("Dec");
    expect(formatShortMonth("bad")).toBe("bad");
  });

  it("shifts quarters across year boundaries", () => {
    expect(shiftQuarter("2026Q4", 1)).toBe("2027Q1");
    expect(shiftQuarter("2026Q1", -1)).toBe("2025Q4");
    expect(shiftQuarter("2026Q2", 0)).toBe("2026Q2");
  });

  it("tones scores and progress bars around the 0.7 target", () => {
    expect(scoreTone(null)).toContain("placeholder");
    expect(scoreTone(0.7)).toContain("success");
    expect(scoreTone(0.5)).toContain("warning");
    expect(scoreTone(0.1)).toContain("danger");

    expect(scoreBarTone(null)).toContain("line");
    expect(scoreBarTone(0.8)).toContain("success");
    expect(scoreBarTone(0.5)).toContain("warning");
    expect(scoreBarTone(0.2)).toContain("danger");
  });

  it("summarizes key results and quarters while excluding dropped items", () => {
    const krs = [
      makeKr({ id: "1", score: 0.8, status: "done" }),
      makeKr({ id: "2", score: 0.5, status: "open" }),
      makeKr({ id: "3", score: 0.2, status: "open" }),
      makeKr({ id: "4", score: null, status: "open" }),
      makeKr({ id: "5", score: 0.1, status: "rejected" })
    ];
    expect(summarizeKeyResults(krs)).toEqual({
      total: 4,
      scored: 3,
      done: 1,
      onTrack: 1,
      atRisk: 1,
      behind: 1,
      unscored: 1,
      average: 0.5
    });

    const summary = summarizeQuarter([
      makeObjective({ id: "o1", status: "open", keyResults: krs }),
      makeObjective({ id: "o2", status: "done", keyResults: [makeKr({ id: "6", score: 1.0, status: "done" })] }),
      makeObjective({ id: "o3", status: "rejected", keyResults: [makeKr({ id: "7", score: 0.0 })] })
    ]);
    expect(summary.objectivesTotal).toBe(3);
    expect(summary.objectivesActive).toBe(1);
    expect(summary.total).toBe(5);
    expect(summary.scored).toBe(4);
    expect(summary.average).toBe(0.63);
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

import { api } from "../api/client";
import type { KeyResult, Objective, OkrStatus, ReviewType } from "../api/types";

export const TIER_SUGGESTIONS = ["P0", "P1", "P2", "P3", "Side 1", "Side 2", "Side 3"];

export const SCORE_PRESETS = [0, 25, 50, 70, 100] as const;

export const OKR_LIMITS = {
  objectiveTitle: 100,
  objectiveBody: 240,
  krTitle: 100,
  krBody: 160,
  krRefs: 10,
  scoreNote: 160,
  reason: 240,
  reviewSummary: 140,
  reviewItemTitle: 80,
  reviewOutcomeNote: 120,
  reviewBullet: 100,
  reviewOutcomes: 5,
  reviewTop5: 5,
  reviewBlockers: 3,
  reviewDecisions: 3,
  reviewTotalChars: 1000
} as const;

export const STATUS_LABEL: Record<OkrStatus, string> = {
  open: "open",
  in_progress: "in progress",
  done: "done",
  rejected: "dropped"
};

const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const FULL_MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December"
];

/** "2026-10" → "Oct 2026". */
export function formatMonth(month: string): string {
  const [year, m] = month.split("-");
  const name = MONTH_NAMES[Number(m) - 1];
  return name ? `${name} ${year}` : month;
}

/** "2026-10" → "Oct". */
export function formatShortMonth(month: string): string {
  const [, m] = month.split("-");
  return MONTH_NAMES[Number(m) - 1] ?? month;
}

/** "2026-12-20T12:00:00.000Z" → "Dec 20" (adds year if different from `refYear`). */
export function formatShortDate(iso: string, refYear?: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  if (!m) return iso.slice(0, 10);
  const year = Number(m[1]);
  const month = MONTH_NAMES[Number(m[2]) - 1];
  const day = Number(m[3]);
  if (!month) return iso.slice(0, 10);
  return refYear && year !== refYear ? `${month} ${day}, ${year}` : `${month} ${day}`;
}

/** "2026-W51" → "Dec 14–20" (or "Nov 30–Dec 6"). */
export function formatIsoWeekRange(period: string): string {
  const m = /^(\d{4})-W(\d{2})$/.exec(period);
  if (!m) return "";
  const year = Number(m[1]);
  const week = Number(m[2]);
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const jan4Day = jan4.getUTCDay() || 7;
  const monday = new Date(Date.UTC(year, 0, 4 - (jan4Day - 1) + (week - 1) * 7));
  const sunday = new Date(monday.getTime() + 6 * 86_400_000);
  const m1 = MONTH_NAMES[monday.getUTCMonth()];
  const m2 = MONTH_NAMES[sunday.getUTCMonth()];
  const d1 = monday.getUTCDate();
  const d2 = sunday.getUTCDate();
  return m1 === m2 ? `${m1} ${d1}–${d2}` : `${m1} ${d1}–${m2} ${d2}`;
}

/** Short label for a review period: "2026-W51" → "W51", "2026-11" → "Nov check". */
export function formatReviewShortPeriod(type: ReviewType, period: string): string {
  if (type === "monthly") return `${formatShortMonth(period)} check`;
  const m = /^\d{4}-(W\d{2})$/.exec(period);
  return m ? m[1]! : period;
}

/** Long heading for a review period: "2026-W51" → "Week 51", "2026-11" → "November 2026". */
export function formatReviewHeading(type: ReviewType, period: string): string {
  if (type === "monthly") {
    const [year, m] = period.split("-");
    const name = FULL_MONTH_NAMES[Number(m) - 1];
    return name ? `${name} ${year} check` : period;
  }
  const m = /^\d{4}-W0?(\d{1,2})$/.exec(period);
  return m ? `Week ${m[1]}` : period;
}

/** Month bucket heading for left-rail grouping, e.g. "December 2026". */
export function reviewMonthBucket(type: ReviewType, period: string): string {
  if (type === "monthly") {
    const [year, m] = period.split("-");
    const name = FULL_MONTH_NAMES[Number(m) - 1];
    return name ? `${name} ${year}` : period;
  }
  const m = /^(\d{4})-W(\d{2})$/.exec(period);
  if (!m) return period;
  const year = Number(m[1]);
  const week = Number(m[2]);
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const jan4Day = jan4.getUTCDay() || 7;
  // Thursday of ISO week determines its month
  const thursday = new Date(Date.UTC(year, 0, 4 - (jan4Day - 1) + (week - 1) * 7 + 3));
  return `${FULL_MONTH_NAMES[thursday.getUTCMonth()]} ${thursday.getUTCFullYear()}`;
}

/** Move a "2026Q4" quarter by `delta` quarters. */
export function shiftQuarter(quarter: string, delta: number): string {
  const year = Number(quarter.slice(0, 4));
  const q = Number(quarter.slice(5));
  const index = year * 4 + (q - 1) + delta;
  return `${Math.floor(index / 4)}Q${(index % 4) + 1}`;
}

/** Format "2026Q4" → "2026 Q4" for cleaner display. */
export function formatQuarter(quarter: string): string {
  return quarter.replace(/^(\d{4})(Q[1-4])$/, "$1 $2");
}

/** Normalize a percentage score (0-100); tolerates legacy 0-1 floats defensively. */
export function normalizePercent(score: number | null): number | null {
  if (score === null || !Number.isFinite(score)) return null;
  if (score > 0 && score < 1) return Math.round(score * 100);
  return Math.max(0, Math.min(100, Math.round(score)));
}

export function formatPercent(score: number | null): string {
  const pct = normalizePercent(score);
  return pct === null ? "—" : `${pct}%`;
}

/** Text color for a 0-100% score; 70%+ is on target. */
export function scoreTextTone(score: number | null): string {
  const pct = normalizePercent(score);
  if (pct === null) return "text-kumo-placeholder";
  if (pct >= 70) return "text-kumo-success";
  if (pct >= 40) return "text-kumo-warning";
  return "text-kumo-danger";
}

/** Background/text classes for a 0-100% score badge; 70%+ is on target. */
export function scoreTone(score: number | null): string {
  const pct = normalizePercent(score);
  if (pct === null) return "bg-kumo-tint text-kumo-placeholder";
  if (pct >= 70) return "bg-kumo-success-tint text-kumo-success";
  if (pct >= 40) return "bg-kumo-warning-tint text-kumo-warning";
  return "bg-kumo-danger-tint text-kumo-danger";
}

/** Solid progress-bar fill color matching `scoreTone`. */
export function scoreBarTone(score: number | null): string {
  const pct = normalizePercent(score);
  if (pct === null) return "bg-kumo-line";
  if (pct >= 70) return "bg-kumo-success";
  if (pct >= 40) return "bg-kumo-warning";
  return "bg-kumo-danger";
}

export function scoreStatusLabel(score: number | null): string {
  const pct = normalizePercent(score);
  if (pct === null) return "Unscored";
  if (pct >= 70) return "On target";
  if (pct >= 40) return "At risk";
  return "Behind";
}

export interface KeyResultSummary {
  total: number;
  scored: number;
  done: number;
  onTarget: number;
  atRisk: number;
  behind: number;
  unscored: number;
  /** Whole percentage 0-100, or null if none scored. */
  average: number | null;
}

/** Aggregate 0-100% scores across active (non-dropped) key results. */
export function summarizeKeyResults(krs: KeyResult[]): KeyResultSummary {
  const active = krs.filter((kr) => kr.status !== "rejected");
  let sum = 0;
  let scored = 0;
  let done = 0;
  let onTarget = 0;
  let atRisk = 0;
  let behind = 0;
  let unscored = 0;

  for (const kr of active) {
    if (kr.status === "done") done += 1;
    const pct = normalizePercent(kr.score);
    if (pct === null) {
      unscored += 1;
    } else {
      scored += 1;
      sum += pct;
      if (pct >= 70) onTarget += 1;
      else if (pct >= 40) atRisk += 1;
      else behind += 1;
    }
  }

  return {
    total: active.length,
    scored,
    done,
    onTarget,
    atRisk,
    behind,
    unscored,
    average: scored > 0 ? Math.round(sum / scored) : null
  };
}

export interface QuarterSummary extends KeyResultSummary {
  objectivesTotal: number;
  objectivesActive: number;
}

/** Aggregate quarter health across all non-dropped objectives. */
export function summarizeQuarter(objectives: Objective[]): QuarterSummary {
  const activeObjectives = objectives.filter((o) => o.status !== "rejected");
  const krs = activeObjectives.flatMap((o) => o.keyResults);
  return {
    objectivesTotal: objectives.length,
    objectivesActive: activeObjectives.filter((o) => o.status !== "done").length,
    ...summarizeKeyResults(krs)
  };
}

/** Flatten Markdown into a clean single-line excerpt for compact previews. */
export function excerptMarkdown(markdown: string, maxChars = 140): string {
  const plain = markdown
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[[^\]]*]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/^\s*\d+\.\s+/gm, "")
    .replace(/[*_~>]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!plain) return "";
  if (plain.length <= maxChars) return plain;
  return `${plain.slice(0, maxChars - 1).trimEnd()}…`;
}

const KEY_SEQ = /^([A-Za-z][A-Za-z0-9_]*)-(\d+)$/;

export function splitRefs(input: string): string[] {
  return input
    .split(/[\s,]+/)
    .map((r) => r.trim())
    .filter(Boolean);
}

/** Resolve "BOT-55, 3f2a91c0" into entity ids. KEY-SEQ refs are looked up;
 *  UUIDs and prefixes pass through for the server to resolve. */
export async function parseRefs(
  input: string,
  lookup: (projectKey: string, seq: number) => Promise<{ id: string }> = api.getEntityByKey
): Promise<string[]> {
  const ids: string[] = [];
  for (const ref of splitRefs(input)) {
    const m = KEY_SEQ.exec(ref);
    const id = m ? (await lookup(m[1]!.toUpperCase(), Number(m[2]))).id : ref;
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

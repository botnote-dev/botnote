import { api } from "../api/client";
import type { KeyResult, Objective, OkrStatus } from "../api/types";

export const TIER_SUGGESTIONS = ["P0", "P1", "P2", "P3", "Side 1", "Side 2", "Side 3"];

export const STATUS_LABEL: Record<OkrStatus, string> = {
  open: "open",
  in_progress: "in progress",
  done: "done",
  rejected: "dropped"
};

const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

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

/** Move a "2026Q4" quarter by `delta` quarters. */
export function shiftQuarter(quarter: string, delta: number): string {
  const year = Number(quarter.slice(0, 4));
  const q = Number(quarter.slice(5));
  const index = year * 4 + (q - 1) + delta;
  return `${Math.floor(index / 4)}Q${(index % 4) + 1}`;
}

/** Background/text classes for a 0–1 score; ~0.7 is on target. */
export function scoreTone(score: number | null): string {
  if (score === null) return "bg-kumo-tint text-kumo-placeholder";
  if (score >= 0.7) return "bg-kumo-success-tint text-kumo-success";
  if (score >= 0.4) return "bg-kumo-warning-tint text-kumo-warning";
  return "bg-kumo-danger-tint text-kumo-danger";
}

/** Solid bar fill color matching `scoreTone`. */
export function scoreBarTone(score: number | null): string {
  if (score === null) return "bg-kumo-line";
  if (score >= 0.7) return "bg-kumo-success";
  if (score >= 0.4) return "bg-kumo-warning";
  return "bg-kumo-danger";
}

export interface KeyResultSummary {
  total: number;
  scored: number;
  done: number;
  onTrack: number;
  atRisk: number;
  behind: number;
  unscored: number;
  average: number | null;
}

/** Aggregate scores across active (non-dropped) key results. */
export function summarizeKeyResults(krs: KeyResult[]): KeyResultSummary {
  const active = krs.filter((kr) => kr.status !== "rejected");
  let sum = 0;
  let scored = 0;
  let done = 0;
  let onTrack = 0;
  let atRisk = 0;
  let behind = 0;
  let unscored = 0;

  for (const kr of active) {
    if (kr.status === "done") done += 1;
    if (kr.score === null) {
      unscored += 1;
    } else {
      scored += 1;
      sum += kr.score;
      if (kr.score >= 0.7) onTrack += 1;
      else if (kr.score >= 0.4) atRisk += 1;
      else behind += 1;
    }
  }

  return {
    total: active.length,
    scored,
    done,
    onTrack,
    atRisk,
    behind,
    unscored,
    average: scored > 0 ? Math.round((sum / scored) * 100) / 100 : null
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

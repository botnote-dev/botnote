import rrulePkg from "rrule";

const { RRule } = rrulePkg;

export const MAX_RRULE_LENGTH = 1000;
export const MAX_RRULE_INTERVAL = 999;
export const MAX_RRULE_COUNT = 10000;
const MAX_LIST_VALUES = 64;

/** Wall-clock ceiling for one evaluation; the step budget normally ends it far sooner. */
const MAX_EVALUATION_MS = 250;
const CLOCK_CHECK_EVERY = 256;
/** rrule 2.x reads `options.interval` twice per step: its zero check, then the advance. */
const INTERVAL_READS_PER_STEP = 2;
const MAX_DATE = new Date(8.64e15);
const MIN_DATE = new Date(-8.64e15);
const DST_SEARCH_PADDING_MS = 3 * 3_600_000;
const HAS_UTC_UNTIL = /(?:^|;)UNTIL=\d{8}T\d{6}Z(?:;|$)/;
const WALL_CLOCK_FORMATTERS = new Map<string, Intl.DateTimeFormat | null>();

function wallClockFormatter(timezone: string | undefined): Intl.DateTimeFormat | null {
  if (!timezone || timezone === "UTC" || timezone === "Etc/UTC" || timezone === "Etc/GMT") {
    return null;
  }
  let cached = WALL_CLOCK_FORMATTERS.get(timezone);
  if (cached !== undefined) return cached;
  try {
    cached = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23"
    });
  } catch {
    cached = null;
  }
  WALL_CLOCK_FORMATTERS.set(timezone, cached);
  return cached;
}

/**
 * Project a real UTC timestamp into wall-clock components in `fmt`'s timezone,
 * packed into a UTC epoch millisecond value for RRule's floating arithmetic.
 */
function wallClockAsUtcMs(instantMs: number, fmt: Intl.DateTimeFormat): number {
  const parts = fmt.formatToParts(new Date(instantMs));
  let year = 0;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const part of parts) {
    switch (part.type) {
      case "year":
        year = Number(part.value);
        break;
      case "month":
        month = Number(part.value);
        break;
      case "day":
        day = Number(part.value);
        break;
      case "hour":
        hour = Number(part.value);
        break;
      case "minute":
        minute = Number(part.value);
        break;
      case "second":
        second = Number(part.value);
        break;
    }
  }
  if (hour === 24) hour = 0;
  const ms = ((instantMs % 1000) + 1000) % 1000;
  const wall = new Date(Date.UTC(year, month - 1, day, hour, minute, second, ms));
  if (year < 100) wall.setUTCFullYear(year);
  return wall.getTime();
}

function zoneOffsetMs(instantMs: number, fmt: Intl.DateTimeFormat): number {
  return wallClockAsUtcMs(instantMs, fmt) - instantMs;
}

/**
 * Convert a wall-clock Date (UTC components = local Y-M-D H:m:s.ms in `fmt`'s
 * timezone) back to a real UTC instant, preserving the local clock time across
 * DST transitions. Ambiguous fall-back times resolve to the first occurrence;
 * nonexistent spring-forward gap times advance across the gap.
 */
function wallClockToUtc(wallDate: Date, fmt: Intl.DateTimeFormat): Date {
  const targetMs = wallDate.getTime();
  const offset1 = zoneOffsetMs(targetMs, fmt);
  const t1 = targetMs - offset1;
  const offset2 = zoneOffsetMs(t1, fmt);
  const t2 = targetMs - offset2;

  if (wallClockAsUtcMs(t2, fmt) === targetMs) {
    const earlierOffset = zoneOffsetMs(t2 - DST_SEARCH_PADDING_MS, fmt);
    if (earlierOffset > offset2) {
      const earlier = targetMs - earlierOffset;
      if (wallClockAsUtcMs(earlier, fmt) === targetMs) return new Date(earlier);
    }
    return new Date(t2);
  }
  if (wallClockAsUtcMs(t1, fmt) === targetMs) {
    return new Date(t1);
  }
  const offsetBefore = Math.min(offset1, offset2);
  return new Date(targetMs - offsetBefore);
}

export type SupportedFrequency = "daily" | "weekly" | "monthly" | "yearly";
export const SUPPORTED_FREQUENCIES: readonly SupportedFrequency[] = ["daily", "weekly", "monthly", "yearly"];

/**
 * How many frequency steps one evaluation may walk from dtstart. rrule always
 * iterates from dtstart, so this is also how far back a start date may lie:
 * roughly 54 years of daily steps, 115 of weekly, 250 of monthly, 600 of yearly.
 */
const STEP_BUDGET: Record<number, number> = {
  [RRule.DAILY]: 20000,
  [RRule.WEEKLY]: 6000,
  [RRule.MONTHLY]: 3000,
  [RRule.YEARLY]: 600
};

const FREQUENCY: Record<SupportedFrequency, number> = {
  daily: RRule.DAILY,
  weekly: RRule.WEEKLY,
  monthly: RRule.MONTHLY,
  yearly: RRule.YEARLY
};

const WEEKDAY_NAMES = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"] as const;
type WeekdayKey = (typeof WEEKDAY_NAMES)[number];
const WEEKDAYS: Record<WeekdayKey, typeof RRule.MO> = {
  MO: RRule.MO,
  TU: RRule.TU,
  WE: RRule.WE,
  TH: RRule.TH,
  FR: RRule.FR,
  SA: RRule.SA,
  SU: RRule.SU
};

const SIGNED_LISTS: Record<string, number> = {
  BYMONTHDAY: 31,
  BYYEARDAY: 366,
  BYWEEKNO: 53,
  BYSETPOS: 366
};
const BYDAY_VALUE = /^([+-]?\d{1,2})?(MO|TU|WE|TH|FR|SA|SU)$/;
const UNTIL_VALUE = /^\d{8}(T\d{6}Z?)?$/;
const INTEGER = /^\d{1,9}$/;
const SIGNED_INTEGER = /^[+-]?\d{1,3}$/;
/** Longest each month can be; February counts its leap day. */
const MONTH_LENGTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/** A recurrence rule botnote refuses to store or evaluate. Maps to HTTP 400. */
export class RecurrenceRuleError extends Error {
  readonly statusCode = 400;
  readonly code = "invalid_recurrence_rule";

  constructor(message: string) {
    super(message);
    this.name = "RecurrenceRuleError";
  }
}

function invalid(raw: string, reason: string): RecurrenceRuleError {
  const shown = raw.length > 120 ? `${raw.slice(0, 120)}...` : raw;
  return new RecurrenceRuleError(`invalid rrule "${shown}": ${reason}`);
}

function rruleLine(raw: string): string {
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const line = lines.find((candidate) => /^RRULE:/i.test(candidate)) ?? lines[0];
  if (!line) throw new RecurrenceRuleError("recurrence rule is empty");
  return line.replace(/^RRULE:/i, "").toUpperCase();
}

function boundedInteger(raw: string, key: string, value: string, max: number): number {
  const n = INTEGER.test(value) ? Number(value) : NaN;
  if (!(n >= 1 && n <= max)) throw invalid(raw, `${key} must be a whole number from 1 to ${max}`);
  return n;
}

function listValues(raw: string, key: string, value: string): string[] {
  const values = value.split(",");
  if (values.length > MAX_LIST_VALUES) throw invalid(raw, `${key} lists more than ${MAX_LIST_VALUES} values`);
  return values;
}

function signedList(raw: string, key: string, value: string, max: number, signed: boolean): number[] {
  return listValues(raw, key, value).map((item) => {
    const n = SIGNED_INTEGER.test(item) ? Number(item) : NaN;
    const magnitude = Math.abs(n);
    if (!(magnitude >= 1 && magnitude <= max) || (!signed && n < 0)) {
      throw invalid(raw, `${key} values must be ${signed ? "non-zero whole numbers within ±" : "whole numbers from 1 to "}${max}`);
    }
    return n;
  });
}

/**
 * Check an RRULE against what botnote supports and return its canonical text
 * (no `RRULE:` prefix, upper case). Only whole-day frequencies are allowed:
 * a sub-daily FREQ or BYHOUR/BYMINUTE/BYSECOND makes rrule step through time
 * in a loop that never yields to its caller, so no later check can stop it.
 */
export function normalizeRRule(raw: string): string {
  if (raw.length > MAX_RRULE_LENGTH) {
    throw new RecurrenceRuleError(`recurrence rule is longer than ${MAX_RRULE_LENGTH} characters`);
  }
  const text = rruleLine(raw);
  const parts = text.split(";").filter(Boolean);
  const seen = new Map<string, string>();
  for (const part of parts) {
    const eq = part.indexOf("=");
    const key = eq > 0 ? part.slice(0, eq) : "";
    const value = eq > 0 ? part.slice(eq + 1) : "";
    if (!key || !value) throw invalid(raw, `"${part}" is not a NAME=value part`);
    if (seen.has(key)) throw invalid(raw, `${key} appears more than once`);
    seen.set(key, value);
  }

  const freq = seen.get("FREQ");
  if (!freq) throw invalid(raw, "FREQ is missing");
  if (!(SUPPORTED_FREQUENCIES as readonly string[]).includes(freq.toLowerCase())) {
    throw invalid(raw, `FREQ=${freq} is not supported; use DAILY, WEEKLY, MONTHLY or YEARLY`);
  }

  let months: number[] | null = null;
  let monthDays: number[] | null = null;
  for (const [key, value] of seen) {
    switch (key) {
      case "FREQ":
        break;
      case "INTERVAL":
        boundedInteger(raw, key, value, MAX_RRULE_INTERVAL);
        break;
      case "COUNT":
        boundedInteger(raw, key, value, MAX_RRULE_COUNT);
        break;
      case "UNTIL":
        if (!UNTIL_VALUE.test(value)) throw invalid(raw, "UNTIL must look like 20261231 or 20261231T000000Z");
        break;
      case "WKST":
        if (!(WEEKDAY_NAMES as readonly string[]).includes(value)) throw invalid(raw, "WKST must be a weekday such as MO");
        break;
      case "BYDAY":
        for (const day of listValues(raw, key, value)) {
          const match = BYDAY_VALUE.exec(day);
          const nth = match?.[1] ? Math.abs(Number(match[1])) : 1;
          if (!match || nth < 1 || nth > 53) throw invalid(raw, `BYDAY value "${day}" is not a weekday such as MO or -1FR`);
        }
        break;
      case "BYMONTH":
        months = signedList(raw, key, value, 12, false);
        break;
      case "BYMONTHDAY":
        monthDays = signedList(raw, key, value, 31, true);
        break;
      case "BYYEARDAY":
      case "BYWEEKNO":
      case "BYSETPOS":
        signedList(raw, key, value, SIGNED_LISTS[key]!, true);
        break;
      case "BYHOUR":
      case "BYMINUTE":
      case "BYSECOND":
        throw invalid(raw, `${key} is not supported; recurring tasks repeat by day, not by time of day`);
      default:
        throw invalid(raw, `${key} is not supported`);
    }
  }

  if (months && monthDays && monthDays.every((day) => day > 0)) {
    const reachable = months.some((month) => monthDays!.some((day) => day <= MONTH_LENGTH[month - 1]!));
    if (!reachable) throw invalid(raw, "BYMONTH and BYMONTHDAY never fall on a real date");
  }

  const canonical = parts.join(";");
  try {
    if (RRule.parseString(canonical).freq == null) throw new Error("FREQ is missing");
  } catch (err) {
    throw invalid(raw, err instanceof Error ? err.message : String(err));
  }
  return canonical;
}

export interface RRuleFields {
  preset: SupportedFrequency;
  interval?: number;
  byWeekday?: WeekdayKey[];
  byMonthDay?: number[];
  bySetPos?: number;
  byMonth?: number[];
  until?: Date | null;
  count?: number | null;
}

function serialize(options: ConstructorParameters<typeof RRule>[0]): string {
  const line = new RRule(options)
    .toString()
    .split(/\r?\n/)
    .find((part) => part.startsWith("RRULE:"));
  if (!line) throw new RecurrenceRuleError("recurrence rule could not be written as an RRULE");
  return line.slice("RRULE:".length);
}

/** Build the RRULE text for the structured (preset) form, held to the same checks as a raw rrule. */
export function composeRRule(fields: RRuleFields, dtstart: Date): string {
  const options: ConstructorParameters<typeof RRule>[0] = {
    freq: FREQUENCY[fields.preset],
    interval: fields.interval,
    dtstart
  };
  if (fields.byWeekday?.length) options.byweekday = fields.byWeekday.map((day) => WEEKDAYS[day]);
  if (fields.byMonthDay?.length) options.bymonthday = fields.byMonthDay;
  if (fields.bySetPos != null) options.bysetpos = fields.bySetPos;
  if (fields.byMonth?.length) options.bymonth = fields.byMonth;
  if (fields.until) options.until = fields.until;
  if (fields.count) options.count = fields.count;
  return normalizeRRule(serialize(options));
}

/**
 * Bound a stored RRULE with UNTIL; UNTIL supersedes any COUNT it carried. The
 * rule is only rewritten, never evaluated, so this also works on a legacy rule
 * that no longer passes normalizeRRule (it is being frozen as history).
 */
export function withUntil(rruleText: string, dtstart: Date, until: Date): string {
  try {
    const parsed = RRule.parseString(rruleText);
    delete parsed.count;
    parsed.until = until;
    return serialize({ ...parsed, dtstart });
  } catch {
    return rruleText;
  }
}

class EvaluationBudget {
  private reads = 0;
  private readonly deadline = performance.now() + MAX_EVALUATION_MS;

  constructor(private readonly maxSteps: number) {}

  /** One read of `options.interval` by rrule's loop. */
  read(): void {
    this.reads++;
    if (this.reads > this.maxSteps * INTERVAL_READS_PER_STEP) {
      throw new RecurrenceRuleError(
        `recurrence rule has no occurrence within ${this.maxSteps} steps of its start date; it never matches, or the start date is too far in the past`
      );
    }
    if (this.reads % CLOCK_CHECK_EVERY === 0) this.checkClock();
  }

  checkClock(): void {
    if (performance.now() > this.deadline) {
      throw new RecurrenceRuleError("recurrence rule took too long to evaluate");
    }
  }
}

/** A validated RRULE whose every evaluation is bounded in steps and time. */
export class BoundedRRule {
  private readonly parsed: ReturnType<typeof RRule.parseString>;
  private readonly fmt: Intl.DateTimeFormat | null;
  private readonly realUntil: Date | null;

  constructor(
    rruleText: string,
    private readonly dtstart: Date,
    timezone?: string
  ) {
    const canonical = normalizeRRule(rruleText);
    this.parsed = RRule.parseString(canonical);
    this.fmt = wallClockFormatter(timezone);
    this.realUntil =
      this.fmt && this.parsed.until && HAS_UTC_UNTIL.test(canonical) ? this.parsed.until : null;
  }

  get count(): number | null {
    return this.parsed.count ?? null;
  }

  /**
   * Visit occurrences from `from` on, in order, until `visit` returns false.
   *
   * rrule calls its iterator only for dates it emits, so a rule that matches
   * nothing (FREQ=DAILY;INTERVAL=7;BYDAY=MO started on a Tuesday) would walk
   * to the year 9999 without ever reaching the callback. Its loop does read
   * `options.interval` on every step, so that read carries the step budget.
   *
   * When a non-UTC timezone is set, RRule runs in that zone's wall clock so
   * weekday/day-of-month matching and local clock times across DST transitions
   * follow the rule's timezone instead of UTC.
   */
  scan(from: Date, inclusive: boolean, visit: (occurrence: Date) => boolean): void {
    const fmt = this.fmt;
    const ruleOptions: ReturnType<typeof RRule.parseString> = fmt
      ? {
          ...this.parsed,
          dtstart: new Date(wallClockAsUtcMs(this.dtstart.getTime(), fmt)),
          ...(this.realUntil
            ? {
                // Pad UNTIL so RRule never stops early across a DST shift; the
                // exact UTC check below enforces `<= realUntil`.
                until: new Date(wallClockAsUtcMs(this.realUntil.getTime(), fmt) + DST_SEARCH_PADDING_MS)
              }
            : {})
        }
      : { ...this.parsed, dtstart: this.dtstart };

    const rule = new RRule(ruleOptions, true);
    const budget = new EvaluationBudget(STEP_BUDGET[rule.options.freq] ?? STEP_BUDGET[RRule.DAILY]!);
    const interval = rule.options.interval;
    Object.defineProperty(rule.options, "interval", {
      configurable: true,
      enumerable: true,
      get: () => {
        budget.read();
        return interval;
      }
    });

    let emitted = 0;
    if (!fmt) {
      rule.between(from, MAX_DATE, inclusive, (occurrence) => {
        if (++emitted % CLOCK_CHECK_EVERY === 0) budget.checkClock();
        return visit(occurrence);
      });
      return;
    }

    const fromMs = from.getTime();
    const paddedWallFromMs = wallClockAsUtcMs(fromMs, fmt) - DST_SEARCH_PADDING_MS;
    const wallFrom = paddedWallFromMs <= MIN_DATE.getTime() ? MIN_DATE : new Date(paddedWallFromMs);
    const untilMs = this.realUntil?.getTime() ?? null;
    rule.between(wallFrom, MAX_DATE, true, (wallOccurrence) => {
      if (++emitted % CLOCK_CHECK_EVERY === 0) budget.checkClock();
      const realOccurrence = wallClockToUtc(wallOccurrence, fmt);
      const realMs = realOccurrence.getTime();
      if (inclusive ? realMs < fromMs : realMs <= fromMs) return true;
      if (untilMs != null && realMs > untilMs) return false;
      return visit(realOccurrence);
    });
  }

  /** First occurrence strictly after `after` that `accept` (when given) lets through. */
  first(after: Date, accept: (occurrence: Date) => boolean = () => true): Date | null {
    let found: Date | null = null;
    this.scan(after, false, (occurrence) => {
      if (!accept(occurrence)) return true;
      found = occurrence;
      return false;
    });
    return found;
  }

  /** Occurrences in [start, end], earliest first, at most `max` of them. */
  between(start: Date, end: Date, max: number): Date[] {
    const found: Date[] = [];
    if (max <= 0) return found;
    this.scan(start, true, (occurrence) => {
      if (occurrence.getTime() > end.getTime()) return false;
      found.push(occurrence);
      return found.length < max;
    });
    return found;
  }
}

export function buildRRule(
  rule: { rrule: string; dtstart: Date; timezone?: string },
  dtstart = rule.dtstart
): BoundedRRule {
  return new BoundedRRule(rule.rrule, dtstart, rule.timezone);
}

/**
 * Gate for every rule about to be stored (create, update, split, import):
 * canonical text back, or a RecurrenceRuleError when the rule is unsupported
 * or cannot be evaluated within budget from `dtstart` or from today.
 */
export function assertUsableRRule(
  rruleText: string,
  dtstart: Date,
  timezone?: string,
  now = new Date()
): string {
  const canonical = normalizeRRule(rruleText);
  const rule = new BoundedRRule(canonical, dtstart, timezone);
  let matched = false;
  rule.scan(dtstart, true, () => {
    matched = true;
    return false;
  });
  if (matched && now.getTime() > dtstart.getTime()) rule.first(now);
  return canonical;
}

import { randomUUID } from "node:crypto";
import { asc, eq, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { entities, recurrenceRules, type Entity } from "../src/db/schema.js";
import type { AuthConfig } from "../src/rest/auth.js";
import { buildServer } from "../src/rest/server.js";
import { EmbeddingService } from "../src/service/embedding.js";
import { update, write } from "../src/service/entities.js";
import { createProject } from "../src/service/projects.js";
import {
  createRecurrenceRule,
  getRecurrenceForTask,
  materializeScheduledRecurrences,
  MAX_OCCURRENCES_PER_RULE_PER_PASS,
  splitRecurrence,
  stopRecurrence,
  updateRecurrenceRule
} from "../src/service/recurrence.js";
import {
  assertUsableRRule,
  buildRRule,
  composeRRule,
  normalizeRRule,
  RecurrenceRuleError
} from "../src/service/rrule_guard.js";
import { DEFAULT_SCOPE as S } from "../src/service/scope.js";
import { MAX_VIRTUAL_WINDOW_DAYS, tasksRange } from "../src/service/tasks.js";
import { FORMAT_VERSION, importWorkspace } from "../src/service/transfer.js";
import { RecurrenceInput } from "../src/service/types.js";
import { createTestDb } from "./test_db.js";

/**
 * BOT-333. Each runaway rule below used to pin the event loop for seconds or
 * for good, so every refusal is also timed: a regression shows up as a slow
 * (or hanging) test, not only as a wrong status code.
 */

const { db, pool } = createTestDb();

const DAY = 86_400_000;
const QUICK_MS = 1000;
const MISSING_RULE = "00000000-0000-4000-8000-00000000dead";
/** Rules that made rrule spin: two without end, one until the year 9999. */
const RUNAWAY_RULES = [
  "FREQ=HOURLY;INTERVAL=2;BYHOUR=1",
  "FREQ=SECONDLY;INTERVAL=2;BYSECOND=1",
  "FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30"
];
/** A Tuesday, so a Monday-only rule stepping by 7 days never matches. */
const TUESDAY = new Date("2026-01-06T12:00:00Z");

function expectQuick(startedAt: number): void {
  expect(performance.now() - startedAt).toBeLessThan(QUICK_MS);
}

function noonUtc(daysFromToday: number): Date {
  const d = new Date();
  d.setUTCHours(12, 0, 0, 0);
  return new Date(d.getTime() + daysFromToday * DAY);
}

function tomorrowStart(): Date {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  return new Date(d.getTime() + DAY);
}

async function task(projectId: string | null, dueAt: Date | null, title = "Repeats"): Promise<Entity> {
  return write(S, db, {
    kind: "task",
    projectId,
    title,
    body: "",
    tags: [],
    status: "open",
    actorKind: "human",
    metadata: {},
    dueAt,
    priority: "none",
    pinned: false
  });
}

async function daily(projectId: string, dueAt: Date, title = "Repeats", rrule?: string) {
  const seed = await task(projectId, dueAt, title);
  const rule = await createRecurrenceRule(S, db, seed.id, {
    ...(rrule ? { rrule } : { preset: "daily" as const }),
    interval: 1,
    timezone: "UTC",
    allDay: true,
    anchor: "scheduled"
  });
  return { seed, rule };
}

async function ruleRow(id: string) {
  const [row] = await db.select().from(recurrenceRules).where(eq(recurrenceRules.id, id));
  return row!;
}

async function occurrencesOf(ruleId: string): Promise<Entity[]> {
  return db
    .select()
    .from(entities)
    .where(sql`${entities.metadata} -> 'recurrence' ->> 'ruleId' = ${ruleId}`)
    .orderBy(asc(entities.dueAt));
}

describe("RRULE guard", () => {
  it("refuses sub-daily frequencies, time-of-day parts and out-of-range values without evaluating them", () => {
    const refused = [
      ...RUNAWAY_RULES,
      "FREQ=MINUTELY;INTERVAL=2;BYMINUTE=1",
      "FREQ=HOURLY",
      "freq=hourly;interval=2;byhour=1",
      "RRULE:FREQ=SECONDLY",
      "FREQ=DAILY;BYHOUR=1",
      "FREQ=DAILY;BYMINUTE=1",
      "FREQ=DAILY;BYSECOND=1",
      "FREQ=YEARLY;BYMONTH=4,6;BYMONTHDAY=31",
      "FREQ=DAILY;INTERVAL=0",
      "FREQ=DAILY;INTERVAL=1000",
      "FREQ=DAILY;INTERVAL=1e9",
      "FREQ=DAILY;INTERVAL=-1",
      "FREQ=DAILY;COUNT=10001",
      "FREQ=DAILY;BYEASTER=0",
      "FREQ=DAILY;FREQ=HOURLY",
      "FREQ=DAILY;DTSTART=20260101T000000Z",
      "FREQ=DAILY;BYDAY=XX",
      "FREQ=DAILY;BYDAY=0MO",
      "FREQ=DAILY;BYMONTH=13",
      "FREQ=DAILY;BYMONTHDAY=32",
      "FREQ=YEARLY;BYWEEKNO=60",
      "FREQ=DAILY;UNTIL=soon",
      "FREQ=DAILY;INTERVAL",
      "INTERVAL=2",
      "NOT-A-RULE",
      "",
      `FREQ=DAILY;BYMONTHDAY=${Array.from({ length: 400 }, () => "1").join(",")}`
    ];
    for (const rrule of refused) {
      const startedAt = performance.now();
      expect(() => normalizeRRule(rrule), rrule).toThrow(RecurrenceRuleError);
      expect(() => assertUsableRRule(rrule, TUESDAY), rrule).toThrow(RecurrenceRuleError);
      expect(() => buildRRule({ rrule, dtstart: TUESDAY }), rrule).toThrow(RecurrenceRuleError);
      expectQuick(startedAt);
    }
    expect(new RecurrenceRuleError("x").statusCode).toBe(400);
  });

  it("accepts ordinary rules and stores them in one canonical form", () => {
    expect(normalizeRRule("rrule:freq=weekly;byday=mo,-1fr;")).toBe("FREQ=WEEKLY;BYDAY=MO,-1FR");
    expect(normalizeRRule("DTSTART:20260101T120000Z\nRRULE:FREQ=DAILY")).toBe("FREQ=DAILY");
    for (const rrule of [
      "FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29",
      "FREQ=MONTHLY;BYMONTHDAY=-1",
      "FREQ=MONTHLY;BYMONTH=2;BYMONTHDAY=30,-1",
      "FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1",
      "FREQ=WEEKLY;INTERVAL=999;WKST=SU;BYDAY=MO",
      "FREQ=DAILY;UNTIL=20301231T000000Z",
      "FREQ=DAILY;COUNT=10000",
      "FREQ=YEARLY;BYWEEKNO=20;BYDAY=MO",
      "FREQ=YEARLY;BYYEARDAY=-1"
    ]) {
      expect(assertUsableRRule(rrule, TUESDAY), rrule).toBe(rrule);
    }
  });

  it("stops a rule that never matches instead of walking to the year 9999", () => {
    for (const rrule of [
      "FREQ=DAILY;INTERVAL=7;BYDAY=MO",
      "FREQ=DAILY;BYSETPOS=2",
      "FREQ=MONTHLY;BYDAY=MO;BYSETPOS=300",
      "FREQ=MONTHLY;INTERVAL=2;BYMONTH=2",
      "FREQ=YEARLY;INTERVAL=4;BYMONTH=2;BYMONTHDAY=29"
    ]) {
      const startedAt = performance.now();
      expect(() => assertUsableRRule(rrule, TUESDAY), rrule).toThrow(/no occurrence within/);
      expect(() => buildRRule({ rrule, dtstart: TUESDAY }).first(TUESDAY), rrule).toThrow(RecurrenceRuleError);
      expect(() => buildRRule({ rrule, dtstart: TUESDAY }).between(TUESDAY, new Date(TUESDAY.getTime() + 30 * DAY), 50), rrule).toThrow(
        RecurrenceRuleError
      );
      expectQuick(startedAt);
    }
  });

  it("evaluates a supported rule exactly, within the requested count", () => {
    const mondays = buildRRule({ rrule: "FREQ=WEEKLY;BYDAY=MO", dtstart: TUESDAY });
    expect(mondays.first(TUESDAY)?.toISOString()).toBe("2026-01-12T12:00:00.000Z");
    expect(mondays.first(new Date("2026-01-12T12:00:00Z"))?.toISOString()).toBe("2026-01-19T12:00:00.000Z");
    const january = mondays.between(new Date("2026-01-01T00:00:00Z"), new Date("2026-02-01T00:00:00Z"), 100);
    expect(january.map((d) => d.toISOString().slice(0, 10))).toEqual(["2026-01-12", "2026-01-19", "2026-01-26"]);
    expect(mondays.between(new Date("2026-01-01T00:00:00Z"), new Date("2030-01-01T00:00:00Z"), 2)).toHaveLength(2);
    expect(mondays.between(TUESDAY, new Date("2030-01-01T00:00:00Z"), 0)).toEqual([]);

    const counted = buildRRule({ rrule: "FREQ=DAILY;COUNT=3", dtstart: TUESDAY });
    expect(counted.count).toBe(3);
    expect(counted.between(TUESDAY, new Date("2030-01-01T00:00:00Z"), 100)).toHaveLength(3);
    expect(counted.first(new Date("2026-01-08T12:00:00Z"))).toBeNull();
    expect(mondays.count).toBeNull();
  });

  it("refuses a start date too far back for the rule to reach today", () => {
    const startedAt = performance.now();
    expect(() => assertUsableRRule("FREQ=DAILY", new Date("1900-01-01T12:00:00Z"))).toThrow(RecurrenceRuleError);
    expectQuick(startedAt);
    expect(assertUsableRRule("FREQ=DAILY", new Date(Date.now() - 30 * 365 * DAY))).toBe("FREQ=DAILY");
    expect(assertUsableRRule("FREQ=YEARLY", new Date("1900-01-01T12:00:00Z"))).toBe("FREQ=YEARLY");
  });

  it("holds the preset form to the same checks, and has no hourly preset", () => {
    expect(composeRRule({ preset: "weekly", interval: 2, byWeekday: ["MO", "WE"] }, TUESDAY)).toBe(
      "FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE"
    );
    expect(() => composeRRule({ preset: "monthly", byMonth: [2], byMonthDay: [30] }, TUESDAY)).toThrow(
      RecurrenceRuleError
    );
    expect(RecurrenceInput.safeParse({ preset: "hourly" }).success).toBe(false);
    expect(RecurrenceInput.safeParse({ preset: "daily" }).success).toBe(true);
  });
});

describe("recurrence service hardening", () => {
  beforeEach(async () => {
    await db.execute(sql`
      TRUNCATE recurrence_exceptions, recurrence_rules, entities, edges, projects, tokens, sessions, workspace_settings
      RESTART IDENTITY CASCADE
    `);
  });

  it("refuses runaway rules on create, update and split with 400, quickly, and stores nothing", async () => {
    const p = await createProject(S, db, { key: "RUN", name: "Runaway" });
    const bare = await task(p.id, noonUtc(1));
    const { seed, rule } = await daily(p.id, noonUtc(1), "Healthy");

    for (const rrule of [...RUNAWAY_RULES, "FREQ=DAILY;INTERVAL=7;BYDAY=MO;COUNT=3;BYSETPOS=2"]) {
      const startedAt = performance.now();
      await expect(
        createRecurrenceRule(S, db, bare.id, { rrule, interval: 1, allDay: true, anchor: "scheduled" }),
        rrule
      ).rejects.toMatchObject({ statusCode: 400 });
      await expect(updateRecurrenceRule(S, db, rule.id, { rrule }), rrule).rejects.toMatchObject({ statusCode: 400 });
      await expect(splitRecurrence(S, db, rule.id, { rrule, interval: 1 }), rrule).rejects.toMatchObject({
        statusCode: 400
      });
      expectQuick(startedAt);
    }

    expect(await getRecurrenceForTask(S, db, bare.id)).toBeNull();
    expect(await ruleRow(rule.id)).toMatchObject({ rrule: rule.rrule, enabled: true, currentOccurrenceId: seed.id });
    expect(await db.select().from(recurrenceRules)).toHaveLength(1);
  });

  it("refuses a preset that can never fall on a real date", async () => {
    const p = await createProject(S, db, { key: "FEB", name: "February" });
    const bare = await task(p.id, noonUtc(1));
    await expect(
      createRecurrenceRule(S, db, bare.id, {
        preset: "yearly",
        interval: 1,
        byMonth: [2],
        byMonthDay: [30, 31],
        allDay: true,
        anchor: "scheduled"
      })
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it("answers 404 for a rule that does not exist and 409 for one with nothing to fork", async () => {
    await expect(updateRecurrenceRule(S, db, MISSING_RULE, { enabled: false })).rejects.toMatchObject({
      statusCode: 404
    });
    await expect(stopRecurrence(S, db, MISSING_RULE)).rejects.toMatchObject({ statusCode: 404 });
    await expect(splitRecurrence(S, db, MISSING_RULE, { preset: "daily", interval: 1 })).rejects.toMatchObject({
      statusCode: 404
    });

    const p = await createProject(S, db, { key: "FRK", name: "Fork" });
    const { rule } = await daily(p.id, noonUtc(1));
    await db.update(recurrenceRules).set({ currentOccurrenceId: null }).where(eq(recurrenceRules.id, rule.id));
    await expect(splitRecurrence(S, db, rule.id, { preset: "weekly", interval: 1 })).rejects.toMatchObject({
      statusCode: 409
    });
  });

  it("refuses a preview window longer than a year, and bounds what one rule contributes", async () => {
    const p = await createProject(S, db, { key: "WIN", name: "Window" });
    await daily(p.id, noonUtc(0));
    const from = new Date();

    for (const days of [MAX_VIRTUAL_WINDOW_DAYS + 2, 36_500, 3_000_000]) {
      const startedAt = performance.now();
      await expect(
        tasksRange(S, db, {
          from,
          to: new Date(from.getTime() + days * DAY),
          includeBacklog: false,
          includeDone: false,
          includeVirtualRecurrences: true
        }),
        `${days} days`
      ).rejects.toMatchObject({ statusCode: 400 });
      expectQuick(startedAt);
    }

    // The cap is on the future part of the range: history is not expanded.
    const year = await tasksRange(S, db, {
      from: new Date(from.getTime() - 3650 * DAY),
      to: new Date(from.getTime() + MAX_VIRTUAL_WINDOW_DAYS * DAY - 60_000),
      includeBacklog: false,
      includeDone: false,
      includeVirtualRecurrences: true
    });
    expect(year.virtualOccurrences.length).toBeGreaterThan(360);
    expect(year.virtualOccurrences.length).toBeLessThanOrEqual(MAX_VIRTUAL_WINDOW_DAYS);

    // Without previews the same long range is an ordinary read.
    const plain = await tasksRange(S, db, {
      from,
      to: new Date(from.getTime() + 36_500 * DAY),
      includeBacklog: false,
      includeDone: false,
      includeVirtualRecurrences: false
    });
    expect(plain.virtualOccurrences).toEqual([]);
  });

  it("previews nothing for a stored rule it cannot evaluate, and still serves the others", async () => {
    const p = await createProject(S, db, { key: "LEG", name: "Legacy" });
    const legacy = await daily(p.id, noonUtc(0), "Legacy hourly");
    const never = await daily(p.id, noonUtc(0), "Never matches");
    const healthy = await daily(p.id, noonUtc(0), "Healthy");
    await db
      .update(recurrenceRules)
      .set({ rrule: "FREQ=HOURLY;INTERVAL=2;BYHOUR=1" })
      .where(eq(recurrenceRules.id, legacy.rule.id));
    await db
      .update(recurrenceRules)
      .set({ rrule: "FREQ=DAILY;BYSETPOS=2" })
      .where(eq(recurrenceRules.id, never.rule.id));

    const startedAt = performance.now();
    const range = await tasksRange(S, db, {
      from: new Date(),
      to: new Date(Date.now() + 7 * DAY),
      includeBacklog: false,
      includeDone: false,
      includeVirtualRecurrences: true
    });
    expectQuick(startedAt);
    expect(range.virtualOccurrences.length).toBeGreaterThanOrEqual(6);
    expect(new Set(range.virtualOccurrences.map((v) => v.ruleId))).toEqual(new Set([healthy.rule.id]));
  });

  it("creates only the latest occurrences of a far-backdated series and skips the older misses", async () => {
    const p = await createProject(S, db, { key: "OLD", name: "Backdated" });
    const { rule } = await daily(p.id, noonUtc(-400));

    const created = await materializeScheduledRecurrences(db, tomorrowStart(), 500);
    expect(created).toHaveLength(MAX_OCCURRENCES_PER_RULE_PER_PASS);
    expect(created.map((e) => e.dueAt?.toISOString())).toEqual(
      Array.from({ length: MAX_OCCURRENCES_PER_RULE_PER_PASS }, (_, i) =>
        noonUtc(i + 1 - MAX_OCCURRENCES_PER_RULE_PER_PASS).toISOString()
      )
    );
    const after = await ruleRow(rule.id);
    // The seed plus the 400 days owed since: skipped misses still count.
    expect(after.generatedCount).toBe(401);
    expect(after.nextOccurrenceAt?.toISOString()).toBe(noonUtc(1).toISOString());
    expect(after.currentOccurrenceId).toBe(created.at(-1)!.id);
    expect((created.at(-1)!.metadata as { recurrence: { occurrenceIndex: number } }).recurrence.occurrenceIndex).toBe(401);

    expect(await materializeScheduledRecurrences(db, tomorrowStart(), 500)).toHaveLength(0);
    expect(await db.select().from(entities).where(eq(entities.projectId, p.id))).toHaveLength(
      MAX_OCCURRENCES_PER_RULE_PER_PASS + 1
    );
  });

  it("keeps COUNT exact when a series is fast-forwarded", async () => {
    const p = await createProject(S, db, { key: "CNT", name: "Counted" });
    const short = await daily(p.id, noonUtc(-400), "Five in all", "FREQ=DAILY;COUNT=5");
    const long = await daily(p.id, noonUtc(-400), "Fifty in all", "FREQ=DAILY;COUNT=50");

    await materializeScheduledRecurrences(db, tomorrowStart(), 500);
    await materializeScheduledRecurrences(db, tomorrowStart(), 500);

    const shortRows = await occurrencesOf(short.rule.id);
    expect(shortRows.map((e) => e.dueAt?.toISOString())).toEqual(
      Array.from({ length: 5 }, (_, i) => noonUtc(i - 400).toISOString())
    );
    const longRows = await occurrencesOf(long.rule.id);
    // The seed and the last ten of the fifty.
    expect(longRows.map((e) => e.dueAt?.toISOString())).toEqual([
      noonUtc(-400).toISOString(),
      ...Array.from({ length: 10 }, (_, i) => noonUtc(i - 400 + 40).toISOString())
    ]);
    expect(await ruleRow(long.rule.id)).toMatchObject({ generatedCount: 50, nextOccurrenceAt: null });
  });

  it("shares one pass between rules instead of spending it all on the first", async () => {
    const p = await createProject(S, db, { key: "FAIR", name: "Fair" });
    const first = await daily(p.id, noonUtc(-90), "Oldest");
    const second = await daily(p.id, noonUtc(-60), "Middle");
    const third = await daily(p.id, noonUtc(-30), "Newest");
    const perRule = async () =>
      Promise.all([first, second, third].map(async ({ rule }) => (await occurrencesOf(rule.id)).length - 1));

    const pass = await materializeScheduledRecurrences(db, tomorrowStart(), 25);
    expect(pass).toHaveLength(25);
    expect(await perRule()).toEqual([10, 10, 5]);

    // The rule the budget cut short is finished by the next pass, oldest first, with no gap.
    await materializeScheduledRecurrences(db, tomorrowStart(), 25);
    expect(await perRule()).toEqual([10, 10, 10]);
    expect((await occurrencesOf(third.rule.id)).slice(1).map((e) => e.dueAt?.toISOString())).toEqual(
      Array.from({ length: 10 }, (_, i) => noonUtc(i - 9).toISOString())
    );
  });

  it("ends a rule it cannot evaluate and still materializes the rest", async () => {
    const p = await createProject(S, db, { key: "BRK", name: "Broken" });
    const hourly = await daily(p.id, noonUtc(-5), "Legacy hourly");
    const never = await daily(p.id, noonUtc(-4), "Never matches");
    const healthy = await daily(p.id, noonUtc(-1), "Healthy");
    await db
      .update(recurrenceRules)
      .set({ rrule: "FREQ=HOURLY;INTERVAL=2;BYHOUR=1" })
      .where(eq(recurrenceRules.id, hourly.rule.id));
    await db
      .update(recurrenceRules)
      .set({ rrule: "FREQ=DAILY;BYSETPOS=2" })
      .where(eq(recurrenceRules.id, never.rule.id));

    const failed: string[] = [];
    const startedAt = performance.now();
    const created = await materializeScheduledRecurrences(db, tomorrowStart(), 500, {
      onRuleError: (ruleId, err) => {
        expect(err).toBeInstanceOf(RecurrenceRuleError);
        failed.push(ruleId);
      }
    });
    expectQuick(startedAt);

    expect(new Set(failed)).toEqual(new Set([hourly.rule.id, never.rule.id]));
    expect(created.map((e) => e.title)).toEqual(["Healthy"]);
    expect(created[0]!.dueAt?.toISOString()).toBe(noonUtc(0).toISOString());
    for (const broken of [hourly, never]) {
      const row = await ruleRow(broken.rule.id);
      expect(row).toMatchObject({ enabled: false, nextOccurrenceAt: null });
      expect(row.endedAt).not.toBeNull();
      expect(await occurrencesOf(broken.rule.id)).toHaveLength(1);
    }

    // Ended rules are out of the queue: the next pass has nothing to report.
    const again: string[] = [];
    await materializeScheduledRecurrences(db, tomorrowStart(), 500, { onRuleError: (id) => again.push(id) });
    expect(again).toEqual([]);
  });

  it("carries on past a rule that throws for any other reason, and retries it later", async () => {
    const p = await createProject(S, db, { key: "THR", name: "Throws" });
    const cursed = await daily(p.id, noonUtc(-3), "Cursed");
    const healthy = await daily(p.id, noonUtc(-1), "Healthy");
    await db.execute(sql`
      CREATE OR REPLACE FUNCTION bot333_refuse_cursed() RETURNS trigger AS $$
      BEGIN
        IF NEW.title = 'Cursed' THEN RAISE EXCEPTION 'bot333 simulated insert failure'; END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql
    `);
    await db.execute(sql`DROP TRIGGER IF EXISTS bot333_refuse_cursed ON entities`);
    await db.execute(sql`
      CREATE TRIGGER bot333_refuse_cursed BEFORE INSERT ON entities
      FOR EACH ROW EXECUTE FUNCTION bot333_refuse_cursed()
    `);
    try {
      const failed: string[] = [];
      const created = await materializeScheduledRecurrences(db, tomorrowStart(), 500, {
        onRuleError: (ruleId) => failed.push(ruleId)
      });
      expect(failed).toEqual([cursed.rule.id]);
      expect(created.map((e) => e.title)).toEqual(["Healthy"]);
      // Not an RRULE problem, so the rule is left as it was for the next pass.
      expect(await ruleRow(cursed.rule.id)).toMatchObject({
        enabled: true,
        generatedCount: 1,
        currentOccurrenceId: cursed.seed.id
      });
      expect(await ruleRow(healthy.rule.id)).toMatchObject({ generatedCount: 2 });

      // Without a hook the sweep is just as isolated.
      await expect(materializeScheduledRecurrences(db, tomorrowStart(), 500)).resolves.toEqual([]);
    } finally {
      await db.execute(sql`DROP TRIGGER IF EXISTS bot333_refuse_cursed ON entities`);
      await db.execute(sql`DROP FUNCTION IF EXISTS bot333_refuse_cursed()`);
    }

    const recovered = await materializeScheduledRecurrences(db, tomorrowStart(), 500);
    expect(recovered.map((e) => e.title)).toEqual(["Cursed", "Cursed", "Cursed"]);
  });

  it("lets an occurrence be completed when its stored rule can no longer be evaluated", async () => {
    const p = await createProject(S, db, { key: "END", name: "Ends" });
    const seed = await task(p.id, noonUtc(0), "Legacy completion series");
    const rule = await createRecurrenceRule(S, db, seed.id, {
      preset: "daily",
      interval: 1,
      timezone: "UTC",
      allDay: true,
      anchor: "completion"
    });
    await db
      .update(recurrenceRules)
      .set({ rrule: "FREQ=HOURLY;INTERVAL=2;BYHOUR=1" })
      .where(eq(recurrenceRules.id, rule.id));

    const startedAt = performance.now();
    const done = await update(S, db, seed.id, { status: "done" });
    expectQuick(startedAt);
    expect(done.status).toBe("done");
    const row = await ruleRow(rule.id);
    expect(row).toMatchObject({ enabled: false, currentOccurrenceId: null, nextOccurrenceAt: null });
    expect(row.endedAt).not.toBeNull();
    expect(await db.select().from(entities).where(eq(entities.projectId, p.id))).toHaveLength(1);

    // Switching it back on means giving it a rule that is supported.
    await expect(updateRecurrenceRule(S, db, rule.id, { enabled: true })).rejects.toMatchObject({ statusCode: 400 });
    await expect(updateRecurrenceRule(S, db, rule.id, { enabled: false })).resolves.toMatchObject({ enabled: false });
  });

  it("leaves unusable rules out of an import and reports each as a conflict", async () => {
    const at = "2031-02-03T04:05:06.789Z";
    const dtstart = noonUtc(-2).toISOString();
    const header = JSON.stringify({
      type: "header",
      formatVersion: FORMAT_VERSION,
      botnoteVersion: "test",
      exportedAt: "",
      workspace: { id: "elsewhere" }
    });
    const bad = [
      ...RUNAWAY_RULES,
      "FREQ=MINUTELY",
      "FREQ=DAILY;BYHOUR=3",
      "FREQ=DAILY;INTERVAL=7;BYDAY=FR;BYSETPOS=2",
      "FREQ=DAILY;INTERVAL=100000",
      "garbage",
      `FREQ=DAILY;BYMONTHDAY=${"1,".repeat(600)}1`
    ];
    const taskIds = [...bad, "good"].map(() => randomUUID());
    const ruleIds = taskIds.map(() => randomUUID());
    const goodRule = ruleIds.at(-1)!;
    const dump = [
      header,
      ...taskIds.map((id, i) =>
        JSON.stringify({ type: "entity", id, kind: "task", title: `Imported ${i}`, dueAt: dtstart, createdAt: at, updatedAt: at })
      ),
      ...[...bad, "FREQ=DAILY"].map((rrule, i) =>
        JSON.stringify({
          type: "recurrence_rule",
          id: ruleIds[i],
          seriesId: taskIds[i],
          currentOccurrenceId: taskIds[i],
          enabled: true,
          rrule,
          dtstart,
          anchor: "scheduled",
          nextOccurrenceAt: noonUtc(-1).toISOString(),
          createdAt: at,
          updatedAt: at
        })
      )
    ];

    const startedAt = performance.now();
    const report = await importWorkspace(S, db, dump);
    expectQuick(startedAt);

    expect(report.counts.recurrence_rule).toEqual({ imported: 1, skipped: 0, conflicts: bad.length });
    expect(report.counts.entity.imported).toBe(taskIds.length);
    expect(report.conflicts.map((c) => c.id)).toEqual(ruleIds.slice(0, -1));
    expect(report.conflicts.every((c) => c.type === "recurrence_rule" && c.reason.length > 0)).toBe(true);
    expect((await db.select().from(recurrenceRules)).map((r) => r.id)).toEqual([goodRule]);

    // What did get in is safe for the startup materializer.
    const failed: string[] = [];
    const created = await materializeScheduledRecurrences(db, tomorrowStart(), 500, {
      onRuleError: (id) => failed.push(id)
    });
    expect(failed).toEqual([]);
    expect(created).toHaveLength(2);

    // Importing again changes nothing: the good rule is skipped, the bad ones refused again.
    const again = await importWorkspace(S, db, dump);
    expect(again.counts.recurrence_rule).toEqual({ imported: 0, skipped: 1, conflicts: bad.length });
  });

  it("keeps metadata.recurrence for the server: a caller's value is dropped and the stored one survives", async () => {
    const p = await createProject(S, db, { key: "META", name: "Metadata" });
    const { seed, rule } = await daily(p.id, noonUtc(1));
    const planted = { ruleId: rule.id, seriesId: seed.id, role: "occurrence" };

    const fresh = await write(S, db, {
      kind: "task",
      projectId: p.id,
      title: "Not part of the series",
      body: "",
      tags: [],
      status: "open",
      actorKind: "human",
      metadata: { keep: 1, recurrence: planted },
      dueAt: noonUtc(2),
      priority: "none",
      pinned: false
    });
    expect(fresh.metadata).toEqual({ keep: 1 });
    expect(await getRecurrenceForTask(S, db, fresh.id)).toBeNull();

    const patched = await update(S, db, fresh.id, { metadata: { keep: 2, recurrence: planted } });
    expect(patched.metadata).toEqual({ keep: 2 });

    // On a real occurrence the marker outlives a metadata replacement.
    const marker = (await ruleRowOccurrence(seed.id)).recurrence;
    const edited = await update(S, db, seed.id, {
      metadata: { note: "x", recurrence: { ruleId: MISSING_RULE, seriesId: fresh.id } }
    });
    expect(edited.metadata).toEqual({ note: "x", recurrence: marker });
    expect((await getRecurrenceForTask(S, db, seed.id))?.rule.id).toBe(rule.id);
  });
});

async function ruleRowOccurrence(taskId: string): Promise<{ recurrence: Record<string, unknown> }> {
  const [row] = await db.select().from(entities).where(eq(entities.id, taskId));
  return row!.metadata as { recurrence: Record<string, unknown> };
}

describe("recurrence across members", () => {
  const embedding = new EmbeddingService(db);
  const CLIENT = "203.0.113.9";
  const auth: AuthConfig = { required: true, trustLocalhost: true, trustedProxies: ["loopback"] };
  const SECRET = "zebrafinch";
  type Who = { cookie?: string };

  let server: FastifyInstance;
  let ann: Who;
  let ben: Who;
  let annTask: { id: string };
  let annRule: { id: string; rrule: string; seriesId: string };
  let sharedProject: { id: string };

  async function reset() {
    await db.execute(sql`TRUNCATE users, tokens, sessions, projects, entities RESTART IDENTITY CASCADE`);
  }

  function call(method: "GET" | "POST" | "PATCH", url: string, who: Who, payload?: unknown) {
    return server.inject({
      method,
      url,
      remoteAddress: CLIENT,
      ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
      ...(who.cookie ? { cookies: { botnote_session: who.cookie } } : {})
    });
  }

  async function ok<T = any>(res: ReturnType<typeof call>): Promise<T> {
    const r = await res;
    expect(r.statusCode, r.body).toBeLessThan(300);
    return r.json() as T;
  }

  function cookieOf(res: Awaited<ReturnType<typeof call>>): string {
    const cookie = res.cookies.find((c) => c.name === "botnote_session");
    expect(cookie).toBeDefined();
    return cookie!.value;
  }

  const tomorrow = () => noonUtc(1).toISOString();

  async function annRuleNow() {
    return ok<{ rule: Record<string, unknown>; currentOccurrence: { id: string } | null }>(
      call("GET", `/v1/tasks/${annTask.id}/recurrence`, ann)
    );
  }

  beforeAll(async () => {
    delete process.env.BOTNOTE_PASSWORD;
    await reset();
    server = await buildServer({ db, embedding, logLevel: "silent", auth });
    await server.ready();

    const setup = await call("POST", "/v1/auth/setup", {}, { email: "ann@example.com", password: "correct horse battery" });
    expect(setup.statusCode, setup.body).toBe(200);
    ann = { cookie: cookieOf(setup) };
    const invite = await ok(call("POST", "/v1/invites", ann, {}));
    const joined = await call("POST", "/v1/auth/invite/accept", {}, {
      token: invite.token,
      email: "ben@example.com",
      name: "Ben",
      password: "another long password"
    });
    expect(joined.statusCode, joined.body).toBe(200);
    ben = { cookie: cookieOf(joined) };

    const priv = await ok(call("POST", "/v1/projects", ann, { key: "PRIV", name: "Ann private" }));
    sharedProject = await ok(call("POST", "/v1/projects", ann, { key: "HOME", name: "Home", visibility: "shared" }));
    annTask = await ok(
      call("POST", "/v1/tasks", ann, { projectId: priv.id, title: `Water the ${SECRET}`, dueAt: tomorrow() })
    );
    annRule = await ok(call("POST", `/v1/tasks/${annTask.id}/recurrence`, ann, { rrule: "FREQ=WEEKLY;BYDAY=MO" }));
  });

  afterAll(async () => {
    await server?.close();
    await reset();
  });

  it("drops a planted metadata.recurrence on create and update", async () => {
    const planted = { ruleId: annRule.id, seriesId: annTask.id, role: "occurrence", occurrenceIndex: 1 };
    const created = await ok(
      call("POST", "/v1/tasks", ben, { title: "Ben plants on create", dueAt: tomorrow(), metadata: { mine: true, recurrence: planted } })
    );
    expect(created.metadata).toEqual({ mine: true });

    const patched = await ok(call("PATCH", `/v1/entities/${created.id}`, ben, { metadata: { recurrence: planted } }));
    expect(patched.metadata).toEqual({});

    const read = await call("GET", `/v1/tasks/${created.id}/recurrence`, ben);
    expect(read.statusCode).toBe(404);
    expect(read.body).not.toContain(SECRET);
  });

  it("never follows a marker to a rule the caller cannot see, even one already in the database", async () => {
    const benTask = await ok(call("POST", "/v1/tasks", ben, { title: "Ben's own task", dueAt: tomorrow() }));
    // A row written before the field was reserved, or straight into the database.
    await db
      .update(entities)
      .set({ metadata: { recurrence: { ruleId: annRule.id, seriesId: annTask.id, role: "occurrence" } } })
      .where(eq(entities.id, benTask.id));
    const before = await annRuleNow();

    const read = await call("GET", `/v1/tasks/${benTask.id}/recurrence`, ben);
    expect(read.statusCode, read.body).toBe(404);
    expect(read.body).not.toContain(SECRET);
    expect(read.body).not.toContain(annRule.id);

    const skip = await call("POST", `/v1/tasks/${benTask.id}/skip-occurrence`, ben, {});
    expect(skip.statusCode, skip.body).toBe(409);

    for (const [method, url, body] of [
      ["PATCH", `/v1/recurrences/${annRule.id}`, { rrule: "FREQ=DAILY" }],
      ["POST", `/v1/recurrences/${annRule.id}/stop`, {}],
      ["POST", `/v1/recurrences/${annRule.id}/split`, { rrule: "FREQ=DAILY" }]
    ] as const) {
      const res = await call(method, url, ben, body);
      expect(res.statusCode, `${method} ${url}: ${res.body}`).toBe(404);
      expect(res.body).not.toContain(SECRET);
    }

    // Completing the planted task advances nothing of Ann's.
    await ok(call("PATCH", `/v1/entities/${benTask.id}`, ben, { status: "done" }));
    expect(await annRuleNow()).toEqual(before);
    expect(before.currentOccurrence?.id).toBe(annTask.id);
  });

  it("gives a planted task its own rule instead of rewriting the one it points at", async () => {
    const benTask = await ok(call("POST", "/v1/tasks", ben, { title: "Ben hijack attempt", dueAt: tomorrow() }));
    await db
      .update(entities)
      .set({ metadata: { recurrence: { ruleId: annRule.id, seriesId: annTask.id, role: "occurrence" } } })
      .where(eq(entities.id, benTask.id));
    const before = await annRuleNow();

    const benRule = await ok(call("POST", `/v1/tasks/${benTask.id}/recurrence`, ben, { rrule: "FREQ=DAILY" }));
    expect(benRule.id).not.toBe(annRule.id);
    expect(benRule).toMatchObject({ seriesId: benTask.id, currentOccurrenceId: benTask.id, rrule: "FREQ=DAILY" });

    expect(await annRuleNow()).toEqual(before);
    expect(before.rule).toMatchObject({ id: annRule.id, rrule: "FREQ=WEEKLY;BYDAY=MO", seriesId: annTask.id });
    const mine = await ok(call("GET", `/v1/tasks/${benTask.id}/recurrence`, ben));
    expect(mine.rule.id).toBe(benRule.id);
  });

  it("does not return a current occurrence the caller cannot see", async () => {
    const series = await ok(
      call("POST", "/v1/tasks", ann, { projectId: sharedProject.id, title: "Shared series", dueAt: tomorrow() })
    );
    const rule = await ok(call("POST", `/v1/tasks/${series.id}/recurrence`, ann, { rrule: "FREQ=DAILY" }));
    const hidden = await ok(call("POST", "/v1/tasks", ann, { title: `Private ${SECRET} occurrence`, dueAt: tomorrow() }));
    await db.update(recurrenceRules).set({ currentOccurrenceId: hidden.id }).where(eq(recurrenceRules.id, rule.id));

    const asBen = await call("GET", `/v1/tasks/${series.id}/recurrence`, ben);
    expect(asBen.statusCode, asBen.body).toBe(200);
    expect(asBen.body).not.toContain(SECRET);
    expect(asBen.json().currentOccurrence).toBeNull();

    const asAnn = await ok(call("GET", `/v1/tasks/${series.id}/recurrence`, ann));
    expect(asAnn.currentOccurrence.id).toBe(hidden.id);
  });

  it("answers 4xx, never 500, for missing rules, runaway rules and oversized previews", async () => {
    for (const [method, url, body] of [
      ["PATCH", `/v1/recurrences/${MISSING_RULE}`, { enabled: false }],
      ["POST", `/v1/recurrences/${MISSING_RULE}/stop`, {}],
      ["POST", `/v1/recurrences/${MISSING_RULE}/split`, { rrule: "FREQ=DAILY" }]
    ] as const) {
      const res = await call(method, url, ann, body);
      expect(res.statusCode, `${method} ${url}: ${res.body}`).toBe(404);
    }

    const bare = await ok(call("POST", "/v1/tasks", ann, { title: "No rule yet", dueAt: tomorrow() }));
    for (const rrule of RUNAWAY_RULES) {
      const startedAt = performance.now();
      const res = await call("POST", `/v1/tasks/${bare.id}/recurrence`, ann, { rrule });
      expectQuick(startedAt);
      expect(res.statusCode, `${rrule}: ${res.body}`).toBe(400);
      expect(res.json().message).toContain("invalid rrule");
    }
    expect((await call("POST", `/v1/tasks/${bare.id}/recurrence`, ann, { preset: "hourly" })).statusCode).toBe(400);
    expect((await call("GET", `/v1/tasks/${bare.id}/recurrence`, ann)).statusCode).toBe(404);

    const startedAt = performance.now();
    const range = await call("POST", "/v1/tasks/range", ann, {
      from: new Date().toISOString(),
      to: new Date(Date.now() + 100 * 365 * DAY).toISOString(),
      includeVirtualRecurrences: true
    });
    expectQuick(startedAt);
    expect(range.statusCode, range.body).toBe(400);
  });
});

afterAll(async () => {
  await pool.end();
});

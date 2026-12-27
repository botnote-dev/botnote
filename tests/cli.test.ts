import { sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { execFile } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseArgs, UsageError } from "../packages/cli/src/args.js";
import { colorEnabled, formatRows, makePaint, parseStatus, statusWord } from "../packages/cli/src/format.js";
import { buildServer } from "../src/rest/server.js";
import { EmbeddingService } from "../src/service/embedding.js";
import { createTestDb, ensureOwner } from "./test_db.js";

const ROOT = path.resolve(import.meta.dirname, "..");

const { db, pool } = createTestDb();
const embedding = new EmbeddingService(db);

let server: FastifyInstance;
let baseUrl: string;
const scratch = mkdtempSync(path.join(tmpdir(), "botnote-cli-"));

interface Run {
  status: number;
  stdout: string;
  stderr: string;
}

function cliWith(env: Record<string, string>, ...args: string[]): Promise<Run> {
  return new Promise((resolve) => {
    execFile(
      path.join(ROOT, "node_modules/.bin/tsx"),
      [path.join(ROOT, "packages/cli/src/bin.ts"), ...args],
      { env: { PATH: process.env.PATH ?? "", XDG_CONFIG_HOME: scratch, HOME: scratch, BOTNOTE_URL: baseUrl, ...env } },
      (error, stdout, stderr) =>
        resolve({ status: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout, stderr })
    );
  });
}

const cli = (...args: string[]) => cliWith({}, ...args);

async function post<T>(route: string, body: unknown): Promise<T> {
  const res = await fetch(`${baseUrl}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
  if (!res.ok) throw new Error(`${route} -> ${res.status}: ${await res.text()}`);
  return (await res.json()) as T;
}

interface Created {
  id: string;
  sequenceId: number | null;
  projectId: string | null;
  kind: string;
  status: string;
  title: string | null;
  body: string;
  pinned: boolean;
}

let alpha: { id: string };
let beta: { id: string };
let parent: Created;

beforeAll(async () => {
  await db.execute(sql`
    TRUNCATE recurrence_exceptions, recurrence_rules, entities, edges, projects, tokens, sessions
    RESTART IDENTITY CASCADE
  `);
  await ensureOwner(db);
  server = await buildServer({ db, embedding, logLevel: "warn" });
  await server.listen({ port: 0, host: "127.0.0.1" });
  const addr = server.server.address();
  if (typeof addr !== "object" || addr === null) throw new Error("could not derive REST baseUrl");
  baseUrl = `http://127.0.0.1:${addr.port}`;

  alpha = await post("/v1/projects", { key: "ALPHA", name: "Alpha project" });
  beta = await post("/v1/projects", { key: "BETA", name: "Beta project" });
  // ALPHA-1 .. ALPHA-5
  parent = await post("/v1/tasks", {
    projectId: alpha.id,
    title: "Ship the importer",
    body: "Parents must exist first.\nSecond line.",
    status: "in_progress",
    priority: "high",
    dueAt: "2031-03-04T12:00:00Z",
    tags: ["import", "cli"]
  });
  await post("/v1/tasks", { projectId: alpha.id, title: "Order the rows", parentId: parent.id, status: "done" });
  await post("/v1/tasks", { projectId: alpha.id, title: "Write the report", parentId: parent.id });
  await post("/v1/tasks", { projectId: alpha.id, title: "Dropped idea", status: "rejected" });
  await post("/v1/notes", { projectId: alpha.id, body: "Importer memory: ids are stable", pinned: true });
  // BETA-1, BETA-2
  await post("/v1/tasks", { projectId: beta.id, title: "Beta started", status: "in_progress" });
  await post("/v1/tasks", { projectId: beta.id, title: "Beta waiting", dueAt: "2020-01-02T12:00:00Z" });
  for (let i = 1; i <= 7; i++) {
    await post(`/v1/entities/${parent.id}/worklog`, { body: `progress entry ${i}`, actorKind: "agent" });
  }
}, 30000);

afterAll(async () => {
  await server?.close();
  await pool.end();
}, 15000);

describe("botnote CLI", () => {
  it("show prints a task with its fields, body, sub-tasks and latest worklog", async () => {
    const [shown, two, json] = await Promise.all([
      cli("show", "alpha-1"),
      cli("show", "ALPHA-1", "--worklog", "2"),
      cli("show", "ALPHA-1", "--json", "--worklog", "1")
    ]);
    expect(shown.status).toBe(0);
    expect(shown.stdout).toContain("ALPHA-1  Ship the importer");
    expect(shown.stdout).toMatch(/status\s+in progress/);
    expect(shown.stdout).toMatch(/due\s+2031-03-04/);
    expect(shown.stdout).toMatch(/priority\s+high/);
    expect(shown.stdout).toMatch(/tags\s+import, cli/);
    expect(shown.stdout).toMatch(/project\s+ALPHA — Alpha project/);
    expect(shown.stdout).toContain("Parents must exist first.\nSecond line.");
    expect(shown.stdout).toContain("Sub-tasks (2)");
    expect(shown.stdout).toContain("[done]        ALPHA-2 Order the rows");
    expect(shown.stdout).toContain("[open]        ALPHA-3 Write the report");
    expect(shown.stdout).toContain("Worklog (latest 5 of 7)");
    expect(shown.stdout).toContain("progress entry 7");
    expect(shown.stdout).toContain("progress entry 3");
    expect(shown.stdout).not.toContain("progress entry 2");

    expect(two.stdout).toContain("Worklog (latest 2 of 7)");
    expect(two.stdout).toContain("progress entry 6");
    expect(two.stdout).not.toContain("progress entry 5");

    const parsed = JSON.parse(json.stdout) as {
      entity: { id: string };
      project: { key: string };
      children: unknown[];
      worklog: Array<{ body: string }>;
    };
    expect(parsed.entity.id).toBe(parent.id);
    expect(parsed.project.key).toBe("ALPHA");
    expect(parsed.children).toHaveLength(2);
    expect(parsed.worklog.map((w) => w.body)).toEqual(["progress entry 7"]);
  }, 30000);

  it("show names the parent of a sub-task and works for a memory", async () => {
    const [child, memory] = await Promise.all([cli("show", "ALPHA-2"), cli("show", "ALPHA-5")]);
    expect(child.stdout).toMatch(/status\s+done/);
    expect(child.stdout).toMatch(/due\s+no date/);
    expect(child.stdout).toMatch(/parent\s+ALPHA-1 Ship the importer/);
    expect(memory.status).toBe(0);
    expect(memory.stdout).toContain("ALPHA-5  Importer memory: ids are stable");
    expect(memory.stdout).toMatch(/kind\s+memory/);
    expect(memory.stdout).toMatch(/pinned\s+yes/);
    expect(memory.stdout).not.toMatch(/status/);
  }, 30000);

  it("tasks lists unfinished tasks and honours --project, --status, --all and --limit", async () => {
    const [plain, project, all, status, cancelled, limited, limitedJson] = await Promise.all([
      cli("tasks"),
      cli("tasks", "--project", "alpha"),
      cli("tasks", "--project", "ALPHA", "--all"),
      cli("tasks", "--status", "in_progress", "--project", "BETA"),
      cli("tasks", "--status", "cancelled"),
      cli("tasks", "--limit", "2"),
      cli("tasks", "--project", "ALPHA", "--all", "--limit", "1", "--json")
    ]);
    expect(plain.status).toBe(0);
    expect(plain.stdout.trimEnd().split("\n")).toEqual([
      "[open]        BETA-2  Beta waiting (due 2020-01-02 · Owner)",
      "[in progress] BETA-1  Beta started (Owner)",
      "[open]        ALPHA-3 Write the report (Owner)",
      "[in progress] ALPHA-1 Ship the importer (due 2031-03-04 · high · Owner)"
    ]);

    expect(project.stdout).toContain("ALPHA-1");
    expect(project.stdout).toContain("ALPHA-3");
    expect(project.stdout).not.toContain("BETA");
    expect(project.stdout).not.toContain("ALPHA-2");
    expect(project.stdout).not.toContain("ALPHA-4");

    expect(all.stdout).toContain("[done]        ALPHA-2 Order the rows");
    expect(all.stdout).toContain("[cancelled]   ALPHA-4 Dropped idea");
    expect(all.stdout).not.toContain("ALPHA-5");

    expect(status.stdout.trim()).toBe("[in progress] BETA-1 Beta started (Owner)");
    expect(cancelled.stdout.trim()).toBe("[cancelled]   ALPHA-4 Dropped idea (Owner)");

    expect(limited.stdout.trimEnd().split("\n")).toEqual([
      "[open]        BETA-2 Beta waiting (due 2020-01-02 · Owner)",
      "[in progress] BETA-1 Beta started (Owner)",
      "… more not shown — raise --limit or narrow with --project KEY"
    ]);

    const rows = JSON.parse(limitedJson.stdout) as Array<{ title: string; status: string }>;
    expect(rows.map((r) => r.title)).toEqual(["Dropped idea"]);
    expect(rows[0]!.status).toBe("rejected");
    expect(limitedJson.stderr).toContain("3 more not shown");
  }, 30000);

  it("rejects unknown flags, unknown projects and bad values in plain words", async () => {
    const [flag, project, status, limit, missing, missingProject, verbose, debug, trash] = await Promise.all([
      cli("tasks", "--stauts", "open"),
      cli("tasks", "--project", "NOPE"),
      cli("tasks", "--status", "finished"),
      cli("tasks", "--limit", "many"),
      cli("show", "ALPHA-999"),
      cli("show", "NOPE-1"),
      cli("show", "ALPHA-999", "--verbose"),
      cliWith({ BOTNOTE_DEBUG: "1" }, "done", "ALPHA-999"),
      cli("delete", "ALPHA-999")
    ]);
    expect(flag.status).toBe(2);
    expect(flag.stdout).toBe("");
    expect(flag.stderr.trim()).toBe(
      "unknown flag --stauts for `botnote tasks` — valid flags: --all, --json, --limit, --project, --status (plus --verbose, --help)"
    );
    expect(project.status).toBe(1);
    expect(project.stderr.trim()).toBe("project NOPE not found — projects: ALPHA, BETA");
    expect(status.status).toBe(1);
    expect(status.stderr).toContain("--status must be one of: open, in_progress, done, cancelled; got finished");
    expect(limit.status).toBe(2);
    expect(limit.stderr).toContain("--limit expects a whole number");

    expect(missing.status).toBe(1);
    expect(missing.stderr.trim()).toBe("ALPHA-999 not found");
    expect(missingProject.stderr.trim()).toBe("project NOPE not found — projects: ALPHA, BETA");
    const raw = 'GET /v1/projects/by-key/ALPHA/entities/by-seq/999 -> 404: {"error":"not_found"}';
    expect(verbose.stderr).toBe(`ALPHA-999 not found\n  ${raw}\n`);
    expect(debug.stderr).toBe(`ALPHA-999 not found\n  ${raw}\n`);
    expect(trash.stderr.trim()).toBe("✗ ALPHA-999 not found");
  }, 30000);

  it("refuses to create a task or memory without a project unless --no-project is given", async () => {
    const refusedTask = await cli("task", "Orphan task");
    expect(refusedTask.status).toBe(1);
    expect(refusedTask.stderr.trim()).toBe(
      "which project? Pass --project KEY (projects: ALPHA, BETA), or --no-project to file this task outside any project"
    );
    const refusedMemory = await cli("remember", "Orphan memory");
    expect(refusedMemory.status).toBe(1);
    expect(refusedMemory.stderr).toContain("or --no-project to file this memory outside any project");
    const before = await post<unknown[]>("/v1/recent", { projectId: null, limit: 100 });
    expect(before).toEqual([]);

    const both = await cli("task", "Confused", "--project", "ALPHA", "--no-project");
    expect(both.status).toBe(2);

    const filed = await cli("task", "Rotate the certs", "--project", "beta", "--due", "2031-05-06", "--priority", "low");
    expect(filed.status).toBe(0);
    expect(filed.stdout.trim()).toBe("✓ created task BETA-3 Rotate the certs");
    const shown = await cli("show", "BETA-3", "--json");
    const task = (JSON.parse(shown.stdout) as { entity: { dueAt: string; priority: string; projectId: string } }).entity;
    expect(task).toMatchObject({ dueAt: "2031-05-06T12:00:00.000Z", priority: "low", projectId: beta.id });

    const loose = await cli("task", "Loose task", "--no-project");
    expect(loose.status).toBe(0);
    expect(loose.stdout).toMatch(/^✓ created task [0-9a-f-]{36} Loose task\n$/);
    const fromEnv = await cliWith({ BOTNOTE_PROJECT: "ALPHA" }, "task", "Filed through the environment");
    expect(fromEnv.stdout.trim()).toBe("✓ created task ALPHA-6 Filed through the environment");

    const badDue = await cli("task", "Never", "--project", "ALPHA", "--due", "soon");
    expect(badDue.status).toBe(1);
    expect(badDue.stderr).toContain("--due expects YYYY-MM-DD");
  }, 60000);

  it("remember creates a memory and note stays as an alias", async () => {
    const remembered = await cli("remember", "--pin", "Certs expire every October", "--project", "BETA");
    expect(remembered.status).toBe(0);
    expect(remembered.stdout.trim()).toBe("✓ created pinned memory BETA-4 Certs expire every October");
    const alias = await cli("note", "Alias still works", "--project", "BETA");
    expect(alias.status).toBe(0);
    expect(alias.stdout.trim()).toBe("✓ created memory BETA-5 Alias still works");

    const stored = await cli("show", "BETA-4", "--json");
    const entity = (JSON.parse(stored.stdout) as { entity: Created }).entity;
    expect(entity).toMatchObject({ kind: "note", pinned: true, body: "Certs expire every October" });
  }, 30000);

  it("update accepts cancelled and prints the status word", async () => {
    const updated = await cli("update", "BETA-2", "--status", "cancelled");
    expect(updated.status).toBe(0);
    expect(updated.stdout).toContain("✓ updated BETA-2 [cancelled] Beta waiting");
    expect(updated.stdout).toContain("status: cancelled");
    const stored = await cli("show", "BETA-2", "--json");
    expect((JSON.parse(stored.stdout) as { entity: Created }).entity.status).toBe("rejected");
    const started = await cli("update", "BETA-2", "--status", "in_progress");
    expect(started.stdout).toContain("✓ updated BETA-2 [in progress] Beta waiting");
  }, 30000);

  it("task and update take --body, --parent and --assignee", async () => {
    const created = await cli(
      "task", "Sub-task from the CLI", "--project", "BETA", "--body", "First line.\nSecond line.", "--parent", "beta-1"
    );
    expect(created.status).toBe(0);
    const key = /created task (BETA-\d+) Sub-task from the CLI/.exec(created.stdout)?.[1];
    expect(key).toBeTruthy();
    expect(created.stdout).toContain("  parent: beta-1");
    const parentOf = async (ref: string) =>
      JSON.parse((await cli("show", ref, "--json")).stdout) as { entity: Created; parent: Created | null };
    const first = await parentOf(key!);
    expect(first.entity.body).toBe("First line.\nSecond line.");
    expect(first.parent?.title).toBe("Beta started");

    const moved = await cli("update", key!, "--parent", "BETA-2", "--body", "Rewritten.", "--assignee", "none");
    expect(moved.status).toBe(0);
    expect(moved.stdout).toContain("  parent: BETA-2");
    expect(moved.stdout).toContain("  body: replaced (10 characters)");
    expect(moved.stdout).toContain("  assignee: (unassigned)");
    const second = await parentOf(key!);
    expect(second.entity.body).toBe("Rewritten.");
    expect(second.parent?.title).toBe("Beta waiting");

    const detached = await cli("update", key!, "--parent", "none");
    expect(detached.stdout).toContain("  parent: (cleared)");
    expect((await parentOf(key!)).parent).toBeNull();

    const stranger = await cli("update", key!, "--assignee", "nobody@example.com");
    expect(stranger.status).toBe(1);
    expect(stranger.stderr).toContain('No member matches "nobody@example.com"');
    const orphan = await cli("task", "No such parent", "--project", "BETA", "--parent", "BETA-999");
    expect(orphan.status).toBe(1);
    expect(orphan.stderr).toContain("BETA-999 not found");
    await cli("delete", key!);
  }, 60000);

  it("--json prints API objects for projects, today and search; search drops the score", async () => {
    const [projects, today, searchJson, search, none] = await Promise.all([
      cli("projects", "--json"),
      cli("today", "--json"),
      cli("search", "importer", "--json"),
      cli("search", "importer"),
      cli("search", "importer", "--project", "BETA")
    ]);
    expect((JSON.parse(projects.stdout) as Array<{ key: string }>).map((p) => p.key).sort()).toEqual(["ALPHA", "BETA"]);
    const range = JSON.parse(today.stdout) as { overdue: unknown[]; scheduled: unknown[] };
    expect(Array.isArray(range.overdue)).toBe(true);
    expect(Array.isArray(range.scheduled)).toBe(true);
    const found = JSON.parse(searchJson.stdout) as { hits: Array<{ entity: { title: string | null } }> };
    expect(found.hits.map((h) => h.entity.title)).toContain("Ship the importer");

    expect(search.stdout).toContain("[in progress] ALPHA-1 Ship the importer (due 2031-03-04 · high · Owner)");
    expect(search.stdout).toContain("[memory]      ALPHA-5 Importer memory: ids are stable");
    expect(search.stdout).not.toMatch(/\[\d\.\d+\]/);
    expect(none.stdout.trim()).toBe('nothing matches "importer"');
  }, 30000);

  it("today prints overdue and in-progress work with the shared row format", async () => {
    await post("/v1/tasks", { projectId: alpha.id, title: "Long overdue", dueAt: "2020-02-03T12:00:00Z", priority: "urgent" });
    const [today, scoped] = await Promise.all([cli("today"), cli("today", "--project", "BETA")]);
    expect(today.stdout).toContain("  [open]        ALPHA-7 Long overdue (due 2020-02-03 · urgent · Owner)");
    expect(today.stdout).toMatch(/## Overdue \(\d+\)/);
    expect(today.stdout).toMatch(/## Today \(\d+\)/);
    expect(scoped.stdout).not.toContain("ALPHA");
  }, 30000);

  it("help lists the commands that exist", async () => {
    const help = await cli("--help");
    for (const command of ["show ID", "remember", "tasks [--project KEY]", "--no-project", "--verbose"]) {
      expect(help.stdout).toContain(command);
    }
  });
});

describe("CLI formatting", () => {
  it("colours only a terminal without NO_COLOR", () => {
    expect(colorEnabled({ isTTY: true }, {})).toBe(true);
    expect(colorEnabled({ isTTY: true }, { NO_COLOR: "1" })).toBe(false);
    expect(colorEnabled({ isTTY: false }, {})).toBe(false);
    expect(colorEnabled({}, {})).toBe(false);
  });

  it("paints overdue dates only when colour is on", () => {
    const row = {
      ref: "X-1",
      entity: { kind: "task", title: "Late", body: "", status: "open", dueAt: "2020-01-01T12:00:00Z", priority: "none" }
    };
    const now = new Date("2021-01-01T00:00:00Z");
    expect(formatRows([row], makePaint(false), now)).toEqual(["[open]        X-1 Late (due 2020-01-01)"]);
    expect(formatRows([row], makePaint(true), now)[0]).toContain("\u001b[31mdue 2020-01-01\u001b[39m");
    const tail = (assignee: { name: string } | null) =>
      formatRows([{ ...row, entity: { ...row.entity, assignee } }], makePaint(false), now)[0];
    expect(tail({ name: "Ben" })).toBe("[open]        X-1 Late (due 2020-01-01 · Ben)");
    expect(tail(null)).toBe("[open]        X-1 Late (due 2020-01-01 · unassigned)");
  });

  it("maps status words both ways", () => {
    expect(["open", "in_progress", "done", "rejected"].map(statusWord)).toEqual([
      "open",
      "in progress",
      "done",
      "cancelled"
    ]);
    expect(parseStatus("cancelled")).toBe("rejected");
    expect(parseStatus("rejected")).toBe("rejected");
    expect(() => parseStatus("todo")).toThrow(/must be one of/);
  });

  it("parses flags against a spec", () => {
    const spec = { pin: "boolean", project: "value" } as const;
    expect(parseArgs(["--pin", "a body", "--project=OPS"], spec, "remember")).toEqual({
      positional: ["a body"],
      flags: { pin: true, project: "OPS" }
    });
    expect(parseArgs(["--", "--not-a-flag"], spec, "remember").positional).toEqual(["--not-a-flag"]);
    expect(() => parseArgs(["--nope"], spec, "remember")).toThrow(UsageError);
    expect(() => parseArgs(["--project"], spec, "remember")).toThrow(/needs a value/);
    expect(parseArgs(["--anything", "x"]).flags).toEqual({ anything: "x" });
  });
});

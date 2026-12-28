import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { BotnoteHttpClient } from "../packages/cli/src/mcp/http-client.js";
import { mentionsRemainingWork } from "../packages/cli/src/mcp/server.js";
import { buildServer } from "../src/rest/server.js";
import { EmbeddingService } from "../src/service/embedding.js";
import { createTestDb, ensureOwner } from "./test_db.js";


const { db: rawDb, pool } = createTestDb();
const embedding = new EmbeddingService(rawDb);

let server: FastifyInstance;
let baseUrl: string;
let client: Client;
let transport: StreamableHTTPClientTransport;

beforeAll(async () => {
  await rawDb.execute(sql`
    TRUNCATE recurrence_exceptions, recurrence_rules, entities, edges, projects, tokens, sessions
    RESTART IDENTITY CASCADE
  `);

  await ensureOwner(rawDb);

  server = await buildServer({ db: rawDb, embedding, logLevel: "warn", rateLimitMax: 100000 });
  await server.listen({ port: 0, host: "127.0.0.1" });
  const addr = server.server.address();
  if (typeof addr === "object" && addr !== null) {
    baseUrl = `http://127.0.0.1:${addr.port}`;
  } else {
    throw new Error("could not derive REST baseUrl");
  }

  transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`));
  client = new Client({ name: "botnote-test", version: "0.0.1" });
  await client.connect(transport);
}, 30000);

afterAll(async () => {
  await client?.close();
  await server?.close();
  await pool.end();
}, 10000);

type ToolResult = Awaited<ReturnType<Client["callTool"]>>;

function textOf(result: ToolResult): string {
  return (result.content as Array<{ text: string }>)[0]?.text ?? "";
}

/**
 * UUID of the project or entity a write tool just reported. Tool output
 * carries references, not UUIDs, so read the reference and look it up.
 */
async function idFrom(result: ToolResult | string): Promise<string | undefined> {
  const text = typeof result === "string" ? result : textOf(result);
  const project = text.match(/^(?:created project (\S+)|project (\S+) already exists)/)?.slice(1).find(Boolean);
  if (project) {
    const res = await fetch(`${baseUrl}/v1/projects/by-key/${project}`);
    return res.ok ? ((await res.json()) as { id: string }).id : undefined;
  }
  const ref = text.match(/^(?:created task|remembered|created|feedback filed \(\w+\):) (\S+) ·/)?.[1];
  if (!ref) return undefined;
  return (await restEntity(ref))?.id;
}

interface RestEntity {
  id: string;
  title: string | null;
  body: string;
  status: string;
  sequenceId: number | null;
  dueAt: string | null;
}

/** The stored entity behind a reference a tool printed, read over REST. */
async function restEntity(ref: string): Promise<RestEntity | undefined> {
  const keySeq = /^([A-Z][A-Z0-9_]*)-(\d+)$/.exec(ref);
  const path = keySeq
    ? `/v1/projects/by-key/${keySeq[1]}/entities/by-seq/${keySeq[2]}`
    : `/v1/entities/${ref.replace(/^[a-z_]+\//, "")}`;
  const res = await fetch(`${baseUrl}${path}`);
  return res.ok ? ((await res.json()) as RestEntity) : undefined;
}

async function getEntityText(id: string): Promise<string> {
  const result = await client.callTool({ name: "get_entity", arguments: { id } });
  expect(result.isError, textOf(result)).toBeFalsy();
  return textOf(result);
}

/** The schedule line get_entity prints for a repeating task. */
function recurrenceIn(text: string) {
  const m = /^repeats: (\S+) \((\w+), [^)]*\), (active|stopped), next: (\S+?)(?:, current: (\S+))?$/m.exec(text);
  if (!m) return undefined;
  return {
    rrule: m[1]!,
    anchor: m[2]!,
    active: m[3] === "active",
    nextOccurrenceAt: m[4] === "-" ? null : m[4]!,
    currentOccurrence: m[5] ?? null
  };
}

/**
 * Assert that no internal embedding/tsvector field names appear as JSON keys
 * in an MCP response. We check for the patterns `"bodyVec":` and `"body_vec":`
 * (with the leading quote and trailing colon) so we match JSON object keys
 * rather than incidental string values in body text.
 */
function assertNoInternalFields(text: string, label: string): void {
  const forbidden = ['"bodyVec":', '"bodyTsv":', '"body_vec":', '"body_tsv":'];
  for (const field of forbidden) {
    expect(text, `${label} should not contain JSON key ${field}`).not.toContain(field);
  }
}

describe("botnote MCP", () => {
  it("lists current tools + workspace resource", async () => {
    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name).sort()).toEqual([
      "add_worklog",
      "context",
      "create_project",
      "create_task",
      "delete_entities",
      "get_entity",
      "get_entity_by_key",
      "get_links",
      "get_okr",
      "get_project",
      "link",
      "list_feedback",
      "list_projects",
      "list_reviews",
      "list_tags",
      "list_tasks",
      "list_worklog",
      "opening_brief",
      "recent",
      "record_review",
      "related",
      "remember",
      "restore_entities",
      "score_key_result",
      "search",
      "skip_occurrence",
      "stats",
      "submit_feedback",
      "update_entities",
      "update_entity",
      "update_project",
      "upsert_key_result",
      "upsert_objective"
    ]);
    const resources = await client.listResources();
    const resourceNames = resources.resources.map((r) => r.name);
    expect(resourceNames).toContain("workspace_overview");
  });

  it("surfaces server instructions with behavioral rules", async () => {
    const instructions = client.getInstructions() ?? "";
    expect(instructions).toContain("create first, then tell the user");
    expect(instructions).toContain("KEY-SEQ");
    // Clients may cut long instructions, and an agent that never reads the
    // session-start rule does not use botnote at all.
    expect(instructions.length).toBeLessThan(2000);
    expect(instructions.indexOf("opening_brief")).toBeGreaterThan(-1);
    expect(instructions.indexOf("opening_brief")).toBeLessThan(instructions.indexOf("create_task"));
  });

  it("annotates read/write/destructive correctly", async () => {
    const tools = await client.listTools();
    const byName = new Map(tools.tools.map((t) => [t.name, t]));
    expect(byName.get("opening_brief")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("search")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("remember")?.annotations?.idempotentHint).toBe(true);
    // Updates keep what they replace as a revision; a client that asks before
    // every destructive call would otherwise ask on each status change.
    expect(byName.get("update_entity")?.annotations?.destructiveHint).toBe(false);
    expect(byName.get("update_entities")?.annotations?.destructiveHint).toBe(false);
    expect(byName.get("link")?.annotations?.idempotentHint).toBe(true);
    expect(byName.get("update_project")?.annotations?.destructiveHint).toBe(true);
    expect(byName.get("delete_entities")?.annotations?.destructiveHint).toBe(true);
    expect(byName.get("delete_entities")?.annotations?.idempotentHint).toBe(true);
    expect(byName.get("restore_entities")?.annotations?.destructiveHint).toBe(false);
    expect(byName.get("skip_occurrence")?.annotations?.destructiveHint).toBe(true);
    expect(byName.get("get_okr")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("list_reviews")?.annotations?.readOnlyHint).toBe(true);
    for (const name of ["upsert_objective", "upsert_key_result", "score_key_result", "record_review"]) {
      const a = byName.get(name)?.annotations;
      expect(a?.readOnlyHint, name).toBe(false);
      expect(a?.destructiveHint, name).toBe(true);
      expect(a?.idempotentHint, name).toBe(true);
      expect(a?.openWorldHint, name).toBe(false);
    }
  });

  it("create_project + remember + search round-trip", async () => {
    const createResp = await client.callTool({
      name: "create_project",
      arguments: { key: "MCP", name: "MCP Test", description: "Fixture project for the MCP tests" }
    });
    const createText = (createResp.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
    expect(createText).toMatch(/created project MCP/);
    const projectId = await idFrom(createText);
    expect(projectId).toMatch(/^[0-9a-f-]{36}$/);

    const writeResp = await client.callTool({
      name: "remember",
      arguments: {
        projectId,
        title: "Adopt MCP 2025-03-26 annotations",
        body: "All tools must declare readOnlyHint / idempotentHint / destructiveHint",
        tags: ["mcp", "convention"],
        actorKind: "agent"
      }
    });
    const writeText = (writeResp.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(writeText).toMatch(/remembered MCP-\d+/);

    const searchResp = await client.callTool({
      name: "search",
      arguments: { query: "MCP annotations", projectId, limit: 5 }
    });
    const searchText = (searchResp.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(searchText).toMatch(/Adopt MCP 2025-03-26 annotations/);
    expect(searchText).toMatch(/embedding=off/);
    // Search output leads with the human-readable KEY-SEQ ref, not the UUID.
    expect(searchText).toMatch(/MCP-\d+ · Adopt MCP 2025-03-26 annotations/);
    const noteId = await idFrom(writeText);
    expect(noteId).toMatch(/^[0-9a-f-]{36}$/);

    const getResp = await client.callTool({
      name: "get_entity",
      arguments: { id: noteId }
    });
    const getText = (getResp.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(getText).toContain("Adopt MCP 2025-03-26 annotations");
    assertNoInternalFields(getText, "get_entity");

    const shortId = noteId!.slice(0, 8);
    const getByPrefixResp = await client.callTool({
      name: "get_entity",
      arguments: { id: shortId }
    });
    const getByPrefixText = (getByPrefixResp.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(getByPrefixText).toBe(getText);

    const updateByPrefixResp = await client.callTool({
      name: "update_entity",
      arguments: { id: shortId, title: "Adopt MCP annotations with short ids" }
    });
    const updateByPrefixText =
      (updateByPrefixResp.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(updateByPrefixText).toContain("Adopt MCP annotations with short ids");
  });

  it("refuses a parameter it does not know instead of dropping it", async () => {
    await client.callTool({ name: "create_project", arguments: { key: "TYPO", name: "Typo" } });
    const wrong = await client.callTool({
      name: "create_task",
      arguments: { project: "TYPO", title: "Lands outside the project" }
    });
    expect(wrong.isError).toBe(true);
    expect(textOf(wrong)).toContain('Unknown parameter "project"');
    expect(textOf(wrong)).toContain("projectId");
    const found = await client.callTool({ name: "recent", arguments: {} });
    expect(textOf(found)).not.toContain("Lands outside the project");

    const right = await client.callTool({
      name: "create_task",
      arguments: { projectId: "TYPO", title: "Lands in the project" }
    });
    expect(textOf(right)).toContain("TYPO-1");
  });

  it("ignores the write parameters the installed skills pass to every tool", async () => {
    const created = await client.callTool({ name: "create_task", arguments: { title: "Start me" } });
    const id = await idFrom(created);
    const started = await client.callTool({
      name: "update_entity",
      arguments: { id, status: "in_progress", actorKind: "agent", idempotencyKey: "start-work-1" }
    });
    expect(started.isError, textOf(started)).toBeFalsy();
    expect((await restEntity(id!))?.status).toBe("in_progress");
  });

  it("stats counts over MCP as compact text, with project groups by key", async () => {
    for (const key of ["STA", "STB"]) {
      await client.callTool({ name: "create_project", arguments: { key, name: `Stats ${key}` } });
    }
    const tasks: Array<[string, string, string[]]> = [
      ["STA", "count me one", ["stats-probe", "alpha"]],
      ["STA", "count me two", ["stats-probe"]],
      ["STB", "count me three", ["stats-probe"]]
    ];
    for (const [projectId, title, tags] of tasks) {
      await client.callTool({ name: "create_task", arguments: { projectId, title, tags } });
    }
    await client.callTool({ name: "update_entity", arguments: { id: "STA-2", status: "done" } });
    await client.callTool({ name: "remember", arguments: { body: "a loose stats memory", tags: ["stats-probe"] } });

    const tool = (await client.listTools()).tools.find((t) => t.name === "stats")!;
    expect(tool.annotations).toMatchObject({ readOnlyHint: true, idempotentHint: true, destructiveHint: false });
    expect(JSON.stringify(tool).length).toBeLessThan(900);

    const call = async (args: Record<string, unknown>) => textOf(await client.callTool({ name: "stats", arguments: args }));
    expect(await call({ tags: ["stats-probe"] })).toBe("total: 4");
    expect(await call({ tags: ["stats-probe"], groupBy: "project" })).toBe("STA: 2\nSTB: 1\n(none): 1\ntotal: 4");
    expect(await call({ tags: ["stats-probe"], groupBy: "kind" })).toBe("task: 3\nnote: 1\ntotal: 4");
    expect(await call({ projectId: "STA", groupBy: "status" })).toBe("done: 1\nopen: 1\ntotal: 2");
    expect(await call({ projectId: "STA", groupBy: "tag" })).toBe("stats-probe: 2\nalpha: 1\ntotal: 2");
    expect(await call({ projectId: null, tags: ["stats-probe"], kinds: ["note"] })).toBe("total: 1");
    expect(await call({ projectId: "STB", status: "open", hasParent: false })).toBe("total: 1");
    expect(await call({ tags: ["stats-probe"], until: "2000-01-01" })).toBe("total: 0");
    const badKind = await client.callTool({ name: "stats", arguments: { kinds: ["spreadsheet"] } });
    expect(badKind.isError).toBe(true);
    expect(await call({ tags: ["stats-probe"], since: "2000-01-01T00:00:00Z", groupBy: "month" })).toMatch(
      /^\d{4}-\d{2}: 4\ntotal: 4$/
    );
    const unknown = await client.callTool({ name: "stats", arguments: { projectId: "NOPE" } });
    expect(unknown.isError).toBe(true);
  });

  it("unexpected tool errors nudge toward submit_feedback, client errors do not", async () => {
    // A query that fails inside the daemon surfaces as an unexpected (5xx) error.
    // Every query fails for the length of the call: failing only the next one
    // can hit an unrelated background query instead of the request's.
    // Signing the caller in reads accounts first and has to succeed.
    const query = pool.query.bind(pool) as (...args: unknown[]) => unknown;
    const brokenQuery = vi.spyOn(pool, "query").mockImplementation(((...args: unknown[]) =>
      /from "entities"/.test(JSON.stringify(args[0]).replace(/\\"/g, '"'))
        ? Promise.reject(new Error("connection lost"))
        : query(...args)) as never);
    const unexpectedResp = await client.callTool({
      name: "update_entity",
      arguments: { id: "00000000-0000-0000-0000-000000000000", title: "x" }
    });
    brokenQuery.mockRestore();
    const unexpectedText =
      (unexpectedResp.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(unexpectedResp.isError).toBe(true);
    expect(unexpectedText).toContain("submit_feedback");

    // An entity that does not exist is the caller's mistake (404) — no nudge.
    const missingResp = await client.callTool({
      name: "update_entity",
      arguments: { id: "00000000-0000-0000-0000-000000000000", title: "x" }
    });
    expect(missingResp.isError).toBe(true);
    expect(textOf(missingResp)).toContain("not found");
    expect(textOf(missingResp)).not.toContain("submit_feedback");

    // A malformed KEY-SEQ lookup is the caller's mistake (404) — no nudge.
    const clientErrResp = await client.callTool({
      name: "get_entity_by_key",
      arguments: { projectKey: "NOPE", sequenceId: 999 }
    });
    const clientErrText =
      (clientErrResp.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(clientErrResp.isError).toBe(true);
    expect(clientErrText).not.toContain("submit_feedback");
  });

  it("submit_feedback files and list_feedback filters product feedback", async () => {
    const submitResp = await client.callTool({
      name: "submit_feedback",
      arguments: {
        category: "friction",
        title: "opening_brief output is too long for small context windows",
        body: "A brief with 20 open tasks plus pinned notes exceeds what a short session wants to read.",
        tool: "opening_brief"
      }
    });
    const submitText = (submitResp.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(submitText).toMatch(/feedback filed \(friction\)/);

    const listResp = await client.callTool({
      name: "list_feedback",
      arguments: { category: "friction", status: "open" }
    });
    const listText = (listResp.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(listText).toContain("[friction · opening_brief]");
    expect(listText).toContain("opening_brief output is too long");
    const feedbackRef = listText.match(/^- (\w+\/[0-9a-f]{8}) \[friction/m)?.[1];
    expect(feedbackRef).toBeTruthy();
    const byRef = await client.callTool({ name: "get_entity", arguments: { id: feedbackRef! } });
    expect((byRef.content as Array<{ text: string }>)[0]?.text).toContain("opening_brief output is too long");

    const otherCategoryResp = await client.callTool({
      name: "list_feedback",
      arguments: { category: "bug" }
    });
    const otherCategoryText =
      (otherCategoryResp.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(otherCategoryText).not.toContain("opening_brief output is too long");
  });

  it("remember flags near-duplicates and supports supersedes", async () => {
    const createResp = await client.callTool({
      name: "create_project",
      arguments: { key: "MEM", name: "Memory MCP" }
    });
    const projectId = await idFrom(createResp);
    expect(projectId).toBeTruthy();

    const firstResp = await client.callTool({
      name: "remember",
      arguments: { projectId, title: "CI cache key uses pnpm lockfile hash", body: "See .github/workflows/ci.yml" }
    });
    const firstText = (firstResp.content as Array<{ text: string }>)[0]?.text ?? "";
    const firstId = await idFrom(firstText);
    expect(firstId).toBeTruthy();

    // A second capture of the same fact should come back with a dedup hint.
    const dupResp = await client.callTool({
      name: "remember",
      arguments: { projectId, title: "CI cache key uses pnpm lockfile hash", body: "Captured again in another session" }
    });
    const dupText = (dupResp.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(dupText).toMatch(/similar existing memories/);
    expect(dupText).toContain("- MEM-1 · CI cache key uses pnpm lockfile hash");
    expect(dupText).toContain("link(fromId=MEM-2, toId=<its reference>, kind='supersedes')");
    expect(dupText).not.toContain(firstId!);

    // Superseding skips the dedup hint and records the replacement.
    const supResp = await client.callTool({
      name: "remember",
      arguments: {
        projectId,
        title: "CI cache key now includes the Node version",
        body: "Replaces the lockfile-only cache key",
        supersedes: firstId
      }
    });
    const supText = (supResp.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(supText).toContain("supersedes: MEM-1");
    expect(supText).not.toMatch(/similar existing memories/);
  });

  it("archives and restores projects via MCP", async () => {
    const createResp = await client.callTool({
      name: "create_project",
      arguments: { key: "ARCM", name: "Archive MCP" }
    });
    const projectId = await idFrom(createResp);
    expect(projectId).toBeTruthy();

    const archiveResp = await client.callTool({
      name: "update_project",
      arguments: { projectId, status: "archived" }
    });
    const archiveText = (archiveResp.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(archiveText).toContain("(archived)");

    const activeListResp = await client.callTool({ name: "list_projects", arguments: {} });
    const activeListText = (activeListResp.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(activeListText).not.toContain("ARCM");

    const allListResp = await client.callTool({
      name: "list_projects",
      arguments: { includeArchived: true }
    });
    const allListText = (allListResp.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(allListText).toContain("ARCM");
    expect(allListText).toContain("archived:");

    await client.callTool({
      name: "update_project",
      arguments: { projectId, status: "active" }
    });
    const restoredListResp = await client.callTool({ name: "list_projects", arguments: {} });
    const restoredListText =
      (restoredListResp.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(restoredListText).toContain("ARCM");
  });

  it("updates project status via MCP", async () => {
    const createResp = await client.callTool({
      name: "create_project",
      arguments: { key: "WAT", name: "Watching MCP", status: "planned" }
    });
    const projectId = await idFrom(createResp);
    expect(projectId).toBeTruthy();

    const updateResp = await client.callTool({
      name: "update_project",
      arguments: { projectId, status: "watching" }
    });
    const updateText = (updateResp.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(updateText).toContain("watching");

    const listResp = await client.callTool({ name: "list_projects", arguments: {} });
    const listText = (listResp.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(listText).toContain("WAT");
    expect(listText).toContain("status: watching");

    const archiveResp = await client.callTool({
      name: "update_project",
      arguments: { projectId, status: "archived" }
    });
    const archiveText = (archiveResp.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(archiveText).toContain("archived");
  });

  it("opening_brief returns the project description + open tasks markdown", async () => {
    const tools = await client.listTools();
    expect(tools.tools.length).toBeGreaterThan(0);

    // Re-use the project from prior test by re-creating (idempotent via key check)
    const createResp = await client.callTool({
      name: "create_project",
      arguments: { key: "MCP", name: "MCP Test", description: "Fixture project for the MCP tests" }
    });
    const text = (createResp.content as Array<{ text: string }>)[0]?.text ?? "";
    const projectId = await idFrom(text);
    expect(projectId).toMatch(/^[0-9a-f-]{36}$/);

    const taskResp = await client.callTool({
      name: "create_task",
      arguments: {
        projectId,
        title: "Ship botnote v0",
        body: "M1 milestones in progress",
        actorKind: "agent",
        idempotencyKey: "mcp-task-1"
      }
    });
    const taskText = (taskResp.content as Array<{ text: string }>)[0]?.text ?? "";
    const taskId = await idFrom(taskText);
    expect(taskId).toMatch(/^[0-9a-f-]{36}$/);

    const briefResp = await client.callTool({
      name: "opening_brief",
      arguments: { projectId }
    });
    const briefText = (briefResp.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(briefText).toMatch(/# Project: MCP/);
    expect(briefText).toMatch(/Fixture project for the MCP tests/);
    expect(briefText).toMatch(/Ship botnote v0/);
    expect(briefText).toMatch(/\[MCP-\d+\] Ship botnote v0/);
    expect(briefText).toMatch(/MCP-\d+ · Ship botnote v0/);
    expect(briefText).toContain("Task capture:");
  });

  it("nudges task capture in search, done, and worklog results", async () => {
    const proj = await client.callTool({
      name: "create_project",
      arguments: { key: "NUDGE", name: "Nudge Test" }
    });
    const projectId = await idFrom(proj);
    expect(projectId).toMatch(/^[0-9a-f-]{36}$/);
    const textOf = (r: unknown) =>
      ((r as { content: Array<{ text: string }> }).content[0]?.text ?? "");

    const emptySearch = textOf(
      await client.callTool({
        name: "search",
        arguments: { query: "zebra migration pipeline", projectId, kind: "task" }
      })
    );
    expect(emptySearch).toContain("No matching task");

    const noteSearch = textOf(
      await client.callTool({
        name: "search",
        arguments: { query: "zebra migration pipeline", projectId, kind: "note" }
      })
    );
    expect(noteSearch).not.toContain("No matching task");

    const created = textOf(
      await client.callTool({
        name: "create_task",
        arguments: { projectId, title: "Build zebra migration pipeline" }
      })
    );
    const key = created.match(/NUDGE-\d+/)?.[0];
    expect(key).toBeDefined();

    const hitSearch = textOf(
      await client.callTool({
        name: "search",
        arguments: { query: "zebra migration pipeline", projectId }
      })
    );
    expect(hitSearch).toContain("Build zebra migration pipeline");
    expect(hitSearch).not.toContain("No matching task");

    const plainLog = textOf(
      await client.callTool({
        name: "add_worklog",
        arguments: { id: key, body: "Wired the importer and verified it on sample data." }
      })
    );
    expect(plainLog).not.toContain("follow-up");

    const followLog = textOf(
      await client.callTool({
        name: "add_worklog",
        arguments: { id: key, body: "Importer works. Still need to handle duplicate rows." }
      })
    );
    expect(followLog).toContain(`parentId=${key}`);

    const progress = textOf(
      await client.callTool({ name: "update_entity", arguments: { id: key, status: "in_progress" } })
    );
    expect(progress).not.toContain("Follow-ups:");

    const done = textOf(
      await client.callTool({ name: "update_entity", arguments: { id: key, status: "done" } })
    );
    expect(done).toContain(`Follow-ups:`);
    expect(done).toContain(`parentId=${key}`);
  });

  // Worklog bodies as agents write them, on task BOT-268. `nudge` is whether
  // the entry states unfinished work that nobody is tracking yet.
  const WORKLOG_BODIES: Array<[body: string, nudge: boolean]> = [
    ["TODO: handle the error path", true],
    ["还需要补测试", true],
    ["Blocked on credentials for the staging bucket; cannot run the migration.", true],
    ["Blocked on the API key", true],
    ["Implemented the parser and the CLI flag. Still need to wire the flag into the daemon config.", true],
    ["Fixed the flaky test. Known issue: the retry loop is not covered by any test yet.", true],
    ["Shipped the import fix. Windows path handling is not implemented yet.", true],
    ["Done with the happy path. Left to do: pagination and the empty state.", true],
    ["Refactor finished. Remaining: delete the old helper once the web app stops importing it.", true],
    ["Search works with embeddings. Did not get to the BM25 fallback.", true],
    ["Dark mode done for the sidebar; the settings page needs more work.", true],
    ["Rate limiting is in. Deferred: per-token limits, they need a schema change.", true],
    ["Cleanup pass done. We should fix the duplicated date helpers later.", true],
    ["Added the endpoint.\n- FIXME in routes.ts: the limit is hard-coded", true],
    ["Upgrade from 0.5 works. I haven't tested the upgrade path from 0.4 yet.", true],
    ["Compact output is in BOT-268. Follow-up needed: the CLI still prints the old JSON.", true],
    ["修好了导入顺序。Windows 路径的问题之后再处理。", true],
    ["接口已完成，前端页面还没做。", true],
    ["迁移脚本写完了，遗留问题：旧数据的时区没有回填。", true],
    ["卡在 staging 的数据库权限上，暂时无法验证。", true],
    ["后续需要补测试", true],
    ["剩下的之后再做", true],
    ["列表页完成。待办：空状态和分页。", true],

    ["all four follow-ups are in PR #64, not merged yet", false],
    ["Next: Boss confirms, then commit", false],
    ["Shipped and verified in prod.", false],
    ["Implemented the compact output, tests green. Next: run the full suite and commit.", false],
    ["Split the leftovers into BOT-271 and BOT-272. Blocked on BOT-271 for the header name.", false],
    ["Done. No remaining work, no blockers.", false],
    ["Wrapped up: typecheck and 360 tests pass. Nothing left to do.", false],
    ["Later runs of the suite were green as well; the earlier failure was a stale build.", false],
    ["The remaining 3 failures were all caused by the stale fixture; fixed and re-run green.", false],
    ["Unblocked: the credentials arrived, migration ran clean.", false],
    ["Waiting for the user to confirm the wording before I commit. Next step is theirs.", false],
    ["Filed tasks for the two follow-ups found during review; this one is complete.", false],
    ["Removed every TODO comment from the importer and deleted the dead branch.", false],
    ["Blocker resolved: the token scope was wrong. Everything is merged.", false],
    ["Needs review from Boss before merge; nothing else outstanding.", false],
    ["Still waiting on CI; the user will merge once it is green.", false],
    ["Investigated the timeout: it is the upstream API, not us. Not blocked anymore.", false],
    ["Decided to keep the old route as a redirect; no follow-up needed.", false],
    ["Read the UTF-8 fixture back byte for byte; the follow-up commit only renames a test.", false],
    ["下一步：等老板确认方案后提交。", false],
    ["已完成并验证，没有遗留问题。", false],
    ["后续任务已建：BOT-301、BOT-302。", false],
    ["PR 已提交，还没合并，等 review。", false],
    ["之后的三次运行都通过了，问题没有复现。", false],
    ["排查完毕：根因是缓存没有失效，已修复并补了测试。", false],
    ["不需要迁移，现有数据已经兼容。", false]
  ];

  it.each(WORKLOG_BODIES)("worklog nudge for %j is %s", (body, nudge) => {
    expect(mentionsRemainingWork(body, "BOT-268")).toBe(nudge);
  });

  it("add_worklog offers no way to ask for a decision and ignores the old flag", async () => {
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === "add_worklog")!;
    expect(JSON.stringify(tool)).not.toContain("needsDecision");

    await client.callTool({ name: "create_project", arguments: { key: "NDC", name: "Needs decision" } });
    await client.callTool({ name: "create_task", arguments: { projectId: "NDC", title: "Blocked" } });
    const text = textOf(
      await client.callTool({
        name: "add_worklog",
        arguments: { id: "NDC-1", body: "Keychain or file?", needsDecision: true }
      })
    );
    expect(text).toContain("added worklog entry");
    expect(text).not.toContain("decision");
    const [{ n }] = (await rawDb.execute<{ n: string }>(sql`SELECT count(*) AS n FROM notifications`)).rows as [{ n: string }];
    expect(Number(n)).toBe(0);
  });

  it("nudges after a worklog entry only when it states untracked unfinished work", async () => {
    await client.callTool({ name: "create_project", arguments: { key: "WLN", name: "Worklog nudge" } });
    await client.callTool({ name: "create_task", arguments: { projectId: "WLN", title: "Nudged task" } });
    const log = async (body: string) =>
      textOf(await client.callTool({ name: "add_worklog", arguments: { id: "WLN-1", body } }));

    expect(await log("Parser done. TODO: handle the error path.")).toContain("parentId=WLN-1");
    expect(await log("Parser done in WLN-1. Still need to add the CLI flag.")).toContain("parentId=WLN-1");
    expect(await log("Next: Boss confirms, then commit")).not.toContain("parentId");
    expect(await log("all four follow-ups are in PR #64, not merged yet")).not.toContain("parentId");
    expect(await log("Still need to add the CLI flag, tracked as WLN-2.")).not.toContain("parentId");
  });

  it("write is idempotent on idempotencyKey via MCP", async () => {
    const createResp = await client.callTool({
      name: "create_project",
      arguments: { key: "IDP2", name: "Idempotency MCP" }
    });
    const projectId = await idFrom(createResp);
    expect(projectId).toBeTruthy();

    const first = await client.callTool({
      name: "remember",
      arguments: {
        projectId,
        title: "Once",
        body: "first",
        actorKind: "agent",
        idempotencyKey: "mcp-note-1"
      }
    });
    const firstId = await idFrom(first);

    const second = await client.callTool({
      name: "remember",
      arguments: {
        projectId,
        title: "Different title",
        body: "different",
        actorKind: "agent",
        idempotencyKey: "mcp-note-1"
      }
    });
    expect(firstId).toBeTruthy();
    expect(await idFrom(second)).toBe(firstId);
    expect(textOf(second)).toContain("IDP2-1 · Once");
  });

  const tomorrowNoon = () => {
    const dueAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
    dueAt.setUTCHours(12, 0, 0, 0);
    return dueAt;
  };
  const describeTask = async (id: string) => ({ recurrence: recurrenceIn(await getEntityText(id)) });

  it("create_task makes a task repeat and get_entity shows the series", async () => {
    await client.callTool({ name: "create_project", arguments: { key: "RMC", name: "Recurrence MCP" } });
    const dueAt = tomorrowNoon();
    const created = await client.callTool({
      name: "create_task",
      arguments: {
        projectId: "RMC",
        title: "Review recurring MCP task",
        dueAt: dueAt.toISOString(),
        recurrence: { rrule: "FREQ=DAILY", timezone: "UTC" },
        idempotencyKey: "mcp-recurring-task-1"
      }
    });
    expect(created.isError).toBeFalsy();
    expect(textOf(created)).toContain("created task RMC-1");
    expect(textOf(created)).toMatch(/repeats: .*FREQ=DAILY.* \(scheduled\), next: /);

    const first = await describeTask("RMC-1");
    expect(first.recurrence).toMatchObject({ anchor: "scheduled", active: true, currentOccurrence: "RMC-1" });
    expect(first.recurrence!.rrule).toContain("FREQ=DAILY");

    await client.callTool({ name: "update_entity", arguments: { id: "RMC-1", status: "done" } });
    const afterDone = await describeTask("RMC-1");
    expect(afterDone.recurrence!.currentOccurrence).toBe("RMC-2");
    const nextDue = /^RMC-2 · .*\(open, due (\S+), assigned to Owner \(you\)\)$/m.exec(await getEntityText("RMC-2"))?.[1];
    expect(new Date(nextDue!).getTime()).toBe(dueAt.getTime() + 24 * 60 * 60 * 1000);

    const plain = await client.callTool({
      name: "create_task",
      arguments: { projectId: "RMC", title: "One-off task" }
    });
    expect(textOf(plain)).not.toContain("repeats:");
    expect((await describeTask("RMC-3")).recurrence).toBeUndefined();
  });

  it("create_task refuses a repeat without a due date and creates nothing", async () => {
    await client.callTool({ name: "create_project", arguments: { key: "RND", name: "Recurrence no date" } });
    const refused = await client.callTool({
      name: "create_task",
      arguments: { projectId: "RND", title: "Undated repeat", recurrence: { rrule: "FREQ=WEEKLY" } }
    });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain("dueAt");
    const listed = await client.callTool({ name: "recent", arguments: { projectId: "RND" } });
    expect(textOf(listed)).not.toContain("Undated repeat");
  });

  it("update_entity sets a schedule, then changes it without rewriting history", async () => {
    await client.callTool({ name: "create_project", arguments: { key: "SMC", name: "Split MCP" } });
    await client.callTool({
      name: "create_task",
      arguments: { projectId: "SMC", title: "Splittable MCP task", dueAt: tomorrowNoon().toISOString() }
    });

    const set = await client.callTool({
      name: "update_entity",
      arguments: { id: "SMC-1", recurrence: { rrule: "FREQ=DAILY", timezone: "UTC" } }
    });
    expect(set.isError).toBeFalsy();
    expect(textOf(set)).toContain("updated SMC-1");
    expect(textOf(set)).toMatch(/repeats: .*FREQ=DAILY/);
    expect((await describeTask("SMC-1")).recurrence).toMatchObject({ active: true });

    const changed = await client.callTool({
      name: "update_entity",
      arguments: { id: "SMC-1", recurrence: { rrule: "FREQ=WEEKLY" } }
    });
    expect(changed.isError).toBeFalsy();
    expect(textOf(changed)).toMatch(/repeats: .*FREQ=WEEKLY/);
    expect(textOf(changed)).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);

    // The live occurrence stays on the old rule, now frozen with an end date.
    const frozen = (await describeTask("SMC-1")).recurrence!;
    expect(frozen.active).toBe(false);
    expect(frozen.rrule).toContain("FREQ=DAILY");
    expect(frozen.rrule).toContain("UNTIL=");
  });

  it("skips the live occurrence after a schedule change and says when the next one is due", async () => {
    await client.callTool({ name: "create_project", arguments: { key: "RSK", name: "Recurrence skip" } });
    await client.callTool({
      name: "create_task",
      arguments: {
        projectId: "RSK",
        title: "Rescheduled then skipped",
        dueAt: tomorrowNoon().toISOString(),
        recurrence: { rrule: "FREQ=DAILY", timezone: "UTC" }
      }
    });
    await client.callTool({ name: "update_entity", arguments: { id: "RSK-1", recurrence: { rrule: "FREQ=WEEKLY" } } });

    const skipped = await client.callTool({ name: "skip_occurrence", arguments: { taskId: "RSK-1" } });
    expect(skipped.isError).toBeFalsy();
    expect(textOf(skipped)).toContain("skipped RSK-1");
    expect(textOf(skipped)).toMatch(/next: \d{4}-\d{2}-\d{2}T.* \(created when it comes due\)/);

    const again = await client.callTool({ name: "skip_occurrence", arguments: { taskId: "RSK-1" } });
    expect(again.isError).toBe(true);
    expect(textOf(again)).not.toContain("HTTP 500");
    expect(textOf(again)).not.toContain("submit_feedback");
  });

  it("reports a bad rrule and a missing due date as the caller's mistake", async () => {
    await client.callTool({ name: "create_project", arguments: { key: "RBAD", name: "Recurrence bad input" } });
    const badRule = await client.callTool({
      name: "create_task",
      arguments: {
        projectId: "RBAD",
        title: "Bad rule",
        dueAt: tomorrowNoon().toISOString(),
        recurrence: { rrule: "NOT-A-RULE" }
      }
    });
    expect(badRule.isError).toBe(true);
    expect(textOf(badRule)).toContain("created task RBAD-1");
    expect(textOf(badRule)).toContain("does not repeat");
    expect(textOf(badRule)).toContain("invalid rrule");
    expect(textOf(badRule)).toContain("update_entity");
    expect(textOf(badRule)).not.toContain("submit_feedback");

    const fixed = await client.callTool({
      name: "update_entity",
      arguments: { id: "RBAD-1", recurrence: { rrule: "FREQ=WEEKLY" } }
    });
    expect(fixed.isError).toBeFalsy();

    const undated = await client.callTool({
      name: "create_task",
      arguments: { projectId: "RBAD", title: "Undated", recurrence: { rrule: "FREQ=WEEKLY" } }
    });
    expect(undated.isError).toBe(true);
    expect(textOf(undated)).not.toContain("submit_feedback");
  });

  it("update_entity stops a series with recurrence: null", async () => {
    await client.callTool({ name: "create_project", arguments: { key: "RSTOP", name: "Recurrence stop" } });
    await client.callTool({
      name: "create_task",
      arguments: {
        projectId: "RSTOP",
        title: "Recurring task to stop",
        dueAt: tomorrowNoon().toISOString(),
        recurrence: { rrule: "FREQ=DAILY" }
      }
    });

    const stopped = await client.callTool({
      name: "update_entity",
      arguments: { id: "RSTOP-1", recurrence: null, priority: "low" }
    });
    expect(stopped.isError).toBeFalsy();
    expect(textOf(stopped)).toContain("stopped repeating");
    expect(textOf(stopped)).toContain("low");
    expect((await describeTask("RSTOP-1")).recurrence!.active).toBe(false);

    const again = await client.callTool({ name: "update_entity", arguments: { id: "RSTOP-1", recurrence: null } });
    expect(again.isError).toBe(true);
    expect(textOf(again)).toContain("no active recurrence");

    await client.callTool({ name: "create_task", arguments: { projectId: "RSTOP", title: "Never repeated" } });
    const none = await client.callTool({ name: "update_entity", arguments: { id: "RSTOP-2", recurrence: null } });
    expect(none.isError).toBe(true);

    const resumed = await client.callTool({
      name: "update_entity",
      arguments: { id: "RSTOP-1", recurrence: { rrule: "FREQ=WEEKLY" } }
    });
    expect(resumed.isError).toBeFalsy();
    expect((await describeTask("RSTOP-1")).recurrence).toMatchObject({ active: true });
  });

  it("lists a batch of notes page by page, trashes it and restores it", async () => {
    await client.callTool({ name: "create_project", arguments: { key: "DEL", name: "Delete" } });
    await client.callTool({ name: "create_task", arguments: { projectId: "DEL", title: "Site task" } });
    for (let i = 0; i < 5; i++) {
      await client.callTool({
        name: "remember",
        arguments: { projectId: "DEL", title: `Nightly ${i}`, body: "shipped", tags: ["nightly-update"] }
      });
    }
    await client.callTool({
      name: "remember",
      arguments: { title: "Nightly kept", body: "under the task", tags: ["nightly-update"], parentId: "DEL-1" }
    });

    const filter = { projectId: "DEL", kinds: ["note"], tags: ["nightly-update"], hasParent: false };
    const refsOf = (text: string) => [...text.matchAll(/· (DEL-\d+) ·/g)].map((m) => m[1]!);
    const page1 = textOf(await client.callTool({ name: "recent", arguments: { ...filter, limit: 3 } }));
    expect(refsOf(page1)).toHaveLength(3);
    expect(page1).toContain("offset=3");
    const page2 = textOf(await client.callTool({ name: "recent", arguments: { ...filter, limit: 3, offset: 3 } }));
    expect(refsOf(page2)).toHaveLength(2);
    expect(page2).not.toContain("offset=");
    const refs = [...refsOf(page1), ...refsOf(page2)];
    expect(new Set(refs).size).toBe(5);
    expect(refs).not.toContain("DEL-7");

    const deleted = await client.callTool({ name: "delete_entities", arguments: { ids: [...refs, "DEL-999"] } });
    const deletedText = textOf(deleted);
    expect(deletedText.match(/^✓ trashed DEL-\d+ · Nightly \d/gm)).toHaveLength(5);
    expect(deletedText).toContain("✗ DEL-999: not found");
    expect(deletedText).toContain("5 ok, 1 failed");
    expect(deletedText).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);

    expect(textOf(await client.callTool({ name: "recent", arguments: filter }))).toBe("no recent entities");
    const stillThere = textOf(
      await client.callTool({ name: "recent", arguments: { projectId: "DEL", tags: ["nightly-update"] } })
    );
    expect(stillThere).toContain("Nightly kept");
    const searched = textOf(await client.callTool({ name: "search", arguments: { query: "Nightly", projectId: "DEL" } }));
    expect(searched).not.toContain("Nightly 0");

    const again = textOf(await client.callTool({ name: "delete_entities", arguments: { ids: [refs[0]!] } }));
    expect(again).toContain("already in trash");
    expect(again).toContain("1 ok, 0 failed");

    const restored = textOf(await client.callTool({ name: "restore_entities", arguments: { ids: [...refs, "DEL-1"] } }));
    expect(restored.match(/^✓ restored DEL-\d+ · Nightly \d/gm)).toHaveLength(5);
    expect(restored).toContain("✓ not in trash: DEL-1");
    expect(restored).toContain("6 ok, 0 failed");
    expect(refsOf(textOf(await client.callTool({ name: "recent", arguments: filter }))).sort()).toEqual([...refs].sort());

    const none = await client.callTool({ name: "delete_entities", arguments: { ids: [] } });
    expect(none.isError).toBe(true);
  });

  it("write tools and listings print references, never UUIDs", async () => {
    const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;
    const project = await client.callTool({ name: "create_project", arguments: { key: "NOID", name: "No ids" } });
    const again = await client.callTool({ name: "create_project", arguments: { key: "NOID", name: "No ids" } });
    const parent = await client.callTool({ name: "create_task", arguments: { projectId: "NOID", title: "Parent" } });
    const child = await client.callTool({
      name: "create_task",
      arguments: { projectId: "NOID", title: "Child", parentId: "NOID-1" }
    });
    const note = await client.callTool({ name: "remember", arguments: { projectId: "NOID", body: "A memory" } });
    const feedback = await client.callTool({
      name: "submit_feedback",
      arguments: { category: "idea", title: "References everywhere" }
    });
    const projects = await client.callTool({ name: "list_projects", arguments: {} });
    for (const result of [project, again, parent, child, note, feedback, projects]) {
      expect(textOf(result)).not.toMatch(uuid);
    }
    expect(textOf(again)).toBe("project NOID already exists");
    const overview = await client.readResource({ uri: "botnote://workspace" });
    expect((overview.contents as Array<{ text: string }>)[0]?.text).not.toMatch(/\(id: /);

    const fetched = await getEntityText("NOID-2");
    expect(fetched).toMatch(/^NOID-2 · /);
    expect(fetched).toContain("\nparent: NOID-1\n");
    expect(fetched).not.toMatch(uuid);
    const noteRef = textOf(note).match(/remembered (\S+) ·/)![1]!;
    expect(await getEntityText(noteRef)).not.toMatch(uuid);
  });

  it("get_entity prints compact text: a summary line, the fields that say something, the whole body", async () => {
    await client.callTool({ name: "create_project", arguments: { key: "CMP", name: "Compact output" } });
    const body = `${"A long paragraph of task context. ".repeat(60)}\n\n## Children\nnot a section, body text`;
    await client.callTool({
      name: "create_task",
      arguments: {
        projectId: "CMP",
        title: "Parent task",
        body,
        priority: "high",
        tags: ["alpha", "beta"],
        dueAt: "2031-03-04T09:30:00.000Z"
      }
    });
    await client.callTool({ name: "create_task", arguments: { projectId: "CMP", title: "Child one", parentId: "CMP-1" } });
    await client.callTool({
      name: "update_entity",
      arguments: { id: "CMP-2", status: "rejected" }
    });

    const parent = await getEntityText("CMP-1");
    const [head, ...rest] = parent.split("\n\n");
    expect(head!.split("\n")).toEqual([
      "CMP-1 · Parent task [alpha, beta] (open, high, due 2031-03-04T09:30Z, assigned to Owner (you))",
      expect.stringMatching(/^by \S.* · created \d{4}-\d{2}-\d{2}$/)
    ]);
    expect(rest.join("\n\n")).toBe(`${body}\n\n## Children (1/1 tasks closed)\n- CMP-2 · Child one (rejected, assigned to Owner (you))`);
    expect(parent).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
    for (const field of ["workspaceId", "idempotencyKey", "accessCount", "metadata", "actorTokenId", "{"]) {
      expect(parent).not.toContain(field);
    }

    const child = await getEntityText("CMP-2");
    expect(child).toMatch(/^CMP-2 · Child one \(rejected, assigned to Owner \(you\)\)\nparent: CMP-1\nby /);
    expect(child).not.toContain("\n\n");

    await client.callTool({ name: "update_entity", arguments: { id: "CMP-1", status: "done" } });
    expect(await getEntityText("CMP-1")).toMatch(
      /^CMP-1 · Parent task \[alpha, beta\] \(done, high, done \S+Z, assigned to Owner \(you\)\)\ndue: 2031-03-04T09:30Z\nby /
    );

    const remembered = await client.callTool({
      name: "remember",
      arguments: { body: "Workspace memory shown compactly", pinned: true, tags: ["conv"] }
    });
    const noteRef = textOf(remembered).match(/remembered (note\/[0-9a-f]{8})/)![1]!;
    const note = await getEntityText(noteRef);
    expect(note.split("\n")).toEqual([
      `${noteRef} · Workspace memory shown compactly [conv] (note)`,
      "pinned",
      expect.stringMatching(/^by .* · created \d{4}-\d{2}-\d{2}$/),
      "",
      "Workspace memory shown compactly"
    ]);

    const inProject = await client.callTool({
      name: "submit_feedback",
      arguments: { category: "idea", title: "Compact feedback", tool: "get_entity" }
    });
    const feedbackRef = textOf(inProject).match(/feedback filed \(idea\): (\S+) ·/)![1]!;
    expect(await getEntityText(feedbackRef)).toMatch(/\nmetadata: \{.*"category":"idea".*\}\n/);

    await client.callTool({ name: "delete_entities", arguments: { ids: ["CMP-2"] } });
    expect(await getEntityText("CMP-2")).toMatch(/\nin trash since \d{4}-\d{2}-\d{2}\n/);
  });

  it("reads workspace_overview resource", async () => {
    const result = await client.readResource({ uri: "botnote://workspace" });
    const contents = result.contents as Array<{ text: string }>;
    expect(contents[0]?.text).toMatch(/# botnote workspace/);
    expect(contents[0]?.text).toMatch(/## Projects/);
  });

  it("strips bodyVec and bodyTsv from all entity-returning tools", async () => {
    // Set up a project and entity to exercise every entity-returning tool.
    const cpResp = await client.callTool({
      name: "create_project",
      arguments: { key: "STRIP", name: "Strip Fields Test" }
    });
    const cpText = (cpResp.content as Array<{ text: string }>)[0]?.text ?? "";
    const projectId = await idFrom(cpText);
    expect(projectId).toMatch(/^[0-9a-f-]{36}$/);

    const dueAt = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000);
    dueAt.setUTCHours(12, 0, 0, 0);

    // create_task — text format, just check the text response
    const taskResp = await client.callTool({
      name: "create_task",
      arguments: {
        projectId,
        title: "Strip test task",
        body: "checking that embedding fields are stripped from responses",
        actorKind: "agent",
        dueAt: dueAt.toISOString(),
        idempotencyKey: "strip-task-1"
      }
    });
    const taskText = (taskResp.content as Array<{ text: string }>)[0]?.text ?? "";
    const taskId = await idFrom(taskText);
    expect(taskId).toMatch(/^[0-9a-f-]{36}$/);
    assertNoInternalFields(taskText, "create_task");

    // remember — text format
    const noteResp = await client.callTool({
      name: "remember",
      arguments: {
        projectId,
        title: "Strip test note",
        body: "also checking that tsvector fields are absent from responses",
        actorKind: "agent",
        idempotencyKey: "strip-note-1"
      }
    });
    const noteText = (noteResp.content as Array<{ text: string }>)[0]?.text ?? "";
    const noteId = await idFrom(noteText);
    assertNoInternalFields(noteText, "remember");

    // get_entity — text format
    const getResp = await client.callTool({ name: "get_entity", arguments: { id: taskId! } });
    const getEntityText = (getResp.content as Array<{ text: string }>)[0]?.text ?? "";
    assertNoInternalFields(getEntityText, "get_entity");

    // get_entity_by_key — text format
    const getByKeyResp = await client.callTool({
      name: "get_entity_by_key",
      arguments: { projectKey: "STRIP", sequenceId: 1 }
    });
    const getByKeyText = (getByKeyResp.content as Array<{ text: string }>)[0]?.text ?? "";
    assertNoInternalFields(getByKeyText, "get_entity_by_key");

    // update_entity — text format
    const updateResp = await client.callTool({
      name: "update_entity",
      arguments: { id: taskId!, body: "updated body text" }
    });
    const updateText = (updateResp.content as Array<{ text: string }>)[0]?.text ?? "";
    assertNoInternalFields(updateText, "update_entity");

    // related — text format (list of summarized entities)
    const relatedResp = await client.callTool({
      name: "related",
      arguments: { id: projectId! }
    });
    const relatedText = (relatedResp.content as Array<{ text: string }>)[0]?.text ?? "";
    assertNoInternalFields(relatedText, "related");

    // recent — text format
    const recentResp = await client.callTool({
      name: "recent",
      arguments: { projectId, limit: 5 }
    });
    const recentText = (recentResp.content as Array<{ text: string }>)[0]?.text ?? "";
    assertNoInternalFields(recentText, "recent");

    // search — text format
    const searchResp = await client.callTool({
      name: "search",
      arguments: { query: "strip test", projectId, limit: 5 }
    });
    const searchText = (searchResp.content as Array<{ text: string }>)[0]?.text ?? "";
    assertNoInternalFields(searchText, "search");

    // a repeating task — text from update_entity and get_entity
    const configResp = await client.callTool({
      name: "update_entity",
      arguments: { id: taskId!, recurrence: { rrule: "FREQ=DAILY", timezone: "UTC" } }
    });
    const configText = (configResp.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(configText).toContain("repeats:");
    assertNoInternalFields(configText, "update_entity (recurrence)");

    const recurrenceResp = await client.callTool({ name: "get_entity", arguments: { id: taskId! } });
    const recurrenceText = (recurrenceResp.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(recurrenceText).toMatch(/^repeats: /m);
    assertNoInternalFields(recurrenceText, "get_entity (repeating task)");

    // opening_brief — markdown format
    const briefResp = await client.callTool({
      name: "opening_brief",
      arguments: { projectId }
    });
    const briefText = (briefResp.content as Array<{ text: string }>)[0]?.text ?? "";
    assertNoInternalFields(briefText, "opening_brief");

    // skip_occurrence — text format with two entity summaries
    await client.callTool({
      name: "update_entity",
      arguments: { id: taskId!, status: "done" }
    });
    const skipResp = await client.callTool({
      name: "skip_occurrence",
      arguments: { taskId: taskId! }
    });
    const skipText = (skipResp.content as Array<{ text: string }>)[0]?.text ?? "";
    assertNoInternalFields(skipText, "skip_occurrence");
  });

  it("list_tasks returns overdue / scheduled / backlog buckets", async () => {
    const cpResp = await client.callTool({
      name: "create_project",
      arguments: { key: "LTT", name: "List Tasks Test" }
    });
    const cpText = (cpResp.content as Array<{ text: string }>)[0]?.text ?? "";
    const projectId = await idFrom(cpText);
    expect(projectId).toMatch(/^[0-9a-f-]{36}$/);

    // Backlog (no due date)
    await client.callTool({
      name: "create_task",
      arguments: { projectId, title: "Backlog task", actorKind: "agent" }
    });

    // Overdue (due in the past)
    await client.callTool({
      name: "create_task",
      arguments: {
        projectId,
        title: "Overdue task",
        actorKind: "agent",
        dueAt: "2020-01-01T12:00:00.000Z"
      }
    });

    // Scheduled (due in the future)
    const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000);
    tomorrow.setUTCHours(12, 0, 0, 0);
    await client.callTool({
      name: "create_task",
      arguments: {
        projectId,
        title: "Scheduled task",
        actorKind: "agent",
        dueAt: tomorrow.toISOString()
      }
    });

    // Query with a future window so the scheduled task lands in it
    const from = new Date().toISOString();
    const to = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString();

    const listResp = await client.callTool({
      name: "list_tasks",
      arguments: { projectId, from, to, includeBacklog: true, includeDone: false }
    });
    const listText = (listResp.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(listText).toContain("## Overdue");
    expect(listText).toContain("Overdue task");
    expect(listText).toContain("## Scheduled");
    expect(listText).toContain("Scheduled task");
    expect(listText).toContain("## Backlog");
    expect(listText).toContain("Backlog task");
    assertNoInternalFields(listText, "list_tasks");
  });

  it("list_tasks marks tasks whose blocker is still open", async () => {
    const cpResp = await client.callTool({
      name: "create_project",
      arguments: { key: "LTB", name: "List Tasks Blocked" }
    });
    const projectId = await idFrom(cpResp);
    const idOf = idFrom;
    const blockerId = await idOf(
      await client.callTool({
        name: "create_task",
        arguments: { projectId, title: "Blocker task", actorKind: "agent" }
      })
    );
    const blockedId = await idOf(
      await client.callTool({
        name: "create_task",
        arguments: { projectId, title: "Blocked task", actorKind: "agent" }
      })
    );
    await client.callTool({
      name: "link",
      arguments: { fromId: blockerId, toId: blockedId, kind: "blocks" }
    });

    const listResp = await client.callTool({
      name: "list_tasks",
      arguments: { projectId, includeBacklog: true, includeDone: false }
    });
    const text = (listResp.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(text).toMatch(/LTB-2 · Blocked task \(open, BLOCKED by LTB-1, assigned to Owner \(you\)\)/);
    expect(text).toMatch(/LTB-1 · Blocker task \(open, assigned to Owner \(you\)\)/);
    assertNoInternalFields(text, "list_tasks blocked");
  });

  it("list_tasks returns 'no tasks' when empty", async () => {
    const cpResp = await client.callTool({
      name: "create_project",
      arguments: { key: "LTE", name: "List Tasks Empty" }
    });
    const projectId = await idFrom(cpResp);
    expect(projectId).toMatch(/^[0-9a-f-]{36}$/);

    const from = "2099-01-01T00:00:00.000Z";
    const to = "2099-01-02T00:00:00.000Z";
    const listResp = await client.callTool({
      name: "list_tasks",
      arguments: { projectId, from, to, includeBacklog: false }
    });
    const listText = (listResp.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(listText).toBe("no tasks");
  });

  it("list_tags returns tag counts and is scoped by projectId", async () => {
    const cpResp = await client.callTool({
      name: "create_project",
      arguments: { key: "LTAG", name: "List Tags Test" }
    });
    const projectId = await idFrom(cpResp);
    expect(projectId).toMatch(/^[0-9a-f-]{36}$/);

    await client.callTool({
      name: "create_task",
      arguments: { projectId, title: "Tagged task 1", tags: ["alpha", "beta"], actorKind: "agent" }
    });
    await client.callTool({
      name: "create_task",
      arguments: { projectId, title: "Tagged task 2", tags: ["alpha", "gamma"], actorKind: "agent" }
    });

    const tagsResp = await client.callTool({
      name: "list_tags",
      arguments: { projectId }
    });
    const tagsText = (tagsResp.content as Array<{ text: string }>)[0]?.text ?? "";
    // alpha appears twice, so it should be first
    expect(tagsText).toContain("alpha (2)");
    expect(tagsText).toContain("beta (1)");
    expect(tagsText).toContain("gamma (1)");
    // alpha (2) should appear before beta (1) and gamma (1)
    expect(tagsText.indexOf("alpha")).toBeLessThan(tagsText.indexOf("beta"));
  });

  it("list_tags returns 'no tags' when empty", async () => {
    const cpResp = await client.callTool({
      name: "create_project",
      arguments: { key: "LTGE", name: "List Tags Empty" }
    });
    const projectId = await idFrom(cpResp);
    expect(projectId).toMatch(/^[0-9a-f-]{36}$/);

    const tagsResp = await client.callTool({
      name: "list_tags",
      arguments: { projectId }
    });
    const tagsText = (tagsResp.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(tagsText).toBe("no tags");
  });

  it("get_links returns typed edges by direction and kind", async () => {
    const cpResp = await client.callTool({
      name: "create_project",
      arguments: { key: "GLK", name: "Get Links Test" }
    });
    const projectId = await idFrom(cpResp);
    expect(projectId).toMatch(/^[0-9a-f-]{36}$/);

    const taskAResp = await client.callTool({
      name: "create_task",
      arguments: { projectId, title: "Task A (blocker)", actorKind: "agent" }
    });
    const taskAId = await idFrom(taskAResp);
    expect(taskAId).toMatch(/^[0-9a-f-]{36}$/);

    const taskBResp = await client.callTool({
      name: "create_task",
      arguments: { projectId, title: "Task B (blocked)", actorKind: "agent" }
    });
    const taskBId = await idFrom(taskBResp);
    expect(taskBId).toMatch(/^[0-9a-f-]{36}$/);

    // Link A -[blocks]-> B
    await client.callTool({
      name: "link",
      arguments: { fromId: taskAId, toId: taskBId, kind: "blocks" }
    });

    // get_links on A (outgoing) should return B
    const outResp = await client.callTool({
      name: "get_links",
      arguments: { id: taskAId, direction: "outgoing" }
    });
    const outText = (outResp.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(outText).toContain("blocks ▸ outgoing");
    expect(outText).toContain("Task B");
    assertNoInternalFields(outText, "get_links outgoing");

    // get_links on B (incoming) should return A
    const inResp = await client.callTool({
      name: "get_links",
      arguments: { id: taskBId, direction: "incoming" }
    });
    const inText = (inResp.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(inText).toContain("blocks ▸ incoming");
    expect(inText).toContain("Task A");

    // get_links on B with kind=references should return "no links"
    const noResp = await client.callTool({
      name: "get_links",
      arguments: { id: taskBId, direction: "outgoing", kind: "references" }
    });
    const noText = (noResp.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(noText).toBe("no links");
  });

  it("resolves KEY-SEQ refs in update_entity and link", async () => {
    const cpResp = await client.callTool({
      name: "create_project",
      arguments: { key: "KSEQ", name: "Key-seq Resolution Test" }
    });
    const cpText = (cpResp.content as Array<{ text: string }>)[0]?.text ?? "";
    const projectId = await idFrom(cpText);
    expect(projectId).toMatch(/^[0-9a-f-]{36}$/);

    // Create two tasks; they will get sequenceId 1 and 2 in project KSEQ
    const t1Resp = await client.callTool({
      name: "create_task",
      arguments: { projectId, title: "Key-seq task alpha", actorKind: "agent" }
    });
    const t1Id = await idFrom(t1Resp);
    expect(t1Id).toMatch(/^[0-9a-f-]{36}$/);

    const t2Resp = await client.callTool({
      name: "create_task",
      arguments: { projectId, title: "Key-seq task beta", actorKind: "agent" }
    });
    const t2Id = await idFrom(t2Resp);
    expect(t2Id).toMatch(/^[0-9a-f-]{36}$/);

    // Resolve the sequence IDs assigned to the two tasks
    const seq1 = (await restEntity(t1Id!))!.sequenceId!;
    expect(seq1).toBeGreaterThan(0);
    expect(await getEntityText(t1Id!)).toMatch(new RegExp(`^KSEQ-${seq1} · Key-seq task alpha`));

    const seq2 = (await restEntity(t2Id!))!.sequenceId!;

    // update_entity using KEY-SEQ ref
    const keySeq1 = `KSEQ-${seq1}`;
    const updateResp = await client.callTool({
      name: "update_entity",
      arguments: { id: keySeq1, title: "Key-seq task alpha (updated via KEY-SEQ)" }
    });
    const updateText = (updateResp.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(updateText).toContain("alpha (updated via KEY-SEQ)");

    // link using KEY-SEQ refs for both fromId and toId
    const keySeq2 = `KSEQ-${seq2}`;
    const linkResp = await client.callTool({
      name: "link",
      arguments: { fromId: keySeq1, toId: keySeq2, kind: "blocks" }
    });
    const linkText = (linkResp.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(linkText).toMatch(/linked .+ -\[blocks\]-> .+/);

    // Confirm the link resolves via get_links with the UUID
    const linksResp = await client.callTool({
      name: "get_links",
      arguments: { id: t1Id!, direction: "outgoing" }
    });
    const linksText = (linksResp.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(linksText).toContain("blocks ▸ outgoing");
    expect(linksText).toContain("beta");
  });

  it("update_entity reports the new KEY-SEQ when a task moves projects", async () => {
    const projectIdOf = async (key: string) => {
      const resp = await client.callTool({ name: "create_project", arguments: { key, name: `${key} project` } });
      return await idFrom(resp);
    };
    const srcId = await projectIdOf("MVSRC");
    const dstId = await projectIdOf("MVDST");
    await client.callTool({ name: "create_task", arguments: { projectId: srcId, title: "Moving task" } });
    await client.callTool({ name: "create_task", arguments: { projectId: dstId, title: "Already there" } });

    const resp = await client.callTool({
      name: "update_entity",
      arguments: { id: "MVSRC-1", projectId: dstId }
    });
    const text = (resp.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(text).toContain("updated MVDST-2 · Moving task");
    expect(text).toContain("moved MVSRC-1 → MVDST-2");

    const untouched = await client.callTool({ name: "update_entity", arguments: { id: "MVDST-1", title: "Still there" } });
    expect((untouched.content as Array<{ text: string }>)[0]?.text).not.toContain("moved");
  });

  it("accepts a project key wherever a tool takes a project", async () => {
    const text = (resp: unknown) => ((resp as { content: Array<{ text: string }> }).content[0]?.text ?? "");
    await client.callTool({ name: "create_project", arguments: { key: "PKSRC", name: "Key source" } });
    await client.callTool({ name: "create_project", arguments: { key: "PKDST", name: "Key target" } });

    const created = await client.callTool({
      name: "create_task",
      arguments: { projectId: "pksrc", title: "Keyed task", tags: ["keyed-tag"] }
    });
    expect(text(created)).toContain("PKSRC-1 · Keyed task");
    const remembered = await client.callTool({
      name: "remember",
      arguments: { projectId: "PKSRC", body: "Project keys are accepted in place of UUIDs" }
    });
    expect(text(remembered)).toContain("remembered PKSRC-2");

    const search = await client.callTool({ name: "search", arguments: { query: "Keyed task", projectId: "PKSRC" } });
    expect(text(search)).toContain("PKSRC-1 · Keyed task");
    const tasks = await client.callTool({ name: "list_tasks", arguments: { projectIds: ["PKSRC", "PKDST"] } });
    expect(text(tasks)).toContain("PKSRC-1 · Keyed task");
    const recent = await client.callTool({ name: "recent", arguments: { projectId: "PKSRC" } });
    expect(text(recent)).toContain("PKSRC-1");
    const tags = await client.callTool({ name: "list_tags", arguments: { projectId: "PKSRC" } });
    expect(text(tags)).toBe("keyed-tag (1)");
    const brief = await client.callTool({ name: "opening_brief", arguments: { projectId: "PKSRC" } });
    expect(text(brief)).toContain("Keyed task");
    const project = await client.callTool({ name: "get_project", arguments: { projectId: "PKSRC" } });
    expect(JSON.parse(text(project)).key).toBe("PKSRC");

    const moved = await client.callTool({ name: "update_entity", arguments: { id: "PKSRC-1", projectId: "PKDST" } });
    expect(text(moved)).toContain("moved PKSRC-1 → PKDST-1");

    const unknown = await client.callTool({ name: "create_task", arguments: { projectId: "NOPE", title: "Nowhere" } });
    expect(unknown.isError).toBe(true);
  });

  it("resolves the kind/prefix label that tool output prints for entities without a KEY-SEQ", async () => {
    const remembered = await client.callTool({
      name: "remember",
      arguments: { body: "Workspace-level memory with no project and so no KEY-SEQ" }
    });
    const rememberedText = (remembered.content as Array<{ text: string }>)[0]?.text ?? "";
    const label = rememberedText.match(/remembered (note\/[0-9a-f]{8})/)?.[1];
    expect(label).toBeTruthy();

    const fetched = await client.callTool({ name: "get_entity", arguments: { id: label! } });
    expect(fetched.isError).toBeFalsy();
    expect((fetched.content as Array<{ text: string }>)[0]?.text).toContain("Workspace-level memory with no project");
  });

  it("update_entity bodyAppend appends atomically", async () => {
    const cpResp = await client.callTool({
      name: "create_project",
      arguments: { key: "BAPP", name: "BodyAppend Test" }
    });
    const projectId = await idFrom(cpResp);
    expect(projectId).toMatch(/^[0-9a-f-]{36}$/);

    // Create a task with initial body
    const taskResp = await client.callTool({
      name: "create_task",
      arguments: { projectId, title: "Append test task", body: "initial content", actorKind: "agent" }
    });
    const taskId = await idFrom(taskResp);
    expect(taskId).toMatch(/^[0-9a-f-]{36}$/);

    // Append to non-empty body — should separate with blank line
    await client.callTool({
      name: "update_entity",
      arguments: { id: taskId!, bodyAppend: "appended text" }
    });

    expect((await restEntity(taskId!))!.body).toBe("initial content\n\nappended text");
    expect(await getEntityText(taskId!)).toMatch(/\n\ninitial content\n\nappended text$/);

    // Append to empty body — should NOT prepend blank line
    const emptyTaskResp = await client.callTool({
      name: "create_task",
      arguments: { projectId, title: "Empty body task", body: "", actorKind: "agent" }
    });
    const emptyTaskId = await idFrom(emptyTaskResp);
    await client.callTool({
      name: "update_entity",
      arguments: { id: emptyTaskId!, bodyAppend: "first append" }
    });
    expect((await restEntity(emptyTaskId!))!.body).toBe("first append");
  });

  it("summarizeEntity includes status and due date for tasks", async () => {
    const cpResp = await client.callTool({
      name: "create_project",
      arguments: { key: "SUMM", name: "Summarize Test" }
    });
    const projectId = await idFrom(cpResp);
    expect(projectId).toMatch(/^[0-9a-f-]{36}$/);

    // Create a task with dueAt and priority
    const dueAt = "2099-12-25T12:00:00.000Z";
    const taskResp = await client.callTool({
      name: "create_task",
      arguments: {
        projectId,
        title: "Summarize test task",
        actorKind: "agent",
        dueAt,
        priority: "high",
        status: "open"
      }
    });
    const taskId = await idFrom(taskResp);
    expect(taskId).toMatch(/^[0-9a-f-]{36}$/);

    // recent should include status, priority, and due date in the summary
    const recentResp = await client.callTool({
      name: "recent",
      arguments: { projectId, limit: 5 }
    });
    const recentText = (recentResp.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(recentText).toContain("open");
    expect(recentText).toContain("high");
    expect(recentText).toContain("due 2099-12-25");

    // list_tasks also uses summarizeEntity
    const listResp = await client.callTool({
      name: "list_tasks",
      arguments: {
        projectId,
        from: new Date().toISOString(),
        to: "2100-01-01T00:00:00.000Z",
        includeBacklog: false
      }
    });
    const listText = (listResp.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(listText).toContain("open");
    expect(listText).toContain("high");
    expect(listText).toContain("due 2099-12-25");

    // Mark task done and verify completedAt shows instead of dueAt
    await client.callTool({
      name: "update_entity",
      arguments: { id: taskId!, status: "done" }
    });
    const doneResp = await client.callTool({
      name: "recent",
      arguments: { projectId, limit: 5 }
    });
    const doneText = (doneResp.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(doneText).toContain("done");
    // completedAt should be today's date
    const todayPrefix = new Date().toISOString().slice(0, 10);
    expect(doneText).toContain(`done ${todayPrefix}`);
  });

  it("update_entity with non-existent id returns structured isError", async () => {
    const resp = await client.callTool({
      name: "update_entity",
      arguments: { id: "00000000-0000-0000-0000-000000000000", title: "will fail" }
    });
    // Should return isError true rather than throwing an unhandled exception
    expect(resp.isError).toBe(true);
    const text = (resp.content as Array<{ text: string }>)[0]?.text ?? "";
    // The REST backend throws an unhandled error resulting in HTTP 500; the
    // MCP layer must still catch it and return a structured error (not throw).
    expect(text).toBeTruthy();
    expect(text.length).toBeGreaterThan(0);
  });

  it("context tool returns now, timezone, version, and projects", async () => {
    const resp = await client.callTool({ name: "context", arguments: {} });
    expect(resp.isError).toBeFalsy();
    const text = (resp.content as Array<{ text: string }>)[0]?.text ?? "";
    // now: should be an ISO datetime
    expect(text).toMatch(/^now: \d{4}-\d{2}-\d{2}T/m);
    // timezone: should be present
    expect(text).toMatch(/^timezone: /m);
    // version: should be present
    expect(text).toMatch(/^version: /m);
    // projects: header present
    expect(text).toContain("projects:");
  });

  it("opening_brief includes server time and timezone line", async () => {
    const cpResp = await client.callTool({
      name: "create_project",
      arguments: { key: "OBRTZ", name: "Opening Brief TZ Test" }
    });
    const projectId = await idFrom(cpResp);
    expect(projectId).toMatch(/^[0-9a-f-]{36}$/);

    const briefResp = await client.callTool({
      name: "opening_brief",
      arguments: { projectId }
    });
    const briefText = (briefResp.content as Array<{ text: string }>)[0]?.text ?? "";
    // Should contain Server time with ISO datetime
    expect(briefText).toMatch(/Server time: \d{4}-\d{2}-\d{2}T/);
    // Should contain timezone label
    expect(briefText).toMatch(/timezone: /);
  });

  it("update_entities batch tool applies partial success", async () => {
    const cpResp = await client.callTool({
      name: "create_project",
      arguments: { key: "BTCH", name: "Batch Update Test" }
    });
    const projectId = await idFrom(cpResp);
    expect(projectId).toMatch(/^[0-9a-f-]{36}$/);

    const t1 = await client.callTool({
      name: "create_task",
      arguments: { projectId, title: "Batch task 1", actorKind: "agent" }
    });
    const t1Id = await idFrom(t1);

    const t2 = await client.callTool({
      name: "create_task",
      arguments: { projectId, title: "Batch task 2", actorKind: "agent" }
    });
    const t2Id = await idFrom(t2);

    expect(t1Id).toMatch(/^[0-9a-f-]{36}$/);
    expect(t2Id).toMatch(/^[0-9a-f-]{36}$/);

    // Batch update: two valid + one bad id
    const batchResp = await client.callTool({
      name: "update_entities",
      arguments: {
        items: [
          { id: t1Id!, status: "done" },
          { id: t2Id!, title: "Batch task 2 (updated)" },
          { id: "00000000-0000-0000-0000-000000000000", status: "done" }
        ]
      }
    });
    const batchText = (batchResp.content as Array<{ text: string }>)[0]?.text ?? "";

    // Two successes, one failure
    expect(batchText).toContain("2 ok, 1 failed");
    expect(batchText).toMatch(/✓ .+Batch task 1/);
    expect(batchText).toMatch(/✓ .+Batch task 2 \(updated\)/);
    expect(batchText).toMatch(/✗ 00000000-0000-0000-0000-000000000000:/);

    // Verify the good ones were actually updated
    expect((await restEntity(t1Id!))!.status).toBe("done");
    expect(await getEntityText(t1Id!)).toMatch(/^\S+ · Batch task 1 \(done, /);
    expect((await restEntity(t2Id!))!.title).toBe("Batch task 2 (updated)");
  });

  it("get_entity_by_key accepts a whole KEY-SEQ identifier, and worklog tools accept id aliases", async () => {
    const cpResp = await client.callTool({
      name: "create_project",
      arguments: { key: "ALIAS", name: "Identifier Tolerance Test" }
    });
    const projectId = await idFrom(cpResp);

    const taskResp = await client.callTool({
      name: "create_task",
      arguments: { projectId, title: "Tolerate every identifier spelling", actorKind: "agent" }
    });
    const taskId = await idFrom(taskResp);
    const seqJson = { sequenceId: (await restEntity(taskId!))!.sequenceId! };
    const key = `ALIAS-${seqJson.sequenceId}`;
    const expected = await getEntityText(taskId!);
    expect(expected).toMatch(new RegExp(`^${key} · Tolerate every identifier spelling`));

    // All three spellings of the identifier reach the same entity.
    for (const args of [
      { key },
      { key: key.toLowerCase() },
      { id: key },
      { projectKey: "ALIAS", sequenceId: seqJson.sequenceId },
      { projectKey: key }
    ]) {
      const resp = await client.callTool({ name: "get_entity_by_key", arguments: args });
      expect(textOf(resp), `get_entity_by_key ${JSON.stringify(args)}`).toBe(expected);
    }

    // Worklog tools take id, entityId, or parentId.
    const viaParentId = await client.callTool({
      name: "add_worklog",
      arguments: { parentId: key, body: "filed via parentId", actorKind: "agent" }
    });
    expect(viaParentId.isError).toBeFalsy();
    const viaEntityId = await client.callTool({
      name: "add_worklog",
      arguments: { entityId: taskId!, body: "filed via entityId", actorKind: "agent" }
    });
    expect(viaEntityId.isError).toBeFalsy();

    const listResp = await client.callTool({
      name: "list_worklog",
      arguments: { entityId: key }
    });
    const listText = (listResp.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(listText).toContain("filed via parentId");
    expect(listText).toContain("filed via entityId");

    // No reference at all is still an error, and it names the accepted spellings.
    const missingResp = await client.callTool({
      name: "add_worklog",
      arguments: { body: "nowhere to go", actorKind: "agent" }
    });
    expect(missingResp.isError).toBe(true);
    expect((missingResp.content as Array<{ text: string }>)[0]?.text).toContain("entityId");
  });

  it("REST answers 409 when writing to a trashed entity and still serves it on GET", async () => {
    const project = await fetch(`${baseUrl}/v1/projects`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ key: "RTRS", name: "REST trash" })
    }).then((r) => r.json() as Promise<{ id: string }>);
    const task = await fetch(`${baseUrl}/v1/tasks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectId: project.id, title: "trash me" })
    }).then((r) => r.json() as Promise<{ id: string }>);
    expect((await fetch(`${baseUrl}/v1/entities/${task.id}`, { method: "DELETE" })).status).toBeLessThan(300);

    const got = await fetch(`${baseUrl}/v1/entities/${task.id}`);
    expect(got.status).toBe(200);
    expect(((await got.json()) as { deletedAt: string | null }).deletedAt).not.toBeNull();

    const patched = await fetch(`${baseUrl}/v1/entities/${task.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "done" })
    });
    expect(patched.status).toBe(409);
    expect(((await patched.json()) as { message: string }).message).toContain("restore first");

    const logged = await fetch(`${baseUrl}/v1/entities/${task.id}/worklog`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ body: "nope", actorKind: "agent" })
    });
    expect(logged.status).toBe(409);
  });

  it("REST still serves the pre-0.2.16 /comments path, latestComments field and comment kind", async () => {
    const post = (url: string, body: unknown) =>
      fetch(`${baseUrl}${url}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body)
      });
    const project = (await post("/v1/projects", { key: "LEGC", name: "Legacy comments" }).then((r) =>
      r.json()
    )) as { id: string };
    const task = (await post("/v1/tasks", {
      projectId: project.id,
      title: "old plugin",
      status: "in_progress"
    }).then((r) => r.json())) as { id: string };

    const posted = await post(`/v1/entities/${task.id}/comments`, { body: "from an old plugin", actorKind: "agent" });
    expect(posted.status).toBe(200);
    expect(((await posted.json()) as { kind: string }).kind).toBe("worklog");

    const current = (await fetch(`${baseUrl}/v1/entities/${task.id}/worklog`).then((r) => r.json())) as Array<{
      body: string;
    }>;
    expect(current.map((e) => e.body)).toEqual(["from an old plugin"]);
    expect(await fetch(`${baseUrl}/v1/entities/${task.id}/comments`).then((r) => r.json())).toEqual(current);

    const brief = (await post("/v1/opening-brief", { projectId: project.id }).then((r) => r.json())) as {
      latestWorklog: Array<{ body: string }>;
      latestComments: Array<{ body: string }>;
    };
    expect(brief.latestWorklog.map((e) => e.body)).toEqual(["from an old plugin"]);
    expect(brief.latestComments).toEqual(brief.latestWorklog);

    const recent = (await post("/v1/recent", { projectId: project.id, kinds: ["comment"] }).then((r) =>
      r.json()
    )) as Array<{ kind: string }>;
    expect(recent.map((e) => e.kind)).toEqual(["worklog"]);
  });

  it("MCP client falls back to /comments only when the daemon lacks the /worklog route", async () => {
    const seen: string[] = [];
    const legacyDaemon = http.createServer((req, res) => {
      req.resume();
      seen.push(`${req.method} ${req.url}`);
      res.setHeader("content-type", "application/json");
      if (req.url?.startsWith("/v1/entities/gone/")) {
        res.statusCode = 404;
        res.end(JSON.stringify({ error: "client_error", message: "entity gone not found" }));
      } else if (req.url?.endsWith("/comments")) {
        res.end(JSON.stringify(req.method === "GET" ? [] : { id: "c0ffee00-0000-4000-8000-000000000000" }));
      } else {
        res.statusCode = 404;
        res.end(JSON.stringify({ message: `Route ${req.method}:${req.url} not found`, error: "Not Found", statusCode: 404 }));
      }
    });
    await new Promise<void>((resolve) => legacyDaemon.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = legacyDaemon.address() as AddressInfo;
      const c = new BotnoteHttpClient({ baseUrl: `http://127.0.0.1:${port}` });

      expect((await c.addWorklogEntry("t1", { body: "x" })).id).toBe("c0ffee00-0000-4000-8000-000000000000");
      expect(await c.listWorklog("t1")).toEqual([]);
      await expect(c.addWorklogEntry("gone", { body: "x" })).rejects.toMatchObject({ status: 404 });
      expect(seen).toEqual([
        "POST /v1/entities/t1/worklog",
        "POST /v1/entities/t1/comments",
        "GET /v1/entities/t1/worklog",
        "GET /v1/entities/t1/comments",
        "POST /v1/entities/gone/worklog"
      ]);
    } finally {
      await new Promise((resolve) => legacyDaemon.close(resolve));
    }
  });
});

describe("OKR over MCP and REST", () => {
  const text = (resp: unknown) =>
    ((resp as { content: Array<{ text: string }> }).content[0]?.text ?? "");

  it("creates, edits, scores and reviews an OKR end to end", async () => {
    await client.callTool({
      name: "create_project",
      arguments: { key: "OKRM", name: "OKR MCP" }
    });

    const objResp = await client.callTool({
      name: "upsert_objective",
      arguments: { project: "OKRM", quarter: "2026Q4", title: "Ship OKR v1", tier: "Side 2" }
    });
    expect(objResp.isError).toBeFalsy();
    expect(text(objResp)).toMatch(/created OKRM-1 · Ship OKR v1 \(objective, open\) for 2026Q4/);

    const krResp = await client.callTool({
      name: "upsert_key_result",
      arguments: { objectiveId: "OKRM-1", title: "v1 released", month: "2026-10", dueAt: "2026-10-31T12:00:00Z" }
    });
    expect(text(krResp)).toMatch(/created OKRM-2 · v1 released/);

    const noReason = await client.callTool({
      name: "upsert_key_result",
      arguments: { id: "OKRM-2", month: "2026-11" }
    });
    expect(noReason.isError).toBe(true);
    expect(text(noReason)).toMatch(/invalid request: .*reason is required/);

    const moved = await client.callTool({
      name: "upsert_key_result",
      arguments: { id: "OKRM-2", month: "2026-11", dueAt: "2026-11-14T12:00:00Z", reason: "Design checkpoint slipped" }
    });
    expect(moved.isError).toBeFalsy();

    const scored = await client.callTool({
      name: "score_key_result",
      arguments: { id: "OKRM-2", score: 40, note: "Service layer only" }
    });
    expect(text(scored)).toMatch(/scored OKRM-2 .*: 40%/);

    const okr = text(await client.callTool({ name: "get_okr", arguments: { quarter: "2026Q4", project: "OKRM" } }));
    expect(okr).toContain("# OKR 2026Q4 (2026-10 · 2026-11 · 2026-12)");
    expect(okr).toContain("## Side 2 · OKRM OKR MCP — Ship OKR v1 [OKRM-1] (open)");
    expect(okr).toContain("- 2026-11 · [OKRM-2] v1 released · due 2026-11-14 · 40% · open");

    const log = text(await client.callTool({ name: "list_worklog", arguments: { id: "OKRM-2" } }));
    expect(log).toContain("Design checkpoint slipped");
    expect(log).toContain("Service layer only");

    const review = await client.callTool({
      name: "record_review",
      arguments: {
        type: "weekly",
        period: "2026-W44",
        summary: "First review on v1.",
        outcomes: [{ title: "Shipped core schema", status: "hit", refs: ["OKRM-2"] }],
        top5: [{ title: "Finish OKR v1", refs: ["OKRM-1"] }],
        decisions: ["Use 0-100 percentage scores"]
      }
    });
    expect(text(review)).toMatch(/recorded Weekly review 2026-W44/);

    const reviews = text(
      await client.callTool({ name: "list_reviews", arguments: { quarter: "2026Q4", type: "weekly" } })
    );
    expect(reviews).toContain("1. Finish OKR v1 (OKRM-1)");
    expect(reviews).toContain("[hit] Shipped core schema (OKRM-2)");
    expect(reviews).toContain("First review on v1.");

    const rest = (await (await fetch(`${baseUrl}/v1/okr?quarter=2026Q4&includeClosed=false`)).json()) as {
      quarter: string;
      objectives: Array<{ key: string; bodyVec?: unknown; keyResults: Array<{ key: string; score: number; month: string }> }>;
    };
    expect(rest.quarter).toBe("2026Q4");
    const objective = rest.objectives.find((o) => o.key === "OKRM-1")!;
    expect(objective.bodyVec).toBeUndefined();
    expect(objective.keyResults).toEqual([expect.objectContaining({ key: "OKRM-2", score: 40, month: "2026-11" })]);

    const byPeriod = await fetch(`${baseUrl}/v1/okr/reviews/weekly/2026-W44`);
    expect(byPeriod.status).toBe(200);
    const byPeriodJson = (await byPeriod.json()) as { body: string; metadata: { summary: string } };
    expect(byPeriodJson.metadata.summary).toBe("First review on v1.");
    expect(byPeriodJson.body).toContain("First review on v1.");
    expect((await fetch(`${baseUrl}/v1/okr/reviews/weekly/2026-W45`)).status).toBe(404);

    // Direct PATCH /v1/entities/:id on OKR entities must be rejected so validation is not bypassed.
    const directPatch = await fetch(`${baseUrl}/v1/entities/${(objective as unknown as { id: string }).id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "bypass" })
    });
    expect(directPatch.status).toBe(400);

    const current = (await (await fetch(`${baseUrl}/v1/okr/current`)).json()) as { quarter: string; week: string };
    expect(current.quarter).toMatch(/^\d{4}Q[1-4]$/);
    expect(current.week).toMatch(/^\d{4}-W\d{2}$/);
  });

  it("rejects a key result month outside the objective's quarter over REST", async () => {
    const view = (await (await fetch(`${baseUrl}/v1/okr?quarter=2026Q4`)).json()) as {
      objectives: Array<{ id: string; key: string }>;
    };
    const objective = view.objectives.find((o) => o.key === "OKRM-1")!;
    const res = await fetch(`${baseUrl}/v1/okr/key-results`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ objectiveId: objective.id, title: "next year", month: "2027-01" })
    });
    expect(res.status).toBe(400);
  });
});

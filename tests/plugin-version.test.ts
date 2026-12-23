import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildServer } from "../src/rest/server.js";
import { EmbeddingService } from "../src/service/embedding.js";
import { pluginUpdateNotice } from "../src/service/opening_brief.js";
import { VERSION } from "../src/version.js";
import { createTestDb } from "./test_db.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const HEADER = "X-Botnote-Plugin-Version";
const run = promisify(execFile);

// The server under test is one minor version ahead of the plugin in this
// repository, so the real hook script and manifests count as outdated.
vi.mock("../src/version.js", async () => {
  const { readFileSync: read } = await import("node:fs");
  const manifest = JSON.parse(read("plugins/botnote/.claude-plugin/plugin.json", "utf8")) as { version: string };
  const [major, minor] = manifest.version.split(".");
  return { VERSION: `${major}.${Number(minor) + 1}.0` };
});

const pluginVersion = (
  JSON.parse(readFileSync(path.join(ROOT, "plugins/botnote/.claude-plugin/plugin.json"), "utf8")) as { version: string }
).version;
const NOTICE = `botnote plugin ${pluginVersion} is older than this server (${VERSION})`;

const { db, pool } = createTestDb();
let server: FastifyInstance;
let baseUrl: string;

beforeAll(async () => {
  await db.execute(sql`
    TRUNCATE recurrence_exceptions, recurrence_rules, entities, edges, projects, tokens, sessions
    RESTART IDENTITY CASCADE
  `);
  server = await buildServer({ db, embedding: new EmbeddingService(db), logLevel: "warn" });
  await server.listen({ port: 0, host: "127.0.0.1" });
  const addr = server.server.address();
  if (typeof addr !== "object" || addr === null) throw new Error("could not derive daemon address");
  baseUrl = `http://127.0.0.1:${addr.port}`;
}, 30000);

afterAll(async () => {
  await server?.close();
  await pool.end();
}, 10000);

async function restBrief(version?: string): Promise<{ markdown: string; pluginNotice?: string }> {
  const res = await fetch(`${baseUrl}/v1/opening-brief`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(version ? { [HEADER]: version } : {}) },
    body: "{}"
  });
  return (await res.json()) as { markdown: string; pluginNotice?: string };
}

async function toolBrief(version?: string): Promise<string> {
  const client = new Client({ name: "plugin-version-test", version: "0.0.1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: version ? { headers: { [HEADER]: version } } : undefined
    })
  );
  try {
    const result = await client.callTool({ name: "opening_brief", arguments: {} });
    return (result.content as Array<{ text: string }>)[0]!.text;
  } finally {
    await client.close();
  }
}

describe("pluginUpdateNotice", () => {
  it.each([
    ["0.2.26", "0.5.10", true],
    ["0.4.99", "0.5.0", true],
    ["v0.4.0", "0.5.0", true],
    ["1.2.3-beta.1", "1.3.0", true],
    ["0.5.9", "0.5.10", false],
    ["0.5.10", "0.5.10", false],
    ["0.6.0", "0.5.10", false],
    ["0.9.0", "1.0.0", false],
    ["2.0.0", "1.4.0", false],
    [undefined, "0.5.10", false],
    ["", "0.5.10", false],
    ["latest", "0.5.10", false],
    ["0.5", "0.6.0", false],
    ["0.4.0", "dev", false]
  ])("plugin %s against server %s: notice %s", (plugin, server, expected) => {
    const notice = pluginUpdateNotice(plugin, server);
    expect(notice !== null).toBe(expected);
    if (notice) {
      expect(notice).toContain(`plugin ${plugin} is older than this server (${server})`);
      expect(notice).not.toContain("\n");
    }
  });
});

describe("opening brief of a server newer than the plugin", () => {
  it("REST puts one notice line first for an old plugin and stays silent otherwise", async () => {
    const old = await restBrief(pluginVersion);
    expect(old.markdown.split("\n")[0]).toContain(NOTICE);
    expect(old.markdown.split("\n")[0]).toBe(old.pluginNotice);
    expect(old.markdown.split("\n").slice(1, 3)).toEqual(["", "# Workspace"]);

    for (const version of [VERSION, undefined, "not-a-version"]) {
      const brief = await restBrief(version);
      expect(brief.markdown, String(version)).toMatch(/^# Workspace/);
      expect(brief.pluginNotice, String(version)).toBeUndefined();
    }
  });

  it("the path-param brief route carries the same notice", async () => {
    const created = await fetch(`${baseUrl}/v1/projects`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ key: "PLV", name: "Plugin version" })
    });
    const { id } = (await created.json()) as { id: string };
    const res = await fetch(`${baseUrl}/v1/projects/${id}/opening-brief`, {
      method: "POST",
      headers: { "content-type": "application/json", [HEADER]: pluginVersion },
      body: "{}"
    });
    expect(((await res.json()) as { markdown: string }).markdown).toMatch(
      new RegExp(`^botnote plugin ${pluginVersion.replaceAll(".", "\\.")} .*\\n\\n# Project: PLV`)
    );
  });

  it("the opening_brief tool sees the version header of the /mcp request", async () => {
    expect((await toolBrief(pluginVersion)).split("\n")[0]).toContain(NOTICE);
    expect(await toolBrief(VERSION)).toMatch(/^# Workspace/);
    expect(await toolBrief()).toMatch(/^# Workspace/);
  });

  it("the SessionStart hook sends the plugin version and prints the notice first", async () => {
    const scratch = mkdtempSync(path.join(tmpdir(), "botnote-plugin-version-"));
    const child = run("node", [path.join(ROOT, "plugins/botnote/scripts/session-hook.mjs"), "session-start"], {
      env: {
        PATH: process.env.PATH ?? "",
        HOME: scratch,
        XDG_CONFIG_HOME: scratch,
        CLAUDE_PLUGIN_DATA: scratch,
        BOTNOTE_URL: baseUrl
      }
    });
    child.child.stdin?.end(JSON.stringify({ session_id: "plugin-version" }));
    const lines = (await child).stdout.split("\n");
    expect(lines[0]).toContain(NOTICE);
    expect(lines.slice(1, 3)).toEqual(["", expect.stringMatching(/^botnote opening brief, loaded when the session started/)]);
    expect(lines.filter((l) => l.includes("is older than this server"))).toHaveLength(1);
    expect(lines).toContain("# Workspace");
  });
});

describe("APM variant of the plugin", () => {
  const variant = path.join(ROOT, "plugins/botnote-apm");

  it("is the generated copy of plugins/botnote, without userConfig or an MCP server", async () => {
    await run("node", ["scripts/sync-apm-plugin.mjs", "--check"], { cwd: ROOT });
    const manifest = JSON.parse(readFileSync(path.join(variant, ".claude-plugin/plugin.json"), "utf8"));
    expect(manifest.version).toBe(pluginVersion);
    expect(manifest.name).toBe("botnote");
    expect(manifest).not.toHaveProperty("userConfig");
    expect(manifest).not.toHaveProperty("mcpServers");
    expect(existsSync(path.join(variant, ".mcp.json"))).toBe(false);
  });

  it("its PostToolUse hook matches the server under both of its names", () => {
    const hooks = JSON.parse(readFileSync(path.join(variant, "hooks/hooks.json"), "utf8"));
    const matcher = new RegExp(`^(?:${hooks.hooks.PostToolUse[0].matcher})$`);
    expect(matcher.test("mcp__botnote__add_worklog")).toBe(true);
    expect(matcher.test("mcp__plugin_botnote_botnote__add_worklog")).toBe(true);
    expect(matcher.test("mcp__other__add_worklog")).toBe(false);
  });
});

describe("plugin version sources", () => {
  it("the MCP configs carry the manifest version, and the release check covers them", async () => {
    const claude = JSON.parse(readFileSync(path.join(ROOT, "plugins/botnote/.mcp.json"), "utf8"));
    const cursor = JSON.parse(readFileSync(path.join(ROOT, "plugins/botnote/.cursor-plugin/plugin.json"), "utf8"));
    expect(claude.mcpServers.botnote.headers[HEADER]).toBe(pluginVersion);
    expect(cursor.mcpServers.botnote.headers[HEADER]).toBe(pluginVersion);
    await run("node", ["scripts/check-plugin-versions.mjs"], { cwd: ROOT });
    const check = readFileSync(path.join(ROOT, "scripts/check-plugin-versions.mjs"), "utf8");
    const sync = readFileSync(path.join(ROOT, "scripts/sync-plugin-versions.mjs"), "utf8");
    for (const script of [check, sync]) {
      expect(script.match(new RegExp(`headers\\.${HEADER}`, "g"))).toHaveLength(2);
    }
  });
});

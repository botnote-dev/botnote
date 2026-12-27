import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { execFile } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildServer } from "../src/rest/server.js";
import { EmbeddingService } from "../src/service/embedding.js";
import { createTestDb, ensureOwner } from "./test_db.js";

const ROOT = path.resolve(import.meta.dirname, "..");

const { db, pool } = createTestDb();
const embedding = new EmbeddingService(db);

let server: FastifyInstance;
let baseUrl: string;
let mcpClient: Client;
let mcpTransport: StreamableHTTPClientTransport;

beforeAll(async () => {
  await db.execute(sql`
    TRUNCATE recurrence_exceptions, recurrence_rules, entities, edges, projects, tokens, sessions
    RESTART IDENTITY CASCADE
  `);

  await ensureOwner(db);

  server = await buildServer({ db, embedding, logLevel: "warn" });
  await server.listen({ port: 0, host: "127.0.0.1" });
  const addr = server.server.address();
  if (typeof addr === "object" && addr !== null) {
    baseUrl = `http://127.0.0.1:${addr.port}`;
  } else {
    throw new Error("could not derive REST baseUrl");
  }

  mcpTransport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`));
  mcpClient = new Client({ name: "e2e-test", version: "0.0.1" });
  await mcpClient.connect(mcpTransport);
}, 30000);

afterAll(async () => {
  await mcpClient?.close();
  await server?.close();
  await pool.end();
}, 15000);

function runSessionStartHook(env: Record<string, string>): Promise<{ status: number; stdout: string }> {
  const scratch = mkdtempSync(path.join(tmpdir(), "botnote-hook-"));
  return new Promise((resolve) => {
    const child = execFile(
      "node",
      [path.join(ROOT, "plugins/botnote/scripts/session-hook.mjs"), "session-start"],
      { env: { PATH: process.env.PATH ?? "", XDG_CONFIG_HOME: scratch, CLAUDE_PLUGIN_DATA: scratch, ...env } },
      (error, stdout) => resolve({ status: error ? 1 : 0, stdout })
    );
    child.stdin?.end(JSON.stringify({ session_id: "e2e-session", source: "startup" }));
  });
}

describe("botnote E2E cross-transport", () => {
  it("REST write -> MCP read sees the same data", async () => {
    const projectResp = await fetch(`${baseUrl}/v1/projects`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        key: "E2E",
        name: "Cross-transport",
        description: "Cross-transport smoke project"
      })
    });
    expect(projectResp.ok).toBe(true);
    const project = (await projectResp.json()) as { id: string };

    await fetch(`${baseUrl}/v1/notes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        projectId: project.id,
        title: "Use Reciprocal Rank Fusion for hybrid retrieval",
        body: "RRF with k=60 chosen to merge BM25 + cosine + time decay",
        tags: ["search", "design"],
        actorKind: "human"
      })
    });

    const briefResp = await mcpClient.callTool({
      name: "opening_brief",
      arguments: { projectId: project.id }
    });
    const briefText = (briefResp.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(briefText).toContain("Cross-transport");
    expect(briefText).toContain("Cross-transport smoke project");
    expect(briefText).toContain("Use Reciprocal Rank Fusion");

    const searchResp = await mcpClient.callTool({
      name: "search",
      arguments: { query: "rank fusion", projectId: project.id, limit: 5 }
    });
    const searchText = (searchResp.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(searchText).toContain("Reciprocal Rank Fusion");
  });

  it("MCP write -> REST read sees the same data", async () => {
    const projectResp = await fetch(`${baseUrl}/v1/projects`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ key: "MCP2", name: "MCP write side" })
    });
    const project = (await projectResp.json()) as { id: string };

    const writeResp = await mcpClient.callTool({
      name: "remember",
      arguments: {
        projectId: project.id,
        title: "MCP-side note about AGENTS.md",
        body: "AGENTS.md is the universal agent conventions standard.",
        tags: ["agents-md"],
        actorKind: "agent"
      }
    });
    const writeText = (writeResp.content as Array<{ text: string }>)[0]?.text ?? "";
    const ref = writeText.match(/^remembered ([A-Z][A-Z0-9_]*)-(\d+) ·/);
    expect(ref).toBeTruthy();
    const byRef = await fetch(`${baseUrl}/v1/projects/by-key/${ref![1]}/entities/by-seq/${ref![2]}`);
    const entityId = ((await byRef.json()) as { id: string }).id;
    expect(entityId).toBeTruthy();

    const getResp = await fetch(`${baseUrl}/v1/entities/${entityId}`);
    expect(getResp.ok).toBe(true);
    const entity = (await getResp.json()) as { kind: string; title: string; tags: string[] };
    expect(entity.kind).toBe("note");
    expect(entity.title).toBe("MCP-side note about AGENTS.md");
    expect(entity.tags).toContain("agents-md");

    const searchResp = await fetch(`${baseUrl}/v1/search`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "AGENTS.md universal", projectId: project.id, limit: 5 })
    });
    const searchData = (await searchResp.json()) as {
      hits: Array<{ entity: { title: string } }>;
    };
    expect(searchData.hits.length).toBeGreaterThan(0);
    expect(searchData.hits[0]?.entity.title).toBe("MCP-side note about AGENTS.md");
  });

  it("the project description is reachable from MCP get_project and list_projects", async () => {
    const projectResp = await fetch(`${baseUrl}/v1/projects`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        key: "DOC",
        name: "Description test",
        description: "Docs site for the bakery, repo acme/docs"
      })
    });
    const project = (await projectResp.json()) as { id: string };

    const mdResp = await mcpClient.callTool({
      name: "get_project",
      arguments: { projectId: project.id }
    });
    const mdText = (mdResp.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(mdText).toContain("Docs site for the bakery, repo acme/docs");

    const listResp = await mcpClient.callTool({ name: "list_projects", arguments: {} });
    const listText = (listResp.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(listText).toContain("Docs site for the bakery, repo acme/docs");
  });

  it("REST archives projects and lists archived projects only when requested", async () => {
    const projectResp = await fetch(`${baseUrl}/v1/projects`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ key: "ARCE", name: "Archive E2E" })
    });
    const project = (await projectResp.json()) as { id: string };

    const legacyArchiveResp = await fetch(`${baseUrl}/v1/projects/${project.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ archived: true })
    });
    expect(legacyArchiveResp.status).toBe(400);

    const archiveResp = await fetch(`${baseUrl}/v1/projects/${project.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "archived" })
    });
    expect(archiveResp.ok).toBe(true);
    const archived = (await archiveResp.json()) as { status: string; archivedAt: string | null };
    expect(archived.status).toBe("archived");
    expect(archived.archivedAt).toBeTruthy();

    const activeList = (await (await fetch(`${baseUrl}/v1/projects`)).json()) as Array<{
      key: string;
    }>;
    expect(activeList.map((p) => p.key)).not.toContain("ARCE");

    const allList = (await (
      await fetch(`${baseUrl}/v1/projects?includeArchived=true`)
    ).json()) as Array<{ key: string; status: string; archivedAt: string | null }>;
    const archivedProject = allList.find((p) => p.key === "ARCE");
    expect(archivedProject?.status).toBe("archived");
    expect(archivedProject?.archivedAt).toBeTruthy();
  });

  it("REST creates and updates project status", async () => {
    const projectResp = await fetch(`${baseUrl}/v1/projects`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ key: "W2E", name: "Watching E2E", status: "planned" })
    });
    expect(projectResp.ok).toBe(true);
    const project = (await projectResp.json()) as { id: string; status: string };
    expect(project.status).toBe("planned");

    const updateResp = await fetch(`${baseUrl}/v1/projects/${project.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "watching" })
    });
    expect(updateResp.ok).toBe(true);
    const updated = (await updateResp.json()) as { status: string };
    expect(updated.status).toBe("watching");

    const archiveResp = await fetch(`${baseUrl}/v1/projects/${project.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "archived" })
    });
    expect(archiveResp.ok).toBe(true);
    const archived = (await archiveResp.json()) as { status: string; archivedAt: string | null };
    expect(archived.status).toBe("archived");
    expect(archived.archivedAt).toBeTruthy();
  });

  it("REST replaces a task's session snapshot by KEY-SEQ", async () => {
    const projectResp = await fetch(`${baseUrl}/v1/projects`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ key: "SNPE", name: "Snapshot E2E" })
    });
    const project = (await projectResp.json()) as { id: string };
    const taskResp = await fetch(`${baseUrl}/v1/tasks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectId: project.id, title: "Hooked task", status: "in_progress" })
    });
    expect(taskResp.ok).toBe(true);

    for (const summary of ["first turn", "second turn"]) {
      const resp = await fetch(`${baseUrl}/v1/tasks/SNPE-1/session-snapshot`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId: "sess-1", client: "claude-code", summary })
      });
      expect(resp.ok).toBe(true);
    }
    const task = (await (
      await fetch(`${baseUrl}/v1/projects/by-key/SNPE/entities/by-seq/1`)
    ).json()) as { metadata: { sessionSnapshot?: { summary: string; actorKind: string } } };
    expect(task.metadata.sessionSnapshot?.summary).toBe("second turn");
    expect(task.metadata.sessionSnapshot?.actorKind).toBe("system");

    const missing = await fetch(`${baseUrl}/v1/tasks/SNPE-99/session-snapshot`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "sess-1" })
    });
    expect(missing.status).toBe(404);
  });

  it("MCP prints a task without its session snapshot, which the brief still shows", async () => {
    await fetch(`${baseUrl}/v1/tasks/SNPE-1/session-snapshot`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sessionId: "sess-2",
        client: "claude-code",
        summary: "snapshot-only reply",
        changedFiles: " src/a.ts | 2 +-\n 1 file changed, 1 insertion(+), 1 deletion(-)"
      })
    });

    for (const call of [
      { name: "get_entity", arguments: { id: "SNPE-1" } },
      { name: "get_entity_by_key", arguments: { key: "SNPE-1" } }
    ]) {
      const result = await mcpClient.callTool(call);
      const text = (result.content as Array<{ type: string; text: string }>)[0]!.text;
      expect(text).toContain("Hooked task");
      expect(text).not.toContain("sessionSnapshot");
      expect(text).not.toContain("snapshot-only reply");
      expect(text).not.toContain("src/a.ts");
    }

    const brief = await mcpClient.callTool({ name: "opening_brief", arguments: { projectId: "SNPE" } });
    const briefText = (brief.content as Array<{ type: string; text: string }>)[0]!.text;
    expect(briefText).toContain("session activity after the last log");
    expect(briefText).toContain("snapshot-only reply");
  });

  it("MCP remember files a memory under its source task's project", async () => {
    const remembered = await mcpClient.callTool({
      name: "remember",
      arguments: { body: "Snapshots are replaced, never appended.", parentId: "SNPE-1" }
    });
    const text = (remembered.content as Array<{ type: string; text: string }>)[0]!.text;
    expect(text).toMatch(/^remembered SNPE-\d+ /);

    const tools = await mcpClient.listTools();
    const description = tools.tools.find((t) => t.name === "remember")!.description!;
    expect(description).not.toContain("omit if unclear");
    expect(description).toContain("If no project fits, ask the user");
  });

  it("REST recurrence completion creates the next occurrence", async () => {
    const projectResp = await fetch(`${baseUrl}/v1/projects`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ key: "R2E", name: "Recurring E2E" })
    });
    const project = (await projectResp.json()) as { id: string };
    const dueAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
    dueAt.setUTCHours(12, 0, 0, 0);

    const taskResp = await fetch(`${baseUrl}/v1/tasks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        projectId: project.id,
        title: "Run recurring REST smoke",
        actorKind: "human",
        dueAt: dueAt.toISOString()
      })
    });
    expect(taskResp.ok).toBe(true);
    const task = (await taskResp.json()) as { id: string };

    const recurrenceResp = await fetch(`${baseUrl}/v1/tasks/${task.id}/recurrence`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        preset: "daily",
        interval: 1,
        timezone: "UTC",
        allDay: true,
        anchor: "scheduled"
      })
    });
    expect(recurrenceResp.ok).toBe(true);

    const completeResp = await fetch(`${baseUrl}/v1/entities/${task.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "done" })
    });
    expect(completeResp.ok).toBe(true);

    const detailsResp = await fetch(`${baseUrl}/v1/tasks/${task.id}/recurrence`);
    expect(detailsResp.ok).toBe(true);
    const details = (await detailsResp.json()) as {
      currentOccurrence: { id: string; dueAt: string } | null;
    };
    expect(details.currentOccurrence?.id).not.toBe(task.id);
    expect(details.currentOccurrence?.dueAt).toBe(
      new Date(dueAt.getTime() + 24 * 60 * 60 * 1000).toISOString()
    );
  });

  it("workspace_overview resource lists non-archived projects E2E", async () => {
    const result = await mcpClient.readResource({ uri: "botnote://workspace" });
    const contents = result.contents as Array<{ text: string }>;
    const text = contents[0]?.text ?? "";
    expect(text).toContain("# botnote workspace");
    expect(text).toContain("E2E");
    expect(text).toContain("MCP2");
    expect(text).toContain("DOC");
    expect(text).not.toContain("ARCE");
    expect(text).not.toContain("W2E");
  });

  it("token lifecycle creates, lists, and revokes recoverable tokens", async () => {
    const createResp = await fetch(`${baseUrl}/v1/tokens`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "e2e-client" })
    });
    expect(createResp.ok).toBe(true);
    const created = (await createResp.json()) as {
      id: string;
      name: string;
      prefix: string;
      plaintext: string;
    };
    expect(created.plaintext).toMatch(/^bn_[0-9a-f]{48}$/);
    expect(created.prefix).toBe(created.plaintext.slice(0, 11));

    const listResp = await fetch(`${baseUrl}/v1/tokens`);
    const tokens = (await listResp.json()) as Array<{ id: string; plaintext: string | null }>;
    expect(tokens.find((t) => t.id === created.id)?.plaintext).toBeNull();

    const deleteResp = await fetch(`${baseUrl}/v1/tokens/${created.id}`, { method: "DELETE" });
    expect(deleteResp.status).toBe(204);

    const afterResp = await fetch(`${baseUrl}/v1/tokens`);
    const after = (await afterResp.json()) as Array<{ id: string }>;
    expect(after.some((t) => t.id === created.id)).toBe(false);
  });

  it("CLI delete moves entities to the trash and restore brings them back", async () => {
    const scratch = mkdtempSync(path.join(tmpdir(), "botnote-cli-"));
    const cli = (...args: string[]) =>
      new Promise<{ status: number; stdout: string; stderr: string }>((resolve) => {
        execFile(
          path.join(ROOT, "node_modules/.bin/tsx"),
          [path.join(ROOT, "packages/cli/src/bin.ts"), ...args],
          { env: { PATH: process.env.PATH ?? "", XDG_CONFIG_HOME: scratch, BOTNOTE_URL: baseUrl } },
          (error, stdout, stderr) => resolve({ status: error ? 1 : 0, stdout, stderr })
        );
      });
    const project = (await (
      await fetch(`${baseUrl}/v1/projects`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key: "CLID", name: "CLI delete" })
      })
    ).json()) as { id: string };
    for (const title of ["First", "Second"]) {
      await fetch(`${baseUrl}/v1/tasks`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ projectId: project.id, title })
      });
    }
    const visible = async () =>
      ((await (await fetch(`${baseUrl}/v1/projects/${project.id}/tasks`)).json()) as Array<{ title: string }>)
        .map((t) => t.title)
        .sort();

    const deleted = await cli("delete", "CLID-1", "CLID-2", "CLID-9");
    expect(deleted.status).toBe(1);
    expect(deleted.stdout).toContain("✓ trashed CLID-1 [open] First (undo: botnote restore CLID-1)");
    expect(deleted.stdout).toContain("✓ trashed CLID-2");
    expect(deleted.stderr).toContain("✗ CLID-9");
    expect(await visible()).toEqual([]);

    const restored = await cli("restore", "CLID-1");
    expect(restored.status).toBe(0);
    expect(restored.stdout).toContain("✓ restored CLID-1 [open] First");
    expect(await visible()).toEqual(["First"]);

    expect((await cli("delete")).status).toBe(1);
  }, 30000);

  it("SessionStart hook prints the opening brief", async () => {
    await fetch(`${baseUrl}/v1/projects`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ key: "HOOK", name: "Hook brief", description: "Hook brief fixture, repo acme/hook" })
    });

    const workspace = await runSessionStartHook({ BOTNOTE_URL: baseUrl });
    expect(workspace.status).toBe(0);
    expect(workspace.stdout).toContain("botnote opening brief");
    expect(workspace.stdout).toContain("HOOK — Hook brief: Hook brief fixture, repo acme/hook");

    const project = await runSessionStartHook({ BOTNOTE_URL: baseUrl, BOTNOTE_PROJECT: "HOOK" });
    expect(project.status).toBe(0);
    expect(project.stdout).toContain("Hook brief fixture, repo acme/hook");
  });

  it("SessionStart hook stays silent when switched off or the daemon is unreachable", async () => {
    const off = await runSessionStartHook({ BOTNOTE_URL: baseUrl, BOTNOTE_SESSION_BRIEF: "0" });
    expect(off.status).toBe(0);
    expect(off.stdout).toBe("");

    const down = await runSessionStartHook({ BOTNOTE_URL: "http://127.0.0.1:1" });
    expect(down.status).toBe(0);
    expect(down.stdout).toBe("");
  });
});

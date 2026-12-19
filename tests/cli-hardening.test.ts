import { execFile, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sameBaseUrl } from "../packages/cli/src/config.js";
import { handleMcpHttpRequest } from "../packages/cli/src/mcp/http.js";
import { BotnoteHttpClient, pathSegment } from "../packages/cli/src/mcp/http-client.js";
import { runSetup, type SetupDeps } from "../packages/cli/src/setup/index.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const HOOK = path.join(ROOT, "plugins/botnote/scripts/session-hook.mjs");
const REMOTE = "https://botnote.example.test";
const OTHER = "https://other.example.test";
const TOKEN = `bn_${"a1".repeat(24)}`;
const SAVED_TOKEN = `bn_${"b2".repeat(24)}`;
const posix = process.platform !== "win32";

let home: string;

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "botnote-hardening-"));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function mode(file: string): number {
  return statSync(file).mode & 0o777;
}

function saveLogin(baseUrl: string, token: string, fileMode = 0o600): string {
  const dir = path.join(home, ".config", "botnote");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "config.json");
  writeFileSync(file, JSON.stringify({ baseUrl, token }), { mode: fileMode });
  chmodSync(file, fileMode);
  return file;
}

describe("L-7: botnote setup sends a token only to the instance it belongs to", () => {
  interface Seen {
    url: string;
    authorization: string | undefined;
  }

  /** Every instance wants TOKEN, and every request is recorded with the
   *  credential it carried. */
  function recordingDaemon(seen: Seen[]): typeof fetch {
    return (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const authorization = (init?.headers as Record<string, string> | undefined)?.authorization;
      seen.push({ url, authorization });
      if (url.endsWith("/health")) return Response.json({ ok: true });
      if (url.endsWith("/v1/auth/whoami")) {
        if (authorization !== `Bearer ${TOKEN}`) return Response.json({ error: "unauthenticated" }, { status: 401 });
        return Response.json({ via: "token", identity: { user: null, token: { name: "t", prefix: "bn_a1a1a1a1" } } });
      }
      return Response.json({ error: "not_found" }, { status: 404 });
    }) as typeof fetch;
  }

  async function setup(argv: string[], env: Record<string, string>) {
    const seen: Seen[] = [];
    const lines: string[] = [];
    mkdirSync(path.join(home, ".cursor"), { recursive: true });
    const deps: SetupDeps = {
      env: { HOME: home, PATH: path.join(home, "no-bin"), ...env },
      fetch: recordingDaemon(seen),
      out: (line) => lines.push(line),
      interactive: false,
      ask: async () => {
        throw new Error("setup asked a question in a non-interactive test");
      },
      version: "0.5.16",
      hostname: "test-host",
      sleep: async () => {},
      readStdin: () => {
        throw new Error("setup read stdin without --token-stdin");
      },
      exec: () => ({ status: 1, stdout: "", stderr: "no client is installed in this test" })
    };
    const code = await runSetup(["--yes", "--agent", "cursor", ...argv], deps);
    const sentTo = (origin: string) => seen.filter((s) => s.url.startsWith(origin) && s.authorization !== undefined);
    return { code, text: lines.join("\n"), seen, sentTo };
  }

  it("does not send BOTNOTE_TOKEN to a --url other than the one BOTNOTE_URL names", async () => {
    const run = await setup(["--url", OTHER], { BOTNOTE_TOKEN: TOKEN, BOTNOTE_URL: REMOTE });
    expect(run.seen.some((s) => s.url.startsWith(OTHER))).toBe(true);
    expect(run.sentTo(OTHER)).toEqual([]);
    expect(run.code).toBe(1);
    expect(run.text).toContain(`BOTNOTE_TOKEN was not sent to ${OTHER}`);
    expect(run.text).toContain(`${OTHER} needs an API token and none is saved for it.`);
    expect(run.text).not.toContain(TOKEN);
    expect(existsSync(path.join(home, ".cursor", "mcp.json"))).toBe(false);
  });

  it("does not send it to a --url when the environment names no instance at all", async () => {
    const run = await setup(["--url", OTHER], { BOTNOTE_TOKEN: TOKEN });
    expect(run.sentTo(OTHER)).toEqual([]);
    expect(run.code).toBe(1);
  });

  it("offers neither the exported nor the saved token to a third instance", async () => {
    saveLogin(REMOTE, SAVED_TOKEN);
    const run = await setup(["--url", OTHER], { BOTNOTE_TOKEN: TOKEN });
    expect(run.sentTo(OTHER)).toEqual([]);
    expect(JSON.stringify(run.seen)).not.toContain(SAVED_TOKEN);
    expect(run.code).toBe(1);
  });

  it("does not leak it through --check either", async () => {
    const run = await setup(["--check", "--url", OTHER], { BOTNOTE_TOKEN: TOKEN, BOTNOTE_URL: REMOTE });
    expect(run.sentTo(OTHER)).toEqual([]);
  });

  it("sends it when --url is the instance BOTNOTE_URL names, however the URL is written", async () => {
    for (const url of [REMOTE, `${REMOTE}/`, "HTTPS://BOTNOTE.EXAMPLE.TEST"]) {
      const run = await setup(["--url", url], { BOTNOTE_TOKEN: TOKEN, BOTNOTE_URL: `${REMOTE}/` });
      expect(run.code, run.text).toBe(0);
      expect(run.text).toContain(`Daemon ${REMOTE}: reachable, token from BOTNOTE_TOKEN`);
      expect(run.text).not.toContain("was not sent");
      expect(run.sentTo(REMOTE).length).toBeGreaterThan(0);
      rmSync(path.join(home, ".cursor"), { recursive: true, force: true });
    }
  });

  it("sends it to the saved instance and to the one BOTNOTE_URL names when no --url is given", async () => {
    saveLogin(REMOTE, SAVED_TOKEN);
    const saved = await setup(["--url", REMOTE], { BOTNOTE_TOKEN: TOKEN });
    expect(saved.code, saved.text).toBe(0);
    expect(saved.text).toContain("token from BOTNOTE_TOKEN");

    rmSync(path.join(home, ".config"), { recursive: true, force: true });
    rmSync(path.join(home, ".cursor"), { recursive: true, force: true });
    const implicit = await setup([], { BOTNOTE_TOKEN: TOKEN, BOTNOTE_URL: REMOTE });
    expect(implicit.code, implicit.text).toBe(0);
    expect(implicit.sentTo(REMOTE).length).toBeGreaterThan(0);
  });

  it.runIf(posix)("tightens a config file that already existed with loose permissions", async () => {
    const file = saveLogin(REMOTE, SAVED_TOKEN, 0o644);
    expect(mode(file)).toBe(0o644);
    const seen: Seen[] = [];
    mkdirSync(path.join(home, ".cursor"), { recursive: true });
    const code = await runSetup(["--yes", "--agent", "cursor", "--url", REMOTE, "--token-stdin"], {
      env: { HOME: home, PATH: path.join(home, "no-bin") },
      fetch: recordingDaemon(seen),
      out: () => {},
      interactive: false,
      ask: async () => "",
      version: "0.5.16",
      hostname: "test-host",
      sleep: async () => {},
      readStdin: () => `${TOKEN}\n`,
      exec: () => ({ status: 1, stdout: "", stderr: "" })
    });
    expect(code).toBe(0);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ baseUrl: REMOTE, token: TOKEN });
    expect(mode(file)).toBe(0o600);
  });

  it("compares instances by origin and path, not by spelling", () => {
    expect(sameBaseUrl("https://a.example", "https://a.example/")).toBe(true);
    expect(sameBaseUrl("https://A.example:443", "https://a.example")).toBe(true);
    expect(sameBaseUrl("http://127.0.0.1:4280", "http://127.0.0.1:4280//")).toBe(true);
    expect(sameBaseUrl("https://a.example", "http://a.example")).toBe(false);
    expect(sameBaseUrl("https://a.example", "https://a.example:8443")).toBe(false);
    expect(sameBaseUrl("https://a.example", "https://a.example.evil.test")).toBe(false);
    expect(sameBaseUrl("https://a.example", "https://a.example@evil.test")).toBe(false);
    expect(sameBaseUrl("https://a.example/one", "https://a.example/two")).toBe(false);
    expect(sameBaseUrl("not a url", "not a url")).toBe(false);
  });
});

describe("L-7: the botnote CLI keeps its saved token for the instance that issued it", () => {
  let daemon: Server;
  let daemonUrl: string;
  let authorizations: Array<string | undefined> = [];

  beforeAll(async () => {
    daemon = createServer((req, res) => {
      authorizations.push(req.headers.authorization);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ via: "bearer", identity: { user: null, token: null } }));
    });
    await new Promise<void>((resolve) => daemon.listen(0, "127.0.0.1", resolve));
    daemonUrl = `http://127.0.0.1:${(daemon.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise((resolve) => daemon.close(resolve));
  });

  beforeEach(() => {
    authorizations = [];
  });

  const TSX = path.join(ROOT, "node_modules/.bin/tsx");
  const BIN = path.join(ROOT, "packages/cli/src/bin.ts");

  function cli(env: Record<string, string>, ...args: string[]): Promise<{ status: number; stdout: string; stderr: string }> {
    return new Promise((resolve) => {
      execFile(
        TSX,
        [BIN, ...args],
        { env: { PATH: process.env.PATH ?? "", HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"), ...env } },
        (error, stdout, stderr) =>
          resolve({ status: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout, stderr })
      );
    });
  }

  it("does not send a token saved for one instance to the one BOTNOTE_URL points at", async () => {
    saveLogin(REMOTE, SAVED_TOKEN);
    const run = await cli({ BOTNOTE_URL: daemonUrl }, "whoami");
    expect(run.stdout).toContain(`baseUrl: ${daemonUrl}`);
    expect(run.stdout).toContain("token:   (none)");
    expect(authorizations).toEqual([undefined]);
    expect(run.stdout + run.stderr).not.toContain(SAVED_TOKEN.slice(0, 11));
  }, 30_000);

  it("sends the saved token to its own instance, also when BOTNOTE_URL repeats it", async () => {
    saveLogin(daemonUrl, SAVED_TOKEN);
    await cli({}, "whoami");
    await cli({ BOTNOTE_URL: `${daemonUrl}/` }, "whoami");
    expect(authorizations).toEqual([`Bearer ${SAVED_TOKEN}`, `Bearer ${SAVED_TOKEN}`]);
  }, 30_000);

  it("sends BOTNOTE_TOKEN wherever the same environment points", async () => {
    saveLogin(REMOTE, SAVED_TOKEN);
    await cli({ BOTNOTE_URL: daemonUrl, BOTNOTE_TOKEN: TOKEN }, "whoami");
    expect(authorizations).toEqual([`Bearer ${TOKEN}`]);
  }, 30_000);

  it.runIf(posix)("botnote login tightens a config file that already existed with loose permissions", async () => {
    const file = saveLogin(REMOTE, SAVED_TOKEN, 0o644);
    const answers = [daemonUrl, TOKEN];
    const status = await new Promise<number>((resolve) => {
      const child = spawn(TSX, [BIN, "login"], {
        env: { PATH: process.env.PATH ?? "", HOME: home, XDG_CONFIG_HOME: path.join(home, ".config") },
        stdio: ["pipe", "pipe", "ignore"]
      });
      // Answer each prompt only once it is on screen: readline drops lines
      // that arrive before the question they answer.
      let shown = "";
      child.stdout.on("data", (chunk: Buffer) => {
        shown += chunk.toString();
        const asked = (shown.match(/Base URL \[|Token \(bn_/g) ?? []).length;
        while (answers.length > 2 - asked) child.stdin.write(`${answers.shift()}\n`);
      });
      child.on("close", (code) => resolve(code ?? 1));
    });
    expect(status).toBe(0);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ baseUrl: daemonUrl, token: TOKEN });
    expect(mode(file)).toBe(0o600);
  }, 30_000);
});

describe("I-1: MCP tools cannot steer a REST path with the id they are given", () => {
  function recordingClient(): { client: BotnoteHttpClient; paths: string[] } {
    const paths: string[] = [];
    const client = new BotnoteHttpClient({
      baseUrl: "http://botnote.internal",
      fetch: (async (input: string | URL | Request) => {
        const url = new URL(String(input));
        paths.push(url.pathname + url.search);
        return Response.json({ id: "x" });
      }) as typeof fetch
    });
    return { client, paths };
  }

  it("encodes every path segment", async () => {
    const { client, paths } = recordingClient();
    await client.getEntity("../projects");
    await client.getEntity("abc/../../v1/export");
    await client.getEntity("abc?vectors=1#x");
    await client.getProjectByKey("BOT/../../export");
    await client.getEntityByKey("BOT/..", 7);
    await client.updateEntity("id/links", {});
    await client.deleteEntity("a/b");
    await client.listWorklog("id%2F..");
    await client.stopRecurrence("r/../x");
    await client.getLinks("id?kind=x", { kind: "blocks" });
    expect(paths).toEqual([
      "/v1/entities/..%2Fprojects",
      "/v1/entities/abc%2F..%2F..%2Fv1%2Fexport",
      "/v1/entities/abc%3Fvectors%3D1%23x",
      "/v1/projects/by-key/BOT%2F..%2F..%2Fexport",
      "/v1/projects/by-key/BOT%2F../entities/by-seq/7",
      "/v1/entities/id%2Flinks",
      "/v1/entities/a%2Fb",
      "/v1/entities/id%252F../worklog",
      "/v1/recurrences/r%2F..%2Fx/stop",
      "/v1/entities/id%3Fkind%3Dx/links?kind=blocks"
    ]);
    for (const p of paths) expect(p.startsWith("/v1/entities/") || p.startsWith("/v1/projects/by-key/") || p.startsWith("/v1/recurrences/")).toBe(true);
  });

  it("refuses the two segments that encoding cannot protect", async () => {
    const { client, paths } = recordingClient();
    for (const bad of ["..", ".", ""]) {
      expect(() => pathSegment(bad), JSON.stringify(bad)).toThrow(/not a valid id or key/);
      expect(() => client.getEntity(bad)).toThrow();
      expect(() => client.getProject(bad)).toThrow();
      expect(() => client.deleteEntity(bad)).toThrow();
    }
    expect(paths).toEqual([]);
    expect(pathSegment("0f8fad5b-d9cb-469f-a165-70867728950e")).toBe("0f8fad5b-d9cb-469f-a165-70867728950e");
    expect(pathSegment(42)).toBe("42");
  });

  async function callTool(name: string, args: Record<string, unknown>) {
    const paths: string[] = [];
    const body = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } };
    const request = new Request("http://botnote.internal/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify(body)
    });
    const { response, close } = await handleMcpHttpRequest(request, body, {
      baseUrl: "http://botnote.internal",
      fetch: (async (input: string | URL | Request) => {
        const url = new URL(String(input));
        paths.push(url.pathname + url.search);
        return Response.json({ error: "not_found" }, { status: 404 });
      }) as typeof fetch
    });
    const reply = (await response.json()) as {
      result?: { isError?: boolean; content: Array<{ text: string }> };
      error?: { message: string };
    };
    await close();
    return { paths, reply, text: reply.result?.content.map((c) => c.text).join("\n") ?? reply.error?.message ?? "" };
  }

  const BAD_ENTITY_REFS = ["../projects", "..", "abc/../../export", "12345678?x=1", "12345678#x", "task/../../x", "not-hex-at-all", "1234567"];

  it("rejects an entity ref that is not KEY-SEQ, a UUID or a UUID prefix before any request is made", async () => {
    for (const ref of BAD_ENTITY_REFS) {
      for (const [tool, args] of [
        ["get_entity", { id: ref }],
        ["list_worklog", { id: ref }],
        ["related", { id: ref }],
        ["get_links", { id: ref }],
        ["update_entity", { id: ref, title: "x" }],
        ["add_worklog", { id: ref, body: "x" }]
      ] as const) {
        const { paths, reply } = await callTool(tool, args);
        expect(paths, `${tool} ${ref}`).toEqual([]);
        expect(reply.result?.isError ?? Boolean(reply.error), `${tool} ${ref}`).toBe(true);
      }
    }
    const explained = await callTool("list_worklog", { id: "../projects" });
    expect(explained.text).toContain("is not an entity reference");
  });

  it("rejects a project ref that is neither a key nor a UUID before any request is made", async () => {
    for (const ref of ["../export", "BOT/../x", "BOT?x=1", "..", "1BOT", "bot key"]) {
      for (const [tool, args] of [
        ["get_project", { projectId: ref }],
        ["update_project", { projectId: ref, name: "x" }],
        ["list_tasks", { projectId: ref }]
      ] as const) {
        const { paths, reply } = await callTool(tool, args);
        expect(paths, `${tool} ${ref}`).toEqual([]);
        expect(reply.result?.isError ?? Boolean(reply.error), `${tool} ${ref}`).toBe(true);
      }
    }
  });

  it("still resolves the forms tool output prints", async () => {
    const uuid = "0f8fad5b-d9cb-469f-a165-70867728950e";
    expect((await callTool("get_entity", { id: uuid })).paths).toEqual([`/v1/entities/${uuid}`]);
    expect((await callTool("get_entity", { id: "task/0f8fad5b" })).paths).toEqual(["/v1/entities/0f8fad5b"]);
    expect((await callTool("get_entity", { id: " 0F8FAD5B " })).paths).toEqual(["/v1/entities/0F8FAD5B"]);
    expect((await callTool("get_entity", { id: "bot-55" })).paths).toEqual(["/v1/projects/by-key/BOT/entities/by-seq/55"]);
    expect((await callTool("get_project", { projectId: "bot" })).paths).toEqual(["/v1/projects/by-key/BOT"]);
    expect((await callTool("get_project", { projectId: uuid })).paths).toEqual([`/v1/projects/${uuid}`]);
  });
});

describe.runIf(posix)("I-9: the session hook keeps its state to the user", () => {
  function hook(args: string[], event: Record<string, unknown> | null, data: string): Promise<void> {
    return new Promise((resolve) => {
      const child = execFile(
        "node",
        [HOOK, ...args],
        // BOTNOTE_URL points nowhere: these tests are about files, not the daemon.
        { env: { PATH: process.env.PATH ?? "", HOME: home, CLAUDE_PLUGIN_DATA: data, BOTNOTE_URL: "http://127.0.0.1:1" } },
        () => resolve()
      );
      child.stdin?.end(event ? JSON.stringify(event) : "");
    });
  }

  const TOOL = "mcp__plugin_botnote_botnote__";
  const inProgress = { tool_name: `${TOOL}update_entity`, tool_input: { id: "BOT-7", status: "in_progress" } };

  it("creates the session directory 0700 and the state file 0600", async () => {
    const data = path.join(home, "data");
    await hook(["post-tool-use"], { session_id: "s1", ...inProgress }, data);
    const dir = path.join(data, "sessions");
    expect(mode(dir)).toBe(0o700);
    expect(mode(path.join(dir, "s1.json"))).toBe(0o600);
    expect(JSON.parse(readFileSync(path.join(dir, "s1.json"), "utf8")).taskRef).toBe("BOT-7");
  });

  it("tightens a directory and a state file an older version left readable by others", async () => {
    const data = path.join(home, "data");
    const dir = path.join(data, "sessions");
    mkdirSync(dir, { recursive: true, mode: 0o755 });
    chmodSync(dir, 0o755);
    const state = path.join(dir, "s2.json");
    writeFileSync(state, JSON.stringify({ taskRef: null, since: 1, prompts: 0, lastWorklogAt: null, lastNudgeAt: null }));
    chmodSync(state, 0o644);

    await hook(["post-tool-use"], { session_id: "s2", ...inProgress }, data);
    expect(mode(dir)).toBe(0o700);
    expect(mode(state)).toBe(0o600);

    chmodSync(state, 0o644);
    await hook(["user-prompt-submit"], { session_id: "s2" }, data);
    expect(mode(state)).toBe(0o600);
  });

  it("uses the same modes under the default ~/.cache location", async () => {
    await new Promise<void>((resolve) => {
      const child = execFile(
        "node",
        [HOOK, "post-tool-use"],
        { env: { PATH: process.env.PATH ?? "", HOME: home, BOTNOTE_URL: "http://127.0.0.1:1" } },
        () => resolve()
      );
      child.stdin?.end(JSON.stringify({ session_id: "s3", ...inProgress }));
    });
    const dir = path.join(home, ".cache", "botnote", "sessions");
    expect(mode(dir)).toBe(0o700);
    expect(mode(path.join(dir, "s3.json"))).toBe(0o600);
  });

  it("writes the stop hand-off file 0600", async () => {
    const data = path.join(home, "data");
    const dir = path.join(data, "sessions");
    mkdirSync(dir, { recursive: true });
    // An unspawnable worker leaves the hand-off file in place to look at.
    const stub = path.join(home, "hook-copy.mjs");
    const source = readFileSync(HOOK, "utf8");
    expect(source).toContain("spawn(process.execPath, [process.argv[1], \"stop-worker\", file]");
    writeFileSync(stub, source.replace('spawn(process.execPath, [process.argv[1], "stop-worker", file]', 'spawn("/nonexistent/node", ["stop-worker", file]'));
    await new Promise<void>((resolve) => {
      const child = execFile(
        "node",
        [stub, "stop"],
        { env: { PATH: process.env.PATH ?? "", HOME: home, CLAUDE_PLUGIN_DATA: data, BOTNOTE_URL: "http://127.0.0.1:1" } },
        () => resolve()
      );
      child.stdin?.end(JSON.stringify({ session_id: "s4", last_assistant_message: "secret summary" }));
    });
    const { readdirSync } = await import("node:fs");
    const handoffs = readdirSync(dir).filter((name) => name.startsWith("stop-"));
    expect(handoffs).toHaveLength(1);
    expect(mode(path.join(dir, handoffs[0]!))).toBe(0o600);
  });
});

import { execFile, execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const SCRIPT = path.resolve(import.meta.dirname, "../plugins/botnote/scripts/session-hook.mjs");
const TOOL = "mcp__botnote__";
const MINUTE = 60_000;

interface Received {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: Record<string, unknown>;
}

interface State {
  taskRef: string | null;
  since: number;
  prompts: number;
  lastWorklogAt: number | null;
  lastNudgeAt: number | null;
}

let daemon: Server;
let daemonUrl: string;
let received: Received[] = [];
let onRequest: (() => void) | null = null;
let scratch: string;
let session = 0;

beforeAll(async () => {
  daemon = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      received.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body: JSON.parse(raw || "{}") });
      const reply = req.url === "/v1/opening-brief" ? { markdown: "# Workspace\n\nTwo projects." } : {};
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(reply));
      onRequest?.();
    });
  });
  await new Promise<void>((resolve) => daemon.listen(0, "127.0.0.1", resolve));
  const addr = daemon.address();
  if (typeof addr !== "object" || addr === null) throw new Error("could not derive fake daemon url");
  daemonUrl = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await new Promise((resolve) => daemon.close(resolve));
});

beforeEach(() => {
  received = [];
  onRequest = null;
  scratch = mkdtempSync(path.join(tmpdir(), "botnote-hook-"));
  session += 1;
});

function sessionId() {
  return `hook-test-${session}`;
}

function statePath() {
  return path.join(scratch, "sessions", `${sessionId()}.json`);
}

function readState(): State {
  return JSON.parse(readFileSync(statePath(), "utf8"));
}

function writeState(state: Partial<State>) {
  mkdirSync(path.dirname(statePath()), { recursive: true });
  writeFileSync(
    statePath(),
    JSON.stringify({ taskRef: null, since: Date.now(), prompts: 0, lastWorklogAt: null, lastNudgeAt: null, ...state })
  );
}

/** Runs the hook on exactly this event; `run` adds the session id Claude Code and Codex send. */
function runRaw(
  args: string[],
  event: Record<string, unknown> | null,
  env: Record<string, string> = {},
  script = SCRIPT
): Promise<{ status: number; stdout: string }> {
  return new Promise((resolve) => {
    const child = execFile(
      "node",
      [script, ...args],
      { env: { PATH: process.env.PATH ?? "", XDG_CONFIG_HOME: scratch, CLAUDE_PLUGIN_DATA: scratch, ...env } },
      (error, stdout) => resolve({ status: error ? 1 : 0, stdout })
    );
    child.stdin?.end(event ? JSON.stringify(event) : "");
  });
}

function run(args: string[], event: Record<string, unknown> | null, env: Record<string, string> = {}) {
  return runRaw(args, event ? { session_id: sessionId(), ...event } : null, env);
}

/** An event as Antigravity sends it: camelCase, and no `session_id`. */
function antigravity(args: string[], event: Record<string, unknown> = {}, env: Record<string, string> = {}) {
  return runRaw(args, { conversationId: sessionId(), hookEventName: "X", cwd: scratch, ...event }, env);
}

function mcpCall(server: string, tool: string, input: Record<string, unknown>) {
  return { toolCall: { id: "call_1", name: "call_mcp_tool", args: { ServerName: server, ToolName: tool, Arguments: input } } };
}

function toolUse(name: string, input: Record<string, unknown>, response?: unknown) {
  return run(["post-tool-use"], { tool_name: `${TOOL}${name}`, tool_input: input, tool_response: response });
}

function stopWorker(event: Record<string, unknown>, env: Record<string, string>) {
  mkdirSync(path.join(scratch, "sessions"), { recursive: true });
  const file = path.join(scratch, "sessions", "stop-test.json");
  writeFileSync(file, JSON.stringify({ session_id: sessionId(), ...event }));
  return run(["stop-worker", file], null, env).then((result) => ({ ...result, fileLeft: existsSync(file) }));
}

function nextRequest(): Promise<Received> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("the hook sent no request within 10s")), 10_000);
    onRequest = () => {
      clearTimeout(timer);
      resolve(received[received.length - 1]!);
    };
  });
}

describe("PostToolUse hook: which task the session works on", () => {
  it("remembers a task set to in_progress and restarts the quiet clock", async () => {
    writeState({ prompts: 5, since: 1 });
    const before = Date.now();
    await toolUse("update_entity", { id: "BOT-7", status: "in_progress" });
    const state = readState();
    expect(state.taskRef).toBe("BOT-7");
    expect(state.prompts).toBe(0);
    expect(state.since).toBeGreaterThanOrEqual(before);
  });

  it("remembers the task a worklog entry is written on and records the time", async () => {
    writeState({ prompts: 5 });
    const before = Date.now();
    await toolUse("add_worklog", { id: "BOT-8", body: "progress" });
    const state = readState();
    expect(state.taskRef).toBe("BOT-8");
    expect(state.prompts).toBe(0);
    expect(state.lastWorklogAt).toBeGreaterThanOrEqual(before);
  });

  it("remembers a task created as in_progress from the tool response", async () => {
    await toolUse("create_task", { title: "Fix it", status: "in_progress" }, "created task BOT-9 · Fix it (in_progress)");
    expect(readState().taskRef).toBe("BOT-9");
  });

  it("does not remember a task created as open", async () => {
    await toolUse("create_task", { title: "Later" }, "created task BOT-10 · Later (open)");
    expect(existsSync(statePath())).toBe(false);
  });

  it("takes the task from list_worklog only when none is remembered yet", async () => {
    await toolUse("list_worklog", { id: "BOT-11" });
    expect(readState().taskRef).toBe("BOT-11");
    await toolUse("list_worklog", { id: "BOT-12" });
    expect(readState().taskRef).toBe("BOT-11");
  });

  it("forgets the task when it is closed or cancelled, and only that task", async () => {
    await toolUse("update_entity", { id: "BOT-13", status: "in_progress" });
    await toolUse("update_entity", { id: "BOT-99", status: "done" });
    expect(readState().taskRef).toBe("BOT-13");
    await toolUse("update_entity", { id: "BOT-13", status: "done" });
    expect(readState().taskRef).toBeNull();

    await toolUse("update_entity", { id: "BOT-14", status: "in_progress" });
    await toolUse("update_entity", { id: "BOT-14", status: "rejected" });
    expect(readState().taskRef).toBeNull();
  });

  it("ignores read-only botnote tools, field edits and tools of other servers", async () => {
    await toolUse("get_entity", { id: "BOT-15" });
    await toolUse("search", { query: "BOT-15" });
    await toolUse("update_entity", { id: "BOT-15", title: "Renamed" });
    await run(["post-tool-use"], {
      tool_name: "mcp__other__update_entity",
      tool_input: { id: "BOT-15", status: "in_progress" }
    });
    expect(existsSync(statePath()) ? readState().taskRef : null).toBeNull();
  });

  // Claude Code names the tool after how the server was added.
  it.each([
    ["the plugin's own server", "mcp__plugin_botnote_botnote__"],
    ["a claude.ai connector called botnote", "mcp__claude_ai_botnote__"],
    ["a connector whose name contains it", "mcp__claude_ai_My_Botnote_notes__"]
  ])("follows a task through %s", async (_how, prefix) => {
    await run(["post-tool-use"], { tool_name: `${prefix}update_entity`, tool_input: { id: "BOT-16", status: "in_progress" } });
    expect(readState().taskRef).toBe("BOT-16");
  });

  it.each([
    ["a connector of another name", "mcp__claude_ai_Linear__update_entity"],
    ["another plugin's server called botnote", "mcp__plugin_other_botnote__update_entity"],
    ["a name that only ends like one", "xmcp__botnote__update_entity"],
    ["a tool whose own name mentions botnote", "mcp__other__botnote__update_entity"]
  ])("ignores %s", async (_what, tool) => {
    await run(["post-tool-use"], { tool_name: tool, tool_input: { id: "BOT-17", status: "in_progress" } });
    expect(existsSync(statePath())).toBe(false);
  });
});

describe("UserPromptSubmit hook: worklog reminder", () => {
  it("counts prompts and stays silent without a task", async () => {
    writeState({ prompts: 20, since: Date.now() - 90 * MINUTE });
    const result = await run(["user-prompt-submit"], {});
    expect(result.stdout).toBe("");
    expect(readState().prompts).toBe(21);
  });

  it("reminds once the task is both 8 prompts and 30 minutes without a worklog", async () => {
    writeState({ taskRef: "BOT-20", prompts: 6, since: Date.now() - 45 * MINUTE });
    const seventh = await run(["user-prompt-submit"], {});
    expect(seventh.stdout).toBe("");

    const eighth = await run(["user-prompt-submit"], {});
    expect(eighth.status).toBe(0);
    expect(eighth.stdout).toContain("BOT-20 has had no worklog entry for 45 min (8 prompts)");
    expect(eighth.stdout).toContain("add_worklog");

    const ninth = await run(["user-prompt-submit"], {});
    expect(ninth.stdout).toBe("");
  });

  it("stays silent when enough prompts came within the 30 minutes", async () => {
    writeState({ taskRef: "BOT-21", prompts: 30, since: Date.now() - 10 * MINUTE });
    expect((await run(["user-prompt-submit"], {})).stdout).toBe("");
  });

  it("measures the quiet time from the last worklog entry", async () => {
    writeState({
      taskRef: "BOT-22",
      prompts: 30,
      since: Date.now() - 120 * MINUTE,
      lastWorklogAt: Date.now() - 5 * MINUTE
    });
    expect((await run(["user-prompt-submit"], {})).stdout).toBe("");
  });

  it("honours the BOTNOTE_NUDGE_* thresholds", async () => {
    writeState({ taskRef: "BOT-23", prompts: 1, since: Date.now() - 3 * MINUTE });
    const result = await run(["user-prompt-submit"], {}, { BOTNOTE_NUDGE_PROMPTS: "2", BOTNOTE_NUDGE_MINUTES: "2" });
    expect(result.stdout).toContain("BOT-23 has had no worklog entry for 3 min (2 prompts)");
  });
});

describe("Stop hook: session snapshot", () => {
  it("hands the snapshot to a detached worker that writes it to the task", async () => {
    writeState({ taskRef: "BOT-30" });
    const request = nextRequest();
    const result = await run(
      ["stop"],
      { last_assistant_message: `  ${"x".repeat(2500)}`, cwd: scratch },
      { BOTNOTE_URL: `${daemonUrl}/`, BOTNOTE_TOKEN: "bn_env" }
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");

    const got = await request;
    expect(got.method).toBe("PUT");
    expect(got.url).toBe("/v1/tasks/BOT-30/session-snapshot");
    expect(got.headers.authorization).toBe("Bearer bn_env");
    expect(got.body).toMatchObject({
      sessionId: sessionId(),
      client: "claude-code",
      cwd: scratch,
      actorKind: "system",
      changedFiles: ""
    });
    expect(got.body.summary).toBe("x".repeat(2000));
    expect(readdirSync(path.join(scratch, "sessions")).filter((name) => name.startsWith("stop-"))).toEqual([]);
  });

  it("sends nothing when the session has no task", async () => {
    const result = await stopWorker({ last_assistant_message: "done" }, { BOTNOTE_URL: daemonUrl });
    expect(result.status).toBe(0);
    expect(result.fileLeft).toBe(false);
    expect(received).toEqual([]);
  });

  it("reports changed and untracked files of the session's git checkout", async () => {
    const repo = mkdtempSync(path.join(tmpdir(), "botnote-hook-repo-"));
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=hook", "-c", "user.email=hook@example.com", ...args], { cwd: repo });
    git("init", "-q");
    writeFileSync(path.join(repo, "tracked.txt"), "one\n");
    git("add", ".");
    git("commit", "-q", "-m", "init");
    writeFileSync(path.join(repo, "tracked.txt"), "one\ntwo\n");
    writeFileSync(path.join(repo, "new.txt"), "new\n");

    writeState({ taskRef: "BOT-31" });
    const result = await stopWorker({ last_assistant_message: "edited", cwd: repo }, { BOTNOTE_URL: daemonUrl });
    expect(result.status).toBe(0);
    expect(received).toHaveLength(1);
    const changed = String(received[0]!.body.changedFiles);
    expect(changed).toContain("tracked.txt");
    expect(changed).toContain("1 file changed");
    expect(changed).toContain("1 untracked file");
    expect(received[0]!.headers.authorization).toBeUndefined();
  });

  it("exits quietly when the daemon is unreachable", async () => {
    writeState({ taskRef: "BOT-32" });
    const result = await stopWorker({ last_assistant_message: "done" }, { BOTNOTE_URL: "http://127.0.0.1:1" });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.fileLeft).toBe(false);
  });
});

describe("Antigravity events", () => {
  it("puts the opening brief into the session as an injected step", async () => {
    const result = await antigravity(["session-start"], {}, { BOTNOTE_URL: daemonUrl });
    expect(result.status).toBe(0);
    const out = JSON.parse(result.stdout) as { injectSteps: { userMessage: string }[] };
    expect(out.injectSteps).toHaveLength(1);
    expect(out.injectSteps[0]!.userMessage).toContain("botnote opening brief, loaded when the session started.");
    expect(out.injectSteps[0]!.userMessage).toContain("Two projects.");
  });

  it("reads a botnote call out of call_mcp_tool and answers with empty JSON", async () => {
    const worklog = await antigravity(["post-tool-use"], mcpCall("botnote", "add_worklog", { id: "BOT-50" }));
    expect(worklog).toEqual({ status: 0, stdout: "{}" });
    expect(readState().taskRef).toBe("BOT-50");

    await antigravity(["post-tool-use"], mcpCall("botnote_botnote", "update_entity", { id: "BOT-51", status: "in_progress" }));
    expect(readState().taskRef).toBe("BOT-51");

    await antigravity(["post-tool-use"], {
      toolCall: { id: "call_2", name: "mcp_botnote_update_entity", args: { id: "BOT-51", status: "done" } }
    });
    expect(readState().taskRef).toBeNull();
  });

  it("ignores other servers' tools and built-in tools", async () => {
    await antigravity(["post-tool-use"], mcpCall("supabase", "add_worklog", { id: "BOT-52" }));
    await antigravity(["post-tool-use"], { toolCall: { id: "call_3", name: "run_command", args: { id: "BOT-52" } } });
    expect(existsSync(statePath())).toBe(false);
  });

  it("counts a prompt on the first model call of a turn only, and reminds as an injected step", async () => {
    writeState({ taskRef: "BOT-53", since: Date.now() - 40 * MINUTE, prompts: 6 });
    expect(await antigravity(["pre-invocation"], { invocationNum: 0 })).toEqual({ status: 0, stdout: "{}" });
    expect(await antigravity(["pre-invocation"], { invocationNum: 1 })).toEqual({ status: 0, stdout: "{}" });
    expect(readState().prompts).toBe(7);

    const reminded = await antigravity(["pre-invocation"], { invocationNum: 0 });
    const out = JSON.parse(reminded.stdout) as { injectSteps: { userMessage: string }[] };
    expect(out.injectSteps[0]!.userMessage).toMatch(/^botnote: BOT-53 has had no worklog entry for 40 min \(8 prompts\)/);
  });

  it("writes the snapshot with the reply from the transcript and the client name", async () => {
    writeState({ taskRef: "BOT-54" });
    const transcript = path.join(scratch, "transcript_full.jsonl");
    writeFileSync(
      transcript,
      [
        { source: "USER_EXPLICIT", type: "USER_INPUT", content: "do it" },
        { source: "MODEL", type: "PLANNER_RESPONSE", content: "Working on it." },
        { source: "MODEL", type: "PLANNER_RESPONSE", content: "All done." },
        { source: "MODEL", type: "PLANNER_RESPONSE", content: "" }
      ]
        .map((step) => JSON.stringify(step))
        .join("\n") + "\n"
    );
    const request = nextRequest();
    const result = await antigravity(
      ["stop"],
      { cwd: "", workspacePaths: [scratch], transcriptPath: transcript },
      { BOTNOTE_URL: daemonUrl }
    );
    expect(result).toEqual({ status: 0, stdout: "{}" });
    const got = await request;
    expect(got.url).toBe("/v1/tasks/BOT-54/session-snapshot");
    expect(got.body).toMatchObject({ sessionId: sessionId(), client: "antigravity", summary: "All done.", cwd: scratch });
  });
});

describe("client name on the snapshot", () => {
  it("is codex when the script runs from Codex's directory", async () => {
    writeState({ taskRef: "BOT-55" });
    const dir = path.join(scratch, ".codex", "hooks", "botnote", "scripts");
    mkdirSync(dir, { recursive: true });
    const copy = path.join(dir, "session-hook.mjs");
    copyFileSync(SCRIPT, copy);
    const request = nextRequest();
    await runRaw(["stop"], { session_id: sessionId(), last_assistant_message: "done", cwd: scratch }, { BOTNOTE_URL: daemonUrl }, copy);
    expect((await request).body).toMatchObject({ client: "codex", summary: "done" });
  });
});

describe("daemon address and token", () => {
  beforeEach(() => {
    mkdirSync(path.join(scratch, "botnote"), { recursive: true });
    writeFileSync(
      path.join(scratch, "botnote", "config.json"),
      JSON.stringify({ baseUrl: daemonUrl, token: "bn_config" })
    );
    writeState({ taskRef: "BOT-40" });
  });

  it("falls back to ~/.config/botnote/config.json", async () => {
    await stopWorker({ last_assistant_message: "done" }, {});
    expect(received).toHaveLength(1);
    expect(received[0]!.headers.authorization).toBe("Bearer bn_config");
  });

  it("prefers BOTNOTE_URL and BOTNOTE_TOKEN over the config file", async () => {
    writeFileSync(
      path.join(scratch, "botnote", "config.json"),
      JSON.stringify({ baseUrl: "http://127.0.0.1:1", token: "bn_config" })
    );
    await stopWorker({ last_assistant_message: "done" }, { BOTNOTE_URL: daemonUrl, BOTNOTE_TOKEN: "bn_env" });
    expect(received).toHaveLength(1);
    expect(received[0]!.headers.authorization).toBe("Bearer bn_env");
  });

  // Claude Code exports the plugin's options to its hooks.
  const PLUGIN_URL = "CLAUDE_PLUGIN_OPTION_INSTANCE_URL";

  it("goes where the plugin's own address option points, with the saved token when that is the saved instance", async () => {
    await stopWorker({ last_assistant_message: "done" }, { [PLUGIN_URL]: `${daemonUrl}/` });
    expect(received).toHaveLength(1);
    expect(received[0]!.url).toMatch(/^\/v1\/tasks\/BOT-40\//);
    expect(received[0]!.headers.authorization).toBe("Bearer bn_config");
  });

  it("keeps the saved token from an instance it was not issued by", async () => {
    writeFileSync(
      path.join(scratch, "botnote", "config.json"),
      JSON.stringify({ baseUrl: "http://127.0.0.1:1", token: "bn_config" })
    );
    await stopWorker({ last_assistant_message: "done" }, { [PLUGIN_URL]: daemonUrl });
    expect(received).toHaveLength(1);
    expect(received[0]!.headers.authorization).toBeUndefined();
  });

  it("keeps a token saved with no address, which is this machine's, from an instance elsewhere", async () => {
    writeFileSync(path.join(scratch, "botnote", "config.json"), JSON.stringify({ token: "bn_config" }));
    await stopWorker({ last_assistant_message: "done" }, { [PLUGIN_URL]: daemonUrl });
    expect(received).toHaveLength(1);
    expect(received[0]!.headers.authorization).toBeUndefined();
  });

  it("puts BOTNOTE_URL before the plugin's option, and an unfilled option counts as none", async () => {
    await stopWorker({ last_assistant_message: "done" }, { BOTNOTE_URL: daemonUrl, [PLUGIN_URL]: "http://127.0.0.1:1" });
    expect(received).toHaveLength(1);
    expect(received[0]!.headers.authorization).toBe("Bearer bn_config");

    received = [];
    await stopWorker({ last_assistant_message: "done" }, { [PLUGIN_URL]: "${user_config.instance_url}" });
    expect(received).toHaveLength(1);
    expect(received[0]!.headers.authorization).toBe("Bearer bn_config");
  });
});

describe("hook entry point", () => {
  it("exits 0 without output on an event it cannot parse or does not know", async () => {
    for (const args of [["post-tool-use"], ["stop"], ["user-prompt-submit"], ["no-such-hook"]]) {
      const result = await run(args, null);
      expect(result).toEqual({ status: 0, stdout: "" });
    }
    expect(received).toEqual([]);
  });
});

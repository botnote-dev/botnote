#!/usr/bin/env node
// Agent hooks for botnote. Usage: session-hook.mjs <session-start|post-tool-use|stop|user-prompt-submit|pre-invocation>
//
// Written for Claude Code's hook contract, which Codex shares. Antigravity
// has its own (camelCase events, every MCP tool named `call_mcp_tool`, JSON
// on stdout, `PreInvocation` in place of `UserPromptSubmit`): its events are
// translated on the way in and the output on the way out, see `antigravity`.
//
// `stop` hands the event to a detached `stop-worker` child and returns at
// once. An async hook would be simpler, but Claude Code cancels async hooks
// still running when a `claude -p` session exits, so headless sessions would
// never get a snapshot; a detached child outlives the session and the hook
// still costs the user no waiting.
//
// None of these hooks block, force a turn, or call a model. They put the
// opening brief into a new session's context (session-start), track which
// botnote task this session works on (post-tool-use), keep one overwritten
// session snapshot on that task (stop), and print a one-line reminder only
// when the task has gone a long while without a worklog entry
// (user-prompt-submit). Any failure exits 0 silently: a hook must never get in
// the way of the session.

import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";

// Claude Code names a tool after the way its server was added: `botnote` for
// one registered by `botnote setup` or `claude mcp add`, `plugin_botnote_botnote`
// for the plugin's own, and `claude_ai_<name>` for a claude.ai connector, whose
// name the person chose. A connector counts only when that name says botnote:
// nothing else tells it apart from another service's tools.
const TOOL_RE = /^mcp__(?:botnote|plugin_botnote_botnote|claude_ai_\w*botnote\w*)__(\w+)$/i;
const TOOL_PREFIX = "mcp__botnote__";
const LOCAL_URL = "http://127.0.0.1:4280";
const TASK_KEY_RE = /\b([A-Z][A-Z0-9_]*-\d+)\b/;
const NUDGE_PROMPTS = Number(process.env.BOTNOTE_NUDGE_PROMPTS) || 8;
const NUDGE_MINUTES = Number(process.env.BOTNOTE_NUDGE_MINUTES) || 30;
const STATE_TTL_MS = 14 * 24 * 3600_000;
const HTTP_TIMEOUT_MS = 5000;
const BRIEF_MAX_CHARS = 9000;

// Set once the event turns out to come from Antigravity. It reads stdout as
// JSON and takes context only as an injected step, so a bare line of text, or
// no output at all, is logged there as a failed hook.
let antigravity = false;
let wroteOutput = false;

/** Put `text` into the session's context. */
function say(text) {
  wroteOutput = true;
  process.stdout.write(antigravity ? JSON.stringify({ injectSteps: [{ userMessage: text }] }) : text);
}

function parseObject(value) {
  if (value && typeof value === "object") return value;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * An Antigravity event in the shape the handlers below expect, or null for an
 * event from Claude Code or Codex. An MCP call arrives as the one tool
 * `call_mcp_tool` with the server and tool in its arguments, or as
 * `mcp_<server>_<tool>` for a server loaded eagerly; the server is `botnote`,
 * or `<plugin>_botnote` when a plugin brought it.
 */
function fromAntigravity(event) {
  if (!event || event.session_id || typeof event.conversationId !== "string") return null;
  const call = event.toolCall || {};
  const args = parseObject(call.args);
  let tool = "";
  let input = {};
  if (call.name === "call_mcp_tool" && /(^|_)botnote$/.test(String(args.ServerName || ""))) {
    tool = TOOL_PREFIX + String(args.ToolName || "");
    input = parseObject(args.Arguments);
  } else if (/^mcp_(\w+_)?botnote_/.test(String(call.name || ""))) {
    tool = TOOL_PREFIX + String(call.name).replace(/^mcp_(\w+_)?botnote_/, "");
    input = args;
  }
  return {
    session_id: event.conversationId,
    cwd: event.cwd || event.workspacePaths?.[0] || null,
    tool_name: tool,
    tool_input: input,
    tool_response: event.result,
    client: "antigravity",
    antigravityTranscript: typeof event.transcriptPath === "string" ? event.transcriptPath : null,
    invocationNum: event.invocationNum
  };
}

/** Antigravity's Stop event carries no reply; its transcript's last model step does. */
function lastAntigravityReply(file) {
  try {
    const lines = readFileSync(file, "utf8").trimEnd().split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const step = JSON.parse(lines[i]);
      if (step.source === "MODEL" && typeof step.content === "string" && step.content.trim()) return step.content;
    }
  } catch {}
  return "";
}

/** Which agent runs this script. Codex sends Claude Code's events, so only where it keeps the script tells them apart. */
function clientName(event) {
  if (event.client) return event.client;
  const here = fileURLToPath(import.meta.url);
  const codexHome = process.env.CODEX_HOME;
  if ((codexHome && here.startsWith(codexHome + sep)) || here.split(sep).includes(".codex")) return "codex";
  return "claude-code";
}

function readStdin() {
  try {
    return JSON.parse(readFileSync(0, "utf8"));
  } catch {
    return null;
  }
}

// Session files hold task refs, the working directory and the assistant's
// last message, and ~/.cache is often world-readable: keep them to the user.
// The explicit chmod covers a directory or file left looser by an older
// version, which the `mode` option alone would not touch.
function stateDir() {
  const base = process.env.CLAUDE_PLUGIN_DATA || join(homedir(), ".cache", "botnote");
  const dir = join(base, "sessions");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {}
  return dir;
}

function writePrivate(file, text) {
  writeFileSync(file, text, { mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {}
}

function statePath(sessionId) {
  return join(stateDir(), `${String(sessionId).replace(/[^A-Za-z0-9_-]/g, "_")}.json`);
}

function loadState(sessionId) {
  try {
    return JSON.parse(readFileSync(statePath(sessionId), "utf8"));
  } catch {
    return { taskRef: null, since: Date.now(), prompts: 0, lastWorklogAt: null, lastNudgeAt: null };
  }
}

function saveState(sessionId, state) {
  writePrivate(statePath(sessionId), JSON.stringify(state));
}

function pruneOldState() {
  const dir = stateDir();
  const cutoff = Date.now() - STATE_TTL_MS;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    try {
      if (statSync(p).mtimeMs < cutoff) rmSync(p);
    } catch {}
  }
}

// The daemon compares this with its own version and puts an update notice at
// the top of the opening brief when the plugin has fallen behind.
function pluginVersion() {
  try {
    return JSON.parse(readFileSync(new URL("../.claude-plugin/plugin.json", import.meta.url), "utf8")).version;
  } catch {
    return undefined;
  }
}

function requestHeaders(token) {
  const headers = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  const version = pluginVersion();
  if (typeof version === "string" && version) headers["x-botnote-plugin-version"] = version;
  return headers;
}

function setting(value) {
  const v = value?.trim();
  return v && !v.startsWith("${") ? v : undefined;
}

function sameOrigin(a, b) {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

function daemon() {
  let cfg = {};
  try {
    const path = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "botnote", "config.json");
    if (existsSync(path)) cfg = JSON.parse(readFileSync(path, "utf8"));
  } catch {}
  const fromEnv = setting(process.env.BOTNOTE_URL);
  // Claude Code hands a hook the plugin's options: this is the instance the
  // plugin's own MCP server talks to, so the hooks follow it.
  const fromPlugin = setting(process.env.CLAUDE_PLUGIN_OPTION_INSTANCE_URL);
  const saved = setting(cfg.baseUrl) || LOCAL_URL;
  const url = fromEnv || fromPlugin || saved;
  // The saved token was issued by the saved instance. It never goes to
  // another one because the plugin option names it.
  const savedToken = fromEnv || !fromPlugin || sameOrigin(fromPlugin, saved) ? setting(cfg.token) : undefined;
  const token = setting(process.env.BOTNOTE_TOKEN) || savedToken;
  return { url: url.replace(/\/+$/, ""), token };
}

async function onSessionStart() {
  if (/^(0|false|off|no)$/i.test(process.env.BOTNOTE_SESSION_BRIEF || "")) return;
  const { url, token } = daemon();
  const headers = requestHeaders(token);
  const signal = AbortSignal.timeout(HTTP_TIMEOUT_MS);

  const body = { recentLimit: 5 };
  const projectKey = setting(process.env.BOTNOTE_PROJECT);
  if (projectKey) {
    const res = await fetch(`${url}/v1/projects/by-key/${encodeURIComponent(projectKey)}`, { headers, signal });
    if (res.ok) body.projectId = (await res.json()).id;
  }

  const res = await fetch(`${url}/v1/opening-brief`, { method: "POST", headers, body: JSON.stringify(body), signal });
  if (!res.ok) return;
  const reply = await res.json();
  const full = String(reply.markdown || "").trim();
  if (!full) return;
  const notice = typeof reply.pluginNotice === "string" && full.startsWith(reply.pluginNotice) ? reply.pluginNotice : "";
  const markdown = full.slice(notice.length).trim();
  const brief =
    markdown.length > BRIEF_MAX_CHARS
      ? `${markdown.slice(0, BRIEF_MAX_CHARS)}\n\n[Brief cut here. Call the opening_brief tool for the rest.]`
      : markdown;
  say(
    `${notice ? `${notice}\n\n` : ""}botnote opening brief, loaded when the session started. Call the opening_brief tool with a project key for one project's full context.\n\n${brief}\n`
  );
}

function refFromInput(input) {
  const ref = input?.id ?? input?.entityId ?? input?.parentId;
  return typeof ref === "string" && ref ? ref : null;
}

function refFromResponse(response) {
  const m = TASK_KEY_RE.exec(typeof response === "string" ? response : JSON.stringify(response ?? ""));
  return m ? m[1] : null;
}

function onPostToolUse(event) {
  const name = TOOL_RE.exec(String(event.tool_name || ""))?.[1];
  if (!name) return;
  const input = event.tool_input || {};
  const state = loadState(event.session_id);
  const now = Date.now();

  if (name === "add_worklog") {
    const ref = refFromInput(input);
    if (ref) state.taskRef = ref;
    state.lastWorklogAt = now;
    state.prompts = 0;
  } else if (name === "update_entity" || name === "update_entities") {
    const ref = refFromInput(input);
    if (input.status === "in_progress" && ref) {
      state.taskRef = ref;
      state.since = now;
      state.prompts = 0;
    } else if ((input.status === "done" || input.status === "rejected") && ref && ref === state.taskRef) {
      state.taskRef = null;
    }
  } else if (name === "create_task" && input.status === "in_progress") {
    const ref = refFromResponse(event.tool_response);
    if (ref) {
      state.taskRef = ref;
      state.since = now;
      state.prompts = 0;
    }
  } else if (name === "list_worklog" && !state.taskRef) {
    const ref = refFromInput(input);
    if (ref) {
      state.taskRef = ref;
      state.since = now;
    }
  } else {
    return;
  }
  saveState(event.session_id, state);
}

function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    timeout: 2000,
    stdio: ["ignore", "pipe", "ignore"],
    encoding: "utf8"
  }).trimEnd();
}

function changedFiles(cwd) {
  try {
    const stat = git(cwd, ["diff", "--stat", "HEAD"]);
    const lines = stat ? stat.split("\n") : [];
    const trimmed = lines.length > 30 ? [...lines.slice(0, 29), lines[lines.length - 1]] : lines;
    const untracked = git(cwd, ["ls-files", "--others", "--exclude-standard"]).split("\n").filter(Boolean);
    if (untracked.length) trimmed.push(`${untracked.length} untracked file${untracked.length === 1 ? "" : "s"}`);
    return trimmed.join("\n");
  } catch {
    return "";
  }
}

function handOffStop(event) {
  const file = join(stateDir(), `stop-${process.pid}-${Date.now()}.json`);
  writePrivate(file, JSON.stringify(event));
  spawn(process.execPath, [process.argv[1], "stop-worker", file], {
    detached: true,
    stdio: "ignore"
  }).unref();
}

async function onStopWorker(file) {
  let event;
  try {
    event = JSON.parse(readFileSync(file, "utf8"));
  } finally {
    rmSync(file, { force: true });
  }
  if (event?.session_id) await onStop(event);
}

async function onStop(event) {
  const state = loadState(event.session_id);
  pruneOldState();
  if (!state.taskRef) return;
  const { url, token } = daemon();
  const reply = event.last_assistant_message || (event.antigravityTranscript ? lastAntigravityReply(event.antigravityTranscript) : "");
  const summary = String(reply).trim().slice(0, 2000);
  await fetch(`${url}/v1/tasks/${encodeURIComponent(state.taskRef)}/session-snapshot`, {
    method: "PUT",
    headers: requestHeaders(token),
    body: JSON.stringify({
      sessionId: String(event.session_id),
      client: clientName(event),
      summary,
      changedFiles: changedFiles(event.cwd || process.cwd()).slice(0, 4000),
      cwd: event.cwd || null,
      actorKind: "system"
    }),
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS)
  });
}

function onUserPromptSubmit(event) {
  const state = loadState(event.session_id);
  state.prompts = (state.prompts || 0) + 1;
  const now = Date.now();
  const quietSince = state.lastWorklogAt ?? state.since ?? now;
  const minutes = Math.floor((now - quietSince) / 60_000);
  const nudgedRecently = state.lastNudgeAt && now - state.lastNudgeAt < NUDGE_MINUTES * 60_000;
  if (state.taskRef && state.prompts >= NUDGE_PROMPTS && minutes >= NUDGE_MINUTES && !nudgedRecently) {
    state.lastNudgeAt = now;
    say(
      `botnote: ${state.taskRef} has had no worklog entry for ${minutes} min (${state.prompts} prompts). ` +
        "If you have reached a checkpoint, record what was done, what's next, and any blockers with add_worklog.\n"
    );
  }
  saveState(event.session_id, state);
}

async function main() {
  const kind = process.argv[2];
  if (kind === "stop-worker") return onStopWorker(process.argv[3]);
  const raw = readStdin();
  const translated = fromAntigravity(raw);
  antigravity = translated !== null;
  const event = translated ?? raw;
  if (!event?.session_id) return;
  if (kind === "session-start") await onSessionStart();
  else if (kind === "post-tool-use") onPostToolUse(event);
  else if (kind === "stop") handOffStop(event);
  else if (kind === "user-prompt-submit") onUserPromptSubmit(event);
  // Antigravity has no prompt event: its first model call of a turn stands in for one.
  else if (kind === "pre-invocation" && event.invocationNum === 0) onUserPromptSubmit(event);
}

main()
  .catch(() => {})
  .finally(() => {
    if (antigravity && !wroteOutput) process.stdout.write("{}");
    process.exit(0);
  });

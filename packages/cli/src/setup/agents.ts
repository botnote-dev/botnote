import { readdirSync } from "node:fs";
import path from "node:path";
import {
  type AgentRecord,
  type JsonObject,
  type SetupRecords,
  compareVersions,
  isDir,
  isObject,
  readJsonLenient,
  readJsonObject,
  readText,
  removeTomlTable,
  setTomlTable,
  tildePath,
  tomlQuote,
  tomlString,
  tomlTable,
  which,
  writeJsonWithBackup,
  writeWithBackup
} from "./files.js";

export interface Target {
  /** Daemon base URL without a trailing slash. */
  url: string;
  mcpUrl: string;
  /** Absent when the daemon trusts this machine without one. */
  token?: string;
}

export interface ExecResult {
  status: number;
  stdout: string;
  stderr: string;
}

export type Exec = (file: string, args: string[], opts?: { input?: string }) => ExecResult;

export interface AgentContext {
  env: NodeJS.ProcessEnv;
  home: string;
  exec: Exec;
  /** Version of this CLI; the plugin is released with the same number. */
  version: string;
  records: SetupRecords;
}

export interface Step {
  label: string;
  run: () => void;
}

export interface Plan {
  steps: Step[];
  notes: string[];
  /** Things setup could not do for this agent; they make the run exit non-zero. */
  problems: string[];
}

export type AgentState = "installed" | "outdated" | "not installed";

export interface AgentStatus {
  state: AgentState;
  details: string[];
}

export interface Agent {
  id: AgentId;
  name: string;
  /** Why the agent counts as present on this machine, or null. */
  detect(ctx: AgentContext): string | null;
  status(ctx: AgentContext, target: Target): AgentStatus;
  plan(ctx: AgentContext, target: Target): Plan;
  /** Undoes what setup recorded for this agent; the caller drops the record afterwards. */
  remove(ctx: AgentContext): Plan;
}

export const AGENT_IDS = ["claude-code", "codex", "cursor"] as const;
export type AgentId = (typeof AGENT_IDS)[number];

const SKILL_NAMES = ["today", "recall", "done", "add-task", "start-work", "remember", "show-todo"];

function emptyPlan(): Plan {
  return { steps: [], notes: [], problems: [] };
}

function record(ctx: AgentContext, id: AgentId): AgentRecord {
  return (ctx.records[id] ??= {});
}

function detectBy(ctx: AgentContext, binary: string, dir: string): string | null {
  if (which(binary, ctx.env)) return `${binary} on PATH`;
  return isDir(dir) ? `${tildePath(dir, ctx.env)} exists` : null;
}

function run(ctx: AgentContext, binary: string, args: string[], input?: string): void {
  const file = which(binary, ctx.env);
  if (!file) throw new Error(`${binary} is not on PATH`);
  const res = ctx.exec(file, args, input === undefined ? undefined : { input });
  if (res.status !== 0) {
    const said = (res.stderr.trim() || res.stdout.trim()).split("\n").slice(-3).join(" ");
    throw new Error(`${binary} ${args.join(" ")} exited ${res.status}${said ? `: ${said}` : ""}`);
  }
}

/** Skills installed outside the plugin (for example by `npx skills add`) go
 *  stale next to the plugin's copies, and the agent then sees both. */
function standaloneSkills(ctx: AgentContext, dirs: string[]): string[] {
  const notes: string[] = [];
  for (const dir of dirs) {
    const found = SKILL_NAMES.filter((name) =>
      /botnote/i.test(readText(path.join(dir, name, "SKILL.md")) ?? "")
    );
    if (found.length > 0) {
      notes.push(
        `${tildePath(dir, ctx.env)} holds separate copies of botnote skills (${found.join(", ")}) that the plugin also provides; remove them so they cannot go stale.`
      );
    }
  }
  return notes;
}

function worst(states: AgentState[]): AgentState {
  if (states.includes("not installed")) return "not installed";
  return states.includes("outdated") ? "outdated" : "installed";
}

interface McpState {
  ok: boolean;
  exists: boolean;
  detail: string;
}

/** The `mcpServers.botnote` entry of a client's JSON config (Claude Code, Cursor). */
function jsonMcpEntry(file: JsonObject | null): JsonObject | null {
  const servers = isObject(file?.mcpServers) ? file.mcpServers : {};
  return isObject(servers.botnote) ? servers.botnote : null;
}

function jsonMcp(target: Target, file: JsonObject | null): McpState {
  const entry = jsonMcpEntry(file);
  if (!entry) return { ok: false, exists: false, detail: "MCP server botnote is not configured" };
  if (entry.url !== target.mcpUrl) {
    return {
      ok: false,
      exists: true,
      detail: `MCP server points at ${typeof entry.url === "string" ? entry.url : "(no url)"}, expected ${target.mcpUrl}`
    };
  }
  const headers = isObject(entry.headers) ? entry.headers : {};
  if (target.token && headers.Authorization !== `Bearer ${target.token}`) {
    if (typeof headers.Authorization === "string" && headers.Authorization.includes("${")) {
      return { ok: true, exists: true, detail: `MCP server ${target.mcpUrl} reads its token from the environment; left as is` };
    }
    return { ok: false, exists: true, detail: "MCP server sends no token or a different one" };
  }
  return { ok: true, exists: true, detail: `MCP server ${target.mcpUrl}` };
}

// ----- Claude Code -----

const CLAUDE_PLUGIN = "botnote@botnote";
const CLAUDE_MARKETPLACE = "botnote";
const CLAUDE_MARKETPLACE_SOURCE = "botnote-dev/botnote";

function claudeDir(ctx: AgentContext): string {
  return ctx.env.CLAUDE_CONFIG_DIR || path.join(ctx.home, ".claude");
}

function claudePlugin(ctx: AgentContext): { installed: boolean; version?: string } {
  const file = readJsonLenient(path.join(claudeDir(ctx), "plugins", "installed_plugins.json"));
  const plugins = isObject(file?.plugins) ? file.plugins : {};
  const raw = plugins[CLAUDE_PLUGIN];
  const installs = (Array.isArray(raw) ? raw : raw ? [raw] : []).filter(isObject);
  if (installs.length === 0) return { installed: false };
  const versions = installs
    .map((i) => i.version)
    .filter((v): v is string => typeof v === "string" && /^\d/.test(v))
    .sort(compareVersions);
  return { installed: true, version: versions.at(-1) };
}

/** Claude Code keeps user-scope MCP servers in this file. */
function claudeJsonPath(ctx: AgentContext): string {
  return path.join(ctx.env.CLAUDE_CONFIG_DIR || ctx.home, ".claude.json");
}

const CLAUDE_MCP_ARGS = ["mcp", "add-json", "botnote", "-", "--scope", "user"];
const CLAUDE_MCP_REMOVE_ARGS = ["mcp", "remove", "botnote", "--scope", "user"];

function claudeMcp(ctx: AgentContext, target: Target): McpState {
  const file = readJsonLenient(claudeJsonPath(ctx));
  const entry = jsonMcpEntry(file);
  // A helper command hands Claude Code the headers at connect time, so the entry holds no token to compare.
  if (target.token && entry?.url === target.mcpUrl && typeof entry.headersHelper === "string" && entry.headersHelper.trim()) {
    return {
      ok: true,
      exists: true,
      detail: `MCP server ${target.mcpUrl} gets its headers from a helper command; left as is`
    };
  }
  return jsonMcp(target, file);
}

export function claudeMcpRegistered(ctx: AgentContext, target: Target): boolean {
  return claudeMcp(ctx, target).ok;
}

/** The address the plugin's own MCP server was given in Claude Code, if any. */
function claudePluginAddress(ctx: AgentContext): string | null {
  const settings = readJsonLenient(path.join(claudeDir(ctx), "settings.json"));
  const configs = isObject(settings?.pluginConfigs) ? settings.pluginConfigs : {};
  const entry = isObject(configs[CLAUDE_PLUGIN]) ? configs[CLAUDE_PLUGIN] : {};
  const options = isObject(entry.options) ? entry.options : {};
  const address = options.instance_url;
  return typeof address === "string" && address.trim() ? address.trim() : null;
}

/** A URL as Claude Code compares two servers: letter case of scheme and host,
 *  a default port and a trailing slash do not tell them apart. */
function endpoint(url: string): string | null {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.username}:${u.password}@${u.host}${u.pathname.replace(/\/$/, "")}${u.search}`;
  } catch {
    return null;
  }
}

function claudeNotes(ctx: AgentContext, target: Target): string[] {
  const notes = standaloneSkills(ctx, [path.join(claudeDir(ctx), "skills")]);
  const address = claudePluginAddress(ctx);
  // Claude Code drops the plugin's server only when it names the same endpoint as the registered one.
  if (address && endpoint(`${address}/mcp`) !== endpoint(target.mcpUrl)) {
    notes.push(
      `the plugin's own connection is set to ${address}, and the registered MCP server is ${target.url}. Claude Code keeps both and lists every botnote tool twice. Give the plugin the same address: run /plugin configure ${CLAUDE_PLUGIN} in Claude Code and enter ${target.url}`
    );
  }
  return notes;
}

const claudeCode: Agent = {
  id: "claude-code",
  name: "Claude Code",
  detect: (ctx) => detectBy(ctx, "claude", claudeDir(ctx)),

  status(ctx, target) {
    const plugin = claudePlugin(ctx);
    const mcp = claudeMcp(ctx, target);
    const states: AgentState[] = [];
    const details: string[] = [];
    if (!plugin.installed) {
      states.push("not installed");
      details.push(`plugin ${CLAUDE_PLUGIN} (skills and session hooks) is not installed`);
    } else {
      details.push(`plugin ${CLAUDE_PLUGIN} ${plugin.version ?? "(version unknown)"}`);
      if (plugin.version && compareVersions(plugin.version, ctx.version) < 0) {
        states.push("outdated");
        details.push(`this CLI is ${ctx.version}`);
      }
    }
    if (!mcp.ok) states.push(mcp.exists ? "outdated" : "not installed");
    details.push(mcp.detail);
    return { state: worst(states), details: [...details, ...(plugin.installed ? claudeNotes(ctx, target) : [])] };
  },

  plan(ctx, target) {
    const plan = emptyPlan();
    const hasCli = which("claude", ctx.env) !== null;
    const plugin = claudePlugin(ctx);
    plan.notes.push(...claudeNotes(ctx, target));

    if (!plugin.installed) {
      if (!hasCli) {
        plan.problems.push(
          "the claude command is not on PATH, so the plugin cannot be installed from here. In Claude Code run: /plugin marketplace add botnote-dev/botnote, then /plugin install botnote@botnote"
        );
      } else {
        const marketplaces = readJsonLenient(path.join(claudeDir(ctx), "plugins", "known_marketplaces.json"));
        if (!marketplaces?.[CLAUDE_MARKETPLACE]) {
          plan.steps.push({
            label: `claude plugin marketplace add ${CLAUDE_MARKETPLACE_SOURCE}`,
            run: () => {
              run(ctx, "claude", ["plugin", "marketplace", "add", CLAUDE_MARKETPLACE_SOURCE]);
              record(ctx, "claude-code").marketplace = true;
            }
          });
        }
        plan.steps.push({
          label: `claude plugin install ${CLAUDE_PLUGIN}  (skills and session hooks)`,
          run: () => {
            run(ctx, "claude", ["plugin", "install", CLAUDE_PLUGIN]);
            record(ctx, "claude-code").plugin = true;
          }
        });
      }
    } else if (plugin.version && compareVersions(plugin.version, ctx.version) < 0) {
      if (hasCli) {
        plan.steps.push(
          {
            label: `claude plugin marketplace update ${CLAUDE_MARKETPLACE}`,
            run: () => run(ctx, "claude", ["plugin", "marketplace", "update", CLAUDE_MARKETPLACE])
          },
          {
            label: `claude plugin update ${CLAUDE_PLUGIN}  (${plugin.version} -> ${ctx.version})`,
            run: () => run(ctx, "claude", ["plugin", "update", CLAUDE_PLUGIN])
          }
        );
      } else {
        plan.problems.push(
          `plugin ${plugin.version} is older than this CLI (${ctx.version}) and the claude command is not on PATH; update it with /plugin in Claude Code.`
        );
      }
    } else {
      plan.notes.push(`plugin ${CLAUDE_PLUGIN}${plugin.version ? ` ${plugin.version}` : ""} is already installed; left as is.`);
    }

    const mcp = claudeMcp(ctx, target);
    if (mcp.ok) {
      plan.notes.push(`${mcp.detail}.`);
    } else if (!hasCli) {
      plan.problems.push(
        `the claude command is not on PATH, so the MCP server cannot be registered from here. Later run: claude mcp add --transport http --scope user botnote ${target.mcpUrl}${target.token ? ' --header "Authorization: Bearer <token>"' : ""}`
      );
    } else {
      if (mcp.exists) {
        plan.steps.push({
          label: `claude ${CLAUDE_MCP_REMOVE_ARGS.join(" ")}  (${mcp.detail})`,
          run: () => run(ctx, "claude", CLAUDE_MCP_REMOVE_ARGS)
        });
      }
      const done = () => Object.assign(record(ctx, "claude-code"), { mcp: true, url: target.url });
      if (!target.token) {
        const args = ["mcp", "add", "--transport", "http", "--scope", "user", "botnote", target.mcpUrl];
        plan.steps.push({
          label: `claude ${args.join(" ")}`,
          run: () => {
            run(ctx, "claude", args);
            done();
          }
        });
      } else {
        // The entry goes in on stdin so that the token never shows on a command line.
        const entry = { type: "http", url: target.mcpUrl, headers: { Authorization: `Bearer ${target.token}` } };
        plan.steps.push({
          label: `claude ${CLAUDE_MCP_ARGS.join(" ")}  (MCP server ${target.mcpUrl} and token)`,
          run: () => {
            try {
              run(ctx, "claude", CLAUDE_MCP_ARGS, JSON.stringify(entry));
            } catch (err) {
              throw new Error(
                `${err instanceof Error ? err.message : String(err)}. Claude Code refuses this inside one of its own sessions: run setup from a plain terminal. Or register the server yourself: claude mcp add --transport http --scope user botnote ${target.mcpUrl} --header "Authorization: Bearer <token>"`
              );
            }
            done();
          }
        });
      }
    }
    return plan;
  },

  remove(ctx) {
    const plan = emptyPlan();
    const rec = ctx.records["claude-code"];
    if (!rec) return plan;
    if (rec.mcp) {
      plan.steps.push({
        label: `claude ${CLAUDE_MCP_REMOVE_ARGS.join(" ")}`,
        run: () => {
          if (jsonMcpEntry(readJsonLenient(claudeJsonPath(ctx)))) run(ctx, "claude", CLAUDE_MCP_REMOVE_ARGS);
          delete rec.mcp;
        }
      });
    }
    if (rec.plugin) {
      plan.steps.push({
        label: `claude plugin uninstall ${CLAUDE_PLUGIN}`,
        run: () => {
          if (claudePlugin(ctx).installed) run(ctx, "claude", ["plugin", "uninstall", CLAUDE_PLUGIN]);
          delete rec.plugin;
        }
      });
    } else if (claudePlugin(ctx).installed) {
      const address = claudePluginAddress(ctx);
      plan.notes.push(
        `plugin ${CLAUDE_PLUGIN} was installed before setup ran; left in place.${address ? ` It still connects to ${address} on its own.` : ""}`
      );
    }
    if (rec.marketplace) {
      plan.steps.push({
        label: `claude plugin marketplace remove ${CLAUDE_MARKETPLACE}`,
        run: () => {
          run(ctx, "claude", ["plugin", "marketplace", "remove", CLAUDE_MARKETPLACE]);
          delete rec.marketplace;
        }
      });
    }
    return plan;
  }
};

// ----- Codex -----

const CODEX_MARKETPLACE = "botnote-plugins";
const CODEX_PLUGIN = `botnote@${CODEX_MARKETPLACE}`;
const CODEX_MARKETPLACE_ARGS = [
  "https://github.com/botnote-dev/botnote.git",
  "--sparse",
  ".agents/plugins",
  "--sparse",
  "plugins/botnote"
];
const CODEX_MCP_TABLE = "mcp_servers.botnote";

function codexHome(ctx: AgentContext): string {
  return ctx.env.CODEX_HOME || path.join(ctx.home, ".codex");
}

function codexConfigPath(ctx: AgentContext): string {
  return path.join(codexHome(ctx), "config.toml");
}

function codexConfig(ctx: AgentContext): string {
  return readText(codexConfigPath(ctx)) ?? "";
}

function codexPlugin(ctx: AgentContext): { installed: boolean; version?: string } {
  const table = tomlTable(codexConfig(ctx), `plugins."${CODEX_PLUGIN}"`);
  if (!table || /^\s*enabled\s*=\s*false/m.test(table)) return { installed: false };
  let versions: string[] = [];
  try {
    versions = readdirSync(path.join(codexHome(ctx), "plugins", "cache", CODEX_MARKETPLACE, "botnote"))
      .filter((v) => /^\d+\.\d+/.test(v))
      .sort(compareVersions);
  } catch {
    // no cache directory: installed, version unknown
  }
  return { installed: true, version: versions.at(-1) };
}

function codexMcp(ctx: AgentContext, target: Target): McpState {
  const text = codexConfig(ctx);
  const table = tomlTable(text, CODEX_MCP_TABLE);
  if (!table) {
    if (/^\s*mcp_servers\.botnote[.\s=]/m.test(text)) {
      return { ok: true, exists: true, detail: "MCP server botnote is written in a form setup does not edit; left as is" };
    }
    return { ok: false, exists: false, detail: "MCP server botnote is not configured" };
  }
  const url = tomlString(table, "url");
  if (url !== target.mcpUrl) {
    return { ok: false, exists: true, detail: `MCP server points at ${url ?? "(no url)"}, expected ${target.mcpUrl}` };
  }
  if (target.token && !table.includes(`Bearer ${target.token}`)) {
    const envVar = tomlString(table, "bearer_token_env_var");
    if (envVar) {
      return { ok: true, exists: true, detail: `MCP server ${url} reads its token from $${envVar}; left as is` };
    }
    return { ok: false, exists: true, detail: "MCP server sends no token or a different one" };
  }
  return { ok: true, exists: true, detail: `MCP server ${url}` };
}

function codexMcpBlock(target: Target): string {
  const lines = [`[${CODEX_MCP_TABLE}]`, `url = ${tomlQuote(target.mcpUrl)}`];
  if (target.token) lines.push(`http_headers = { Authorization = ${tomlQuote(`Bearer ${target.token}`)} }`);
  return lines.join("\n");
}

function codexNotes(ctx: AgentContext): string[] {
  return standaloneSkills(ctx, [path.join(codexHome(ctx), "skills"), path.join(ctx.home, ".agents", "skills")]);
}

const codex: Agent = {
  id: "codex",
  name: "Codex",
  detect: (ctx) => detectBy(ctx, "codex", codexHome(ctx)),

  status(ctx, target) {
    const plugin = codexPlugin(ctx);
    const mcp = codexMcp(ctx, target);
    const states: AgentState[] = [];
    const details: string[] = [];
    if (!plugin.installed) {
      states.push("not installed");
      details.push(`plugin ${CODEX_PLUGIN} (skills) is not installed`);
    } else {
      details.push(`plugin ${CODEX_PLUGIN} ${plugin.version ?? "(version unknown)"}`);
      if (plugin.version && compareVersions(plugin.version, ctx.version) < 0) {
        states.push("outdated");
        details.push(`this CLI is ${ctx.version}`);
      }
    }
    if (!mcp.ok) states.push(mcp.exists ? "outdated" : "not installed");
    details.push(mcp.detail);
    return { state: worst(states), details: [...details, ...(plugin.installed ? codexNotes(ctx) : [])] };
  },

  plan(ctx, target) {
    const plan = emptyPlan();
    const hasCli = which("codex", ctx.env) !== null;
    const plugin = codexPlugin(ctx);
    const outdated = Boolean(plugin.version && compareVersions(plugin.version, ctx.version) < 0);
    const addPlugin: Step = {
      label: `codex plugin add ${CODEX_PLUGIN}  (skills)`,
      run: () => {
        run(ctx, "codex", ["plugin", "add", CODEX_PLUGIN]);
        if (!plugin.installed) record(ctx, "codex").plugin = true;
      }
    };

    if (!plugin.installed) {
      if (!hasCli) {
        plan.problems.push(
          `the codex command is not on PATH, so the skills plugin cannot be installed from here. Later run: codex plugin marketplace add ${CODEX_MARKETPLACE_ARGS.join(" ")} && codex plugin add ${CODEX_PLUGIN}`
        );
      } else {
        if (!tomlTable(codexConfig(ctx), `marketplaces.${CODEX_MARKETPLACE}`)) {
          plan.steps.push({
            label: `codex plugin marketplace add ${CODEX_MARKETPLACE_ARGS.join(" ")}`,
            run: () => {
              run(ctx, "codex", ["plugin", "marketplace", "add", ...CODEX_MARKETPLACE_ARGS]);
              record(ctx, "codex").marketplace = true;
            }
          });
        }
        plan.steps.push(addPlugin);
      }
    } else if (outdated) {
      if (hasCli) {
        plan.steps.push(
          {
            label: `codex plugin marketplace upgrade ${CODEX_MARKETPLACE}`,
            run: () => run(ctx, "codex", ["plugin", "marketplace", "upgrade", CODEX_MARKETPLACE])
          },
          {
            label: `codex plugin remove ${CODEX_PLUGIN}  (${plugin.version} -> ${ctx.version})`,
            run: () => run(ctx, "codex", ["plugin", "remove", CODEX_PLUGIN])
          },
          addPlugin
        );
      } else {
        plan.problems.push(
          `plugin ${plugin.version} is older than this CLI (${ctx.version}) and the codex command is not on PATH.`
        );
      }
    } else {
      plan.notes.push(`plugin ${CODEX_PLUGIN}${plugin.version ? ` ${plugin.version}` : ""} is already installed; left as is.`);
    }
    if (plugin.installed || hasCli) plan.notes.push(...codexNotes(ctx));

    const mcp = codexMcp(ctx, target);
    if (mcp.ok) {
      plan.notes.push(`${mcp.detail}.`);
    } else {
      // Written here and not through `codex mcp add`, which opens a browser
      // and waits when the instance offers sign-in.
      const file = codexConfigPath(ctx);
      plan.steps.push({
        label: `write [${CODEX_MCP_TABLE}] to ${tildePath(file, ctx.env)}${target.token ? " (URL and token)" : ""}`,
        run: () => {
          writeWithBackup(file, setTomlTable(codexConfig(ctx), CODEX_MCP_TABLE, codexMcpBlock(target)), {
            secret: Boolean(target.token)
          });
          Object.assign(record(ctx, "codex"), { mcp: true, url: target.url });
        }
      });
    }
    return plan;
  },

  remove(ctx) {
    const plan = emptyPlan();
    const rec = ctx.records.codex;
    if (!rec) return plan;
    if (rec.mcp) {
      const file = codexConfigPath(ctx);
      plan.steps.push({
        label: `remove [${CODEX_MCP_TABLE}] from ${tildePath(file, ctx.env)}`,
        run: () => {
          const text = codexConfig(ctx);
          const next = removeTomlTable(text, CODEX_MCP_TABLE);
          if (next !== text) writeWithBackup(file, next);
          delete rec.mcp;
        }
      });
    }
    if (rec.plugin) {
      plan.steps.push({
        label: `codex plugin remove ${CODEX_PLUGIN}`,
        run: () => {
          if (codexPlugin(ctx).installed) run(ctx, "codex", ["plugin", "remove", CODEX_PLUGIN]);
          delete rec.plugin;
        }
      });
    } else if (codexPlugin(ctx).installed) {
      plan.notes.push(`plugin ${CODEX_PLUGIN} was installed before setup ran; left in place.`);
    }
    if (rec.marketplace) {
      plan.steps.push({
        label: `codex plugin marketplace remove ${CODEX_MARKETPLACE}`,
        run: () => {
          run(ctx, "codex", ["plugin", "marketplace", "remove", CODEX_MARKETPLACE]);
          delete rec.marketplace;
        }
      });
    }
    return plan;
  }
};

// ----- Cursor -----

function cursorDir(ctx: AgentContext): string {
  return path.join(ctx.home, ".cursor");
}

function cursorMcpPath(ctx: AgentContext): string {
  return path.join(cursorDir(ctx), "mcp.json");
}

/** The Cursor plugin brings its own MCP server, so an mcp.json entry next to
 *  it would register botnote twice. */
function cursorPluginInstalled(ctx: AgentContext): boolean {
  const walk = (dir: string, depth: number): boolean => {
    const manifest = readJsonLenient(path.join(dir, ".cursor-plugin", "plugin.json"));
    if (manifest?.name === "botnote") return true;
    if (depth === 0) return false;
    let entries: string[] = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && e.name !== "node_modules" && !e.name.startsWith(".git"))
        .map((e) => e.name);
    } catch {
      return false;
    }
    return entries.some((name) => walk(path.join(dir, name), depth - 1));
  };
  return walk(path.join(cursorDir(ctx), "plugins"), 5);
}

function writeCursorEntry(ctx: AgentContext, entry: JsonObject | null, secret: boolean): void {
  const file = cursorMcpPath(ctx);
  const json = readJsonObject(file) ?? {};
  const servers: JsonObject = isObject(json.mcpServers) ? json.mcpServers : {};
  if (entry) servers.botnote = entry;
  else delete servers.botnote;
  json.mcpServers = servers;
  writeJsonWithBackup(file, json, { secret });
}

const CURSOR_PLUGIN_HINT =
  "skills come with the botnote plugin: add https://github.com/botnote-dev/botnote in Cursor's plugin marketplace. Run setup again afterwards so botnote is not registered twice.";

const cursor: Agent = {
  id: "cursor",
  name: "Cursor",
  detect: (ctx) => detectBy(ctx, "cursor", cursorDir(ctx)),

  status(ctx, target) {
    if (cursorPluginInstalled(ctx)) {
      const duplicate = jsonMcpEntry(readJsonLenient(cursorMcpPath(ctx))) !== null;
      return {
        state: duplicate ? "outdated" : "installed",
        details: [
          "botnote plugin is installed (URL and token are set under Plugins -> Configure)",
          ...(duplicate ? ["~/.cursor/mcp.json also registers botnote; run setup to drop the duplicate"] : [])
        ]
      };
    }
    const mcp = jsonMcp(target, readJsonLenient(cursorMcpPath(ctx)));
    if (!mcp.ok) return { state: mcp.exists ? "outdated" : "not installed", details: [mcp.detail] };
    return { state: "installed", details: [mcp.detail, CURSOR_PLUGIN_HINT] };
  },

  plan(ctx, target) {
    const plan = emptyPlan();
    const file = cursorMcpPath(ctx);
    const shown = tildePath(file, ctx.env);
    const json = readJsonObject(file);
    if (cursorPluginInstalled(ctx)) {
      plan.notes.push(
        "the botnote plugin is installed and brings its own MCP server; set its URL and token under Plugins -> Configure."
      );
      if (!jsonMcpEntry(json)) return plan;
      if (ctx.records.cursor?.mcp) {
        plan.steps.push({
          label: `remove the duplicate botnote entry from ${shown}`,
          run: () => {
            writeCursorEntry(ctx, null, false);
            delete ctx.records.cursor;
          }
        });
      } else {
        plan.notes.push(`${shown} also registers a botnote server that setup did not write; remove one of the two.`);
      }
      return plan;
    }
    const mcp = jsonMcp(target, json);
    if (mcp.ok) {
      plan.notes.push(`${mcp.detail}.`);
    } else {
      plan.steps.push({
        label: `${mcp.exists ? "update" : "add"} mcpServers.botnote in ${shown}${target.token ? " (URL and token)" : ""}`,
        run: () => {
          const previous = jsonMcpEntry(readJsonObject(file)) ?? {};
          const entry: JsonObject = { ...previous, url: target.mcpUrl };
          if (target.token) {
            entry.headers = {
              ...(isObject(previous.headers) ? previous.headers : {}),
              Authorization: `Bearer ${target.token}`
            };
          }
          writeCursorEntry(ctx, entry, Boolean(target.token));
          Object.assign(record(ctx, "cursor"), { mcp: true, url: target.url });
        }
      });
    }
    plan.notes.push(CURSOR_PLUGIN_HINT);
    return plan;
  },

  remove(ctx) {
    const plan = emptyPlan();
    const rec = ctx.records.cursor;
    if (!rec) return plan;
    if (rec.mcp) {
      plan.steps.push({
        label: `remove mcpServers.botnote from ${tildePath(cursorMcpPath(ctx), ctx.env)}`,
        run: () => {
          if (jsonMcpEntry(readJsonObject(cursorMcpPath(ctx)))) writeCursorEntry(ctx, null, false);
        }
      });
    }
    return plan;
  }
};

export const AGENTS: Agent[] = [claudeCode, codex, cursor];

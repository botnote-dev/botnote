import { readdirSync } from "node:fs";
import path from "node:path";
import { DEFAULT_BASE_URL } from "../config.js";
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
  sha256,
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

function claudeSettingsPath(ctx: AgentContext): string {
  return path.join(claudeDir(ctx), "settings.json");
}

function claudeConfiguredUrl(ctx: AgentContext): string {
  const settings = readJsonLenient(claudeSettingsPath(ctx));
  const configs = isObject(settings?.pluginConfigs) ? settings.pluginConfigs : {};
  const entry = isObject(configs[CLAUDE_PLUGIN]) ? configs[CLAUDE_PLUGIN] : {};
  const options = isObject(entry.options) ? entry.options : {};
  return typeof options.botnote_url === "string" && options.botnote_url
    ? options.botnote_url.replace(/\/+$/, "")
    : DEFAULT_BASE_URL;
}

function writeClaudeUrl(ctx: AgentContext, url: string): void {
  const file = claudeSettingsPath(ctx);
  const settings = readJsonObject(file) ?? {};
  const configs: JsonObject = isObject(settings.pluginConfigs) ? settings.pluginConfigs : {};
  const entry: JsonObject = isObject(configs[CLAUDE_PLUGIN]) ? (configs[CLAUDE_PLUGIN] as JsonObject) : {};
  const options: JsonObject = isObject(entry.options) ? entry.options : {};
  options.botnote_url = url;
  entry.options = options;
  configs[CLAUDE_PLUGIN] = entry;
  settings.pluginConfigs = configs;
  writeJsonWithBackup(file, settings);
}

function claudeNotes(ctx: AgentContext): string[] {
  const notes = standaloneSkills(ctx, [path.join(claudeDir(ctx), "skills")]);
  const global = readJsonLenient(path.join(ctx.home, ".claude.json"));
  if (isObject(global?.mcpServers) && global.mcpServers.botnote) {
    notes.push(
      "a separate MCP server named botnote is configured next to the plugin's own; remove it with `claude mcp remove botnote`."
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
    if (!plugin.installed) {
      return { state: "not installed", details: [`plugin ${CLAUDE_PLUGIN} is not installed`] };
    }
    const states: AgentState[] = ["installed"];
    const details = [`plugin ${CLAUDE_PLUGIN} ${plugin.version ?? "(version unknown)"}`];
    if (plugin.version && compareVersions(plugin.version, ctx.version) < 0) {
      states.push("outdated");
      details.push(`this CLI is ${ctx.version}`);
    }
    const url = claudeConfiguredUrl(ctx);
    if (url !== target.url) {
      states.push("outdated");
      details.push(`plugin points at ${url}, expected ${target.url}`);
    }
    const known = ctx.records["claude-code"]?.tokenHash;
    if (target.token && known && known !== sha256(target.token)) {
      states.push("outdated");
      details.push("plugin holds a different token than the saved one");
    }
    return { state: worst(states), details: [...details, ...claudeNotes(ctx)] };
  },

  plan(ctx, target) {
    const plan = emptyPlan();
    const hasCli = which("claude", ctx.env) !== null;
    const plugin = claudePlugin(ctx);
    const rec = ctx.records["claude-code"] ?? {};
    plan.notes.push(...claudeNotes(ctx));

    if (!plugin.installed) {
      if (!hasCli) {
        plan.problems.push(
          "the claude command is not on PATH, so the plugin cannot be installed from here. In Claude Code run: /plugin marketplace add botnote-dev/botnote, then /plugin install botnote@botnote"
        );
        return plan;
      }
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
        label: `claude plugin install ${CLAUDE_PLUGIN}  (MCP server, skills and session hooks)`,
        run: () => {
          run(ctx, "claude", ["plugin", "install", CLAUDE_PLUGIN]);
          record(ctx, "claude-code").plugin = true;
        }
      });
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

    const tokenHash = target.token ? sha256(target.token) : undefined;
    const urlDiffers = (plugin.installed ? claudeConfiguredUrl(ctx) : DEFAULT_BASE_URL) !== target.url;
    if (urlDiffers || tokenHash !== rec.tokenHash) {
      const values: Record<string, string> = { botnote_url: target.url };
      if (target.token || rec.tokenHash) values.botnote_token = target.token ?? "";
      plan.steps.push({
        label: `claude plugin configure ${CLAUDE_PLUGIN} --values-stdin  (daemon URL${target.token ? " and token, kept in Claude Code's credential store" : ""})`,
        run: () => {
          try {
            run(ctx, "claude", ["plugin", "configure", CLAUDE_PLUGIN, "--values-stdin"], JSON.stringify(values));
          } catch (err) {
            if (target.token) {
              throw new Error(
                `${err instanceof Error ? err.message : String(err)}. Claude Code takes plugin options from a script since 2.1.285: update Claude Code and run setup again, or enter the URL and token with /plugin configure botnote.`
              );
            }
            writeClaudeUrl(ctx, target.url);
          }
          const r = record(ctx, "claude-code");
          r.url = target.url;
          if (tokenHash) r.tokenHash = tokenHash;
          else delete r.tokenHash;
        }
      });
    }
    return plan;
  },

  remove(ctx) {
    const plan = emptyPlan();
    const rec = ctx.records["claude-code"];
    if (!rec) return plan;
    if (rec.plugin) {
      plan.steps.push({
        label: `claude plugin uninstall ${CLAUDE_PLUGIN}`,
        run: () => {
          if (claudePlugin(ctx).installed) run(ctx, "claude", ["plugin", "uninstall", CLAUDE_PLUGIN]);
          delete rec.plugin;
        }
      });
    } else if (claudePlugin(ctx).installed) {
      plan.notes.push(`plugin ${CLAUDE_PLUGIN} was installed before setup ran; left in place.`);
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

interface McpState {
  ok: boolean;
  exists: boolean;
  detail: string;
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
    } else if (hasCli && !mcp.exists && !target.token) {
      plan.steps.push({
        label: `codex mcp add botnote --url ${target.mcpUrl}`,
        run: () => {
          run(ctx, "codex", ["mcp", "add", "botnote", "--url", target.mcpUrl]);
          Object.assign(record(ctx, "codex"), { mcp: true, url: target.url });
        }
      });
    } else {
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

function cursorEntry(file: JsonObject | null): JsonObject | null {
  const servers = isObject(file?.mcpServers) ? file.mcpServers : {};
  return isObject(servers.botnote) ? servers.botnote : null;
}

function cursorMcp(ctx: AgentContext, target: Target, file: JsonObject | null): McpState {
  const entry = cursorEntry(file);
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
      const duplicate = cursorEntry(readJsonLenient(cursorMcpPath(ctx))) !== null;
      return {
        state: duplicate ? "outdated" : "installed",
        details: [
          "botnote plugin is installed (URL and token are set under Plugins -> Configure)",
          ...(duplicate ? ["~/.cursor/mcp.json also registers botnote; run setup to drop the duplicate"] : [])
        ]
      };
    }
    const mcp = cursorMcp(ctx, target, readJsonLenient(cursorMcpPath(ctx)));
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
      if (!cursorEntry(json)) return plan;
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
    const mcp = cursorMcp(ctx, target, json);
    if (mcp.ok) {
      plan.notes.push(`${mcp.detail}.`);
    } else {
      plan.steps.push({
        label: `${mcp.exists ? "update" : "add"} mcpServers.botnote in ${shown}${target.token ? " (URL and token)" : ""}`,
        run: () => {
          const previous = cursorEntry(readJsonObject(file)) ?? {};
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
          if (cursorEntry(readJsonObject(cursorMcpPath(ctx)))) writeCursorEntry(ctx, null, false);
        }
      });
    }
    return plan;
  }
};

export const AGENTS: Agent[] = [claudeCode, codex, cursor];

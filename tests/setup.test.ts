import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { removeTomlTable, setTomlTable, tomlString, tomlTable } from "../packages/cli/src/setup/files.js";
import { runSetup, type SetupDeps } from "../packages/cli/src/setup/index.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LOCAL = "http://127.0.0.1:4280";
const REMOTE = "https://botnote.example.test";
const TOKEN = `bn_${"a1".repeat(24)}`;
const CLI_VERSION = "0.5.10";

// Stand-ins for the real clients. They record how they were called and keep
// the same files the real ones keep, under the temporary HOME only.
const FAKE_CLAUDE = `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const dir = process.env.CLAUDE_CONFIG_DIR || path.join(process.env.HOME, ".claude");
fs.appendFileSync(process.env.FAKE_LOG, "claude " + args.join(" ") + "\\n");
const read = (p, d) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return d; } };
const write = (p, v) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(v, null, 2)); };
const installed = path.join(dir, "plugins", "installed_plugins.json");
const known = path.join(dir, "plugins", "known_marketplaces.json");
if (process.env.FAKE_FAIL && args.join(" ").includes(process.env.FAKE_FAIL)) { console.error("simulated failure"); process.exit(1); }
const cmd = args.slice(0, 3).join(" ");
if (cmd === "plugin marketplace add") { const k = read(known, {}); k.botnote = { source: args[3] }; write(known, k); }
else if (cmd === "plugin marketplace remove") { const k = read(known, {}); delete k[args[3]]; write(known, k); }
else if (cmd === "plugin marketplace update") { }
else if (args[1] === "install" || args[1] === "update") {
  const f = read(installed, { version: 2, plugins: {} });
  f.plugins[args[2]] = [{ scope: "user", version: process.env.FAKE_PLUGIN_VERSION }];
  write(installed, f);
} else if (args[1] === "uninstall") { const f = read(installed, { version: 2, plugins: {} }); delete f.plugins[args[2]]; write(installed, f); }
else if (cmd === "mcp add-json botnote" || cmd === "mcp add --transport") {
  const file = path.join(process.env.CLAUDE_CONFIG_DIR || process.env.HOME, ".claude.json");
  const f = read(file, {});
  f.mcpServers = f.mcpServers || {};
  f.mcpServers.botnote = args[1] === "add" ? { type: "http", url: args[7] } : JSON.parse(fs.readFileSync(0, "utf8"));
  write(file, f);
} else if (cmd === "mcp remove botnote") {
  const file = path.join(process.env.CLAUDE_CONFIG_DIR || process.env.HOME, ".claude.json");
  const f = read(file, {});
  if (f.mcpServers) delete f.mcpServers.botnote;
  write(file, f);
} else { console.error("unexpected: " + args.join(" ")); process.exit(2); }
`;

const FAKE_CODEX = `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const home = process.env.CODEX_HOME || path.join(process.env.HOME, ".codex");
const config = path.join(home, "config.toml");
fs.appendFileSync(process.env.FAKE_LOG, "codex " + args.join(" ") + "\\n");
fs.mkdirSync(home, { recursive: true });
const text = () => { try { return fs.readFileSync(config, "utf8"); } catch { return ""; } };
const drop = (header) => fs.writeFileSync(config, text().split("\\n\\n").filter((b) => !b.trim().startsWith(header)).join("\\n\\n"));
const cache = path.join(home, "plugins", "cache", "botnote-plugins", "botnote");
if (process.env.FAKE_FAIL && args.join(" ").includes(process.env.FAKE_FAIL)) { console.error("simulated failure"); process.exit(1); }
const cmd = args.slice(0, 3).join(" ");
if (cmd === "plugin marketplace add") fs.appendFileSync(config, "\\n\\n[marketplaces.botnote-plugins]\\nsource_type = \\"git\\"\\n");
else if (cmd === "plugin marketplace remove") drop("[marketplaces.botnote-plugins]");
else if (cmd === "plugin marketplace upgrade") { }
else if (args[0] === "plugin" && args[1] === "add") {
  fs.appendFileSync(config, "\\n\\n[plugins.\\"botnote@botnote-plugins\\"]\\nenabled = true\\n");
  fs.mkdirSync(path.join(cache, process.env.FAKE_PLUGIN_VERSION), { recursive: true });
} else if (args[0] === "plugin" && args[1] === "remove") { drop("[plugins.\\"botnote@botnote-plugins\\"]"); fs.rmSync(cache, { recursive: true, force: true }); }
else { console.error("unexpected: " + args.join(" ")); process.exit(2); }
`;

interface Sandbox {
  home: string;
  bin: string;
  log: string;
  env: NodeJS.ProcessEnv;
}

let box: Sandbox;

function makeSandbox(binaries: Array<"claude" | "codex"> = ["claude", "codex"]): Sandbox {
  const root = mkdtempSync(path.join(tmpdir(), "botnote-setup-"));
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  mkdirSync(home);
  mkdirSync(bin);
  for (const name of binaries) {
    writeFileSync(path.join(bin, name), name === "claude" ? FAKE_CLAUDE : FAKE_CODEX);
    chmodSync(path.join(bin, name), 0o755);
  }
  const log = path.join(root, "calls.log");
  writeFileSync(log, "");
  return {
    home,
    bin,
    log,
    // PATH holds the fake binaries only, so a real client is never started.
    env: { HOME: home, PATH: bin, FAKE_LOG: log, FAKE_PLUGIN_VERSION: CLI_VERSION }
  };
}

function calls(): string[] {
  return readFileSync(box.log, "utf8").split("\n").filter(Boolean);
}

function file(...parts: string[]): string {
  return path.join(box.home, ...parts);
}

function json(...parts: string[]): any {
  return JSON.parse(readFileSync(file(...parts), "utf8"));
}

function snapshot(dir = box.home): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, entry.name);
      if (entry.isDirectory()) walk(p);
      else out[path.relative(dir, p)] = createHash("sha256").update(readFileSync(p)).digest("hex");
    }
  };
  walk(dir);
  return out;
}

/** A daemon that trusts this machine ("local") or one that wants TOKEN ("remote"). */
function daemon(kind: "local" | "remote", seen: string[] = []): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    seen.push(url);
    const auth = (init?.headers as Record<string, string> | undefined)?.authorization;
    if (url.endsWith("/health")) return Response.json({ ok: true });
    if (url.endsWith("/v1/auth/whoami")) {
      if (kind === "local") return Response.json({ via: "trusted_origin", identity: { user: null, token: null } });
      if (auth !== `Bearer ${TOKEN}`) return Response.json({ error: "unauthenticated" }, { status: 401 });
      return Response.json({ via: "token", identity: { user: null, token: { name: "t", prefix: "bn_a1a1a1a1" } } });
    }
    return Response.json({ error: "not_found" }, { status: 404 });
  }) as typeof fetch;
}

async function setup(
  argv: string[],
  overrides: Partial<SetupDeps> = {}
): Promise<{ code: number; text: string }> {
  const lines: string[] = [];
  const { spawnSync } = await import("node:child_process");
  const env = overrides.env ?? box.env;
  const code = await runSetup(argv, {
    env,
    fetch: daemon("local"),
    out: (line) => lines.push(line),
    interactive: false,
    ask: async () => {
      throw new Error("setup asked a question in a non-interactive test");
    },
    version: CLI_VERSION,
    hostname: "test-host",
    sleep: async () => {},
    readStdin: () => {
      throw new Error("setup read stdin without --token-stdin");
    },
    exec: (bin, args, opts) => {
      const res = spawnSync(bin, args, { env, input: opts?.input, encoding: "utf8" });
      return { status: res.status ?? 1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
    },
    ...overrides
  });
  return { code, text: lines.join("\n") };
}

beforeEach(() => {
  box = makeSandbox();
});

afterEach(() => {
  rmSync(path.dirname(box.home), { recursive: true, force: true });
});

describe("botnote setup on a fresh machine", () => {
  beforeEach(() => {
    mkdirSync(file(".cursor"), { recursive: true });
    writeFileSync(file(".cursor", "mcp.json"), JSON.stringify({ mcpServers: { other: { url: "https://other.example/mcp" } } }));
    mkdirSync(file(".codex"), { recursive: true });
    writeFileSync(file(".codex", "config.toml"), 'model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "other"\n');
  });

  it("installs through each client's own command and merges the files it has to write", async () => {
    const { code, text } = await setup(["--yes"]);
    expect(code, text).toBe(0);
    expect(text).toContain("Found Claude Code (claude on PATH)");
    expect(text).toContain("Found Codex (codex on PATH)");
    expect(text).toContain("Found Cursor (~/.cursor exists)");
    expect(calls()).toEqual([
      "claude plugin marketplace add botnote-dev/botnote",
      "claude plugin install botnote@botnote",
      `claude mcp add --transport http --scope user botnote ${LOCAL}/mcp`,
      "codex plugin marketplace add https://github.com/botnote-dev/botnote.git --sparse .agents/plugins --sparse plugins/botnote",
      "codex plugin add botnote@botnote-plugins"
    ]);

    expect(json(".claude.json").mcpServers.botnote).toEqual({ type: "http", url: `${LOCAL}/mcp` });
    expect(json(".cursor", "mcp.json")).toEqual({
      mcpServers: { other: { url: "https://other.example/mcp" }, botnote: { url: `${LOCAL}/mcp` } }
    });
    expect(json(".cursor", "mcp.json.bak")).toEqual({ mcpServers: { other: { url: "https://other.example/mcp" } } });
    const toml = readFileSync(file(".codex", "config.toml"), "utf8");
    expect(toml).toContain('model = "gpt-5"');
    expect(toml).toContain("[mcp_servers.other]");
    expect(tomlString(tomlTable(toml, "mcp_servers.botnote")!, "url")).toBe(`${LOCAL}/mcp`);
    expect(readFileSync(file(".codex", "config.toml.bak"), "utf8")).not.toContain("mcp_servers.botnote");
    expect(text).toContain("write [mcp_servers.botnote] to ~/.codex/config.toml");
    expect(text).toContain(`Any other MCP client: npx add-mcp ${LOCAL}/mcp`);
    expect(text).not.toContain("--header 'Authorization: Bearer");
  });

  it("changes nothing on a second run", async () => {
    expect((await setup(["--yes"])).code).toBe(0);
    const before = snapshot();
    const callsBefore = calls();
    const second = await setup(["--yes"]);
    expect(second.code, second.text).toBe(0);
    expect(second.text).toContain("Everything is already set up; nothing was changed.");
    expect(calls()).toEqual(callsBefore);
    expect(snapshot()).toEqual(before);
  });

  it("asks before changing anything and refuses to guess without a terminal", async () => {
    const before = snapshot();
    const { code, text } = await setup([]);
    expect(code).toBe(1);
    expect(text).toContain("pass --yes");
    expect(text).toContain("claude plugin install botnote@botnote");
    expect(calls()).toEqual([]);
    expect(snapshot()).toEqual(before);

    const declined = await setup([], { interactive: true, ask: async () => "n" });
    expect(declined.code).toBe(1);
    expect(calls()).toEqual([]);

    const accepted = await setup([], { interactive: true, ask: async () => "" });
    expect(accepted.code, accepted.text).toBe(0);
    expect(calls()).toHaveLength(5);
  });

  it("--agent restricts the run to the named agents", async () => {
    const { code, text } = await setup(["--yes", "--agent", "cursor"]);
    expect(code, text).toBe(0);
    expect(calls()).toEqual([]);
    expect(json(".cursor", "mcp.json").mcpServers.botnote.url).toBe(`${LOCAL}/mcp`);
    expect(text).not.toContain("Claude Code");
  });

  it("--check reports each agent and exits non-zero until everything is installed", async () => {
    const before = snapshot();
    const fresh = await setup(["--check"]);
    expect(fresh.code).toBe(1);
    expect(fresh.text).toContain("Claude Code: not installed");
    expect(fresh.text).toContain("Codex: not installed");
    expect(fresh.text).toContain("Cursor: not installed");
    expect(snapshot()).toEqual(before);
    expect(calls()).toEqual([]);

    await setup(["--yes"]);
    const done = await setup(["--check"]);
    expect(done.code, done.text).toBe(0);
    expect(done.text).toContain("Claude Code: installed");
    expect(done.text).toContain("Codex: installed");
    expect(done.text).toContain("Cursor: installed");

    const newerCli = await setup(["--check"], { version: "0.6.0" });
    expect(newerCli.code).toBe(1);
    expect(newerCli.text).toContain("Claude Code: outdated");
    expect(newerCli.text).toContain(`plugin botnote@botnote ${CLI_VERSION}`);
    expect(newerCli.text).toContain("Codex: outdated");
    expect(newerCli.text).toContain("Cursor: installed");

    const elsewhere = await setup(["--check", "--url", "http://127.0.0.1:9999"]);
    expect(elsewhere.code).toBe(1);
    expect(elsewhere.text).toContain(`MCP server points at ${LOCAL}/mcp, expected http://127.0.0.1:9999/mcp`);
  });

  it("--remove undoes what setup wrote and nothing else", async () => {
    await setup(["--yes"]);
    const callsBefore = calls().length;
    const { code, text } = await setup(["--remove", "--yes"]);
    expect(code, text).toBe(0);
    expect(calls().slice(callsBefore)).toEqual([
      "claude mcp remove botnote --scope user",
      "claude plugin uninstall botnote@botnote",
      "claude plugin marketplace remove botnote",
      "codex plugin remove botnote@botnote-plugins",
      "codex plugin marketplace remove botnote-plugins"
    ]);
    expect(json(".cursor", "mcp.json")).toEqual({ mcpServers: { other: { url: "https://other.example/mcp" } } });
    const toml = readFileSync(file(".codex", "config.toml"), "utf8");
    expect(toml).not.toContain("mcp_servers.botnote");
    expect(toml).toContain("[mcp_servers.other]");
    expect(toml).toContain('model = "gpt-5"');
    expect(existsSync(file(".config", "botnote", "setup.json"))).toBe(false);

    const again = await setup(["--remove", "--yes"]);
    expect(again.code).toBe(0);
    expect(again.text).toContain("Nothing to remove");
    expect((await setup(["--check"])).code).toBe(1);
  });

  it("updates an outdated plugin instead of installing a second copy", async () => {
    await setup(["--yes"]);
    const callsBefore = calls().length;
    const env = { ...box.env, FAKE_PLUGIN_VERSION: "0.6.0" };
    const { code, text } = await setup(["--yes"], { version: "0.6.0", env });
    expect(code, text).toBe(0);
    expect(calls().slice(callsBefore)).toEqual([
      "claude plugin marketplace update botnote",
      "claude plugin update botnote@botnote",
      "codex plugin marketplace upgrade botnote-plugins",
      "codex plugin remove botnote@botnote-plugins",
      "codex plugin add botnote@botnote-plugins"
    ]);
    expect((await setup(["--check"], { version: "0.6.0", env })).code).toBe(0);
  });

  it("reports a failed client command, exits non-zero and retries only that on the next run", async () => {
    const failing = await setup(["--yes"], { env: { ...box.env, FAKE_FAIL: "plugin add" } });
    expect(failing.code).toBe(1);
    expect(failing.text).toContain("FAILED  codex plugin add botnote@botnote-plugins");
    expect(failing.text).toContain("simulated failure");
    const callsBefore = calls().length;
    const retry = await setup(["--yes"]);
    expect(retry.code, retry.text).toBe(0);
    expect(calls().slice(callsBefore)).toEqual(["codex plugin add botnote@botnote-plugins"]);
    expect(tomlString(tomlTable(readFileSync(file(".codex", "config.toml"), "utf8"), "mcp_servers.botnote")!, "url")).toBe(
      `${LOCAL}/mcp`
    );
  });
});

describe("botnote setup next to an existing install", () => {
  it("leaves a plugin that is already installed alone and does not remove it later", async () => {
    mkdirSync(file(".claude", "plugins"), { recursive: true });
    writeFileSync(
      file(".claude", "plugins", "installed_plugins.json"),
      JSON.stringify({ version: 2, plugins: { "botnote@botnote": [{ scope: "user", version: CLI_VERSION }] } })
    );
    mkdirSync(file(".claude", "skills", "today"), { recursive: true });
    writeFileSync(file(".claude", "skills", "today", "SKILL.md"), "Show today's botnote tasks");
    const before = snapshot();

    const { code, text } = await setup(["--yes", "--agent", "claude-code"]);
    expect(code, text).toBe(0);
    expect(text).toContain(`plugin botnote@botnote ${CLI_VERSION} is already installed; left as is.`);
    expect(text).toContain("separate copies of botnote skills (today)");
    // The plugin's own server stays off until it is given an address, so setup still registers one.
    expect(calls()).toEqual([`claude mcp add --transport http --scope user botnote ${LOCAL}/mcp`]);

    const removed = await setup(["--remove", "--yes"]);
    expect(removed.text).toContain("plugin botnote@botnote was installed before setup ran; left in place.");
    expect(calls().slice(1)).toEqual(["claude mcp remove botnote --scope user"]);
    expect(json(".claude", "plugins", "installed_plugins.json").plugins["botnote@botnote"]).toBeDefined();
  });

  it("points out a Claude Code plugin whose own address is spelled differently from the registered server", async () => {
    mkdirSync(file(".claude", "plugins"), { recursive: true });
    writeFileSync(
      file(".claude", "plugins", "installed_plugins.json"),
      JSON.stringify({ version: 2, plugins: { "botnote@botnote": [{ scope: "user", version: CLI_VERSION }] } })
    );
    const giveAddress = (address: string) =>
      writeFileSync(
        file(".claude", "settings.json"),
        JSON.stringify({ pluginConfigs: { "botnote@botnote": { options: { instance_url: address } } } })
      );
    const NOTE = `the plugin's own connection is set to http://localhost:4280, and the registered MCP server is ${LOCAL}.`;

    giveAddress("http://localhost:4280");
    const { code, text } = await setup(["--yes", "--agent", "claude-code"]);
    expect(code, text).toBe(0);
    expect(text).toContain(NOTE);
    expect(text).toContain(`run /plugin configure botnote@botnote in Claude Code and enter ${LOCAL}`);
    expect(calls()).toEqual([`claude mcp add --transport http --scope user botnote ${LOCAL}/mcp`]);

    const check = await setup(["--check", "--agent", "claude-code"]);
    expect(check.code, check.text).toBe(0);
    expect(check.text).toContain(NOTE);

    const removed = await setup(["--remove", "--yes"]);
    expect(removed.text).toContain(
      "plugin botnote@botnote was installed before setup ran; left in place. It still connects to http://localhost:4280 on its own."
    );

    giveAddress(LOCAL);
    const same = await setup(["--yes", "--agent", "claude-code"]);
    expect(same.code, same.text).toBe(0);
    expect(same.text).not.toContain("the plugin's own connection");

    // Claude Code tells two servers apart by host, port and path, not by letter case.
    const report = async () => (await setup(["--check", "--agent", "claude-code"])).text;
    giveAddress("HTTP://127.0.0.1:4280");
    expect(await report()).not.toContain("the plugin's own connection");
    for (const other of [`${LOCAL}/`, "http://127.0.0.1:4281", "127.0.0.1:4280"]) {
      giveAddress(other);
      expect(await report(), other).toContain(`the plugin's own connection is set to ${other},`);
    }
  });

  it("writes the Codex entry itself for an instance that needs no token, keeping the rest of the file", async () => {
    mkdirSync(file(".codex"), { recursive: true });
    writeFileSync(file(".codex", "config.toml"), 'model = "gpt-5"\n');
    const { code, text } = await setup(["--yes", "--agent", "codex"]);
    expect(code, text).toBe(0);
    expect(calls().some((c) => c.startsWith("codex mcp"))).toBe(false);
    const toml = readFileSync(file(".codex", "config.toml"), "utf8");
    expect(toml).toContain('model = "gpt-5"');
    expect(tomlTable(toml, "mcp_servers.botnote")).not.toContain("http_headers");
    expect(tomlString(tomlTable(toml, "mcp_servers.botnote")!, "url")).toBe(`${LOCAL}/mcp`);

    const removed = await setup(["--remove", "--yes"]);
    expect(removed.code, removed.text).toBe(0);
    expect(readFileSync(file(".codex", "config.toml"), "utf8")).not.toContain("mcp_servers.botnote");
  });

  it("does not add a second MCP entry when the Cursor plugin is installed, and drops its own earlier one", async () => {
    mkdirSync(file(".cursor"), { recursive: true });
    await setup(["--yes", "--agent", "cursor"]);
    expect(json(".cursor", "mcp.json").mcpServers.botnote).toBeDefined();

    const pluginDir = file(".cursor", "plugins", "cache", "botnote-plugins", "botnote", CLI_VERSION, ".cursor-plugin");
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(path.join(pluginDir, "plugin.json"), JSON.stringify({ name: "botnote", version: CLI_VERSION }));

    const check = await setup(["--check", "--agent", "cursor"]);
    expect(check.code).toBe(1);
    expect(check.text).toContain("Cursor: outdated");

    const { code, text } = await setup(["--yes", "--agent", "cursor"]);
    expect(code, text).toBe(0);
    expect(json(".cursor", "mcp.json").mcpServers.botnote).toBeUndefined();

    const before = snapshot();
    const again = await setup(["--yes", "--agent", "cursor"]);
    expect(again.code).toBe(0);
    expect(snapshot()).toEqual(before);
    expect((await setup(["--check", "--agent", "cursor"])).code).toBe(0);
  });

  it("keeps a Codex MCP entry that reads its token from the environment", async () => {
    box.env.BOTNOTE_TOKEN = TOKEN;
    box.env.BOTNOTE_URL = REMOTE;
    mkdirSync(file(".codex"), { recursive: true });
    const existing = `[mcp_servers.botnote]\nurl = "${REMOTE}/mcp"\nbearer_token_env_var = "BOTNOTE_TOKEN"\n`;
    writeFileSync(file(".codex", "config.toml"), existing);
    const { code, text } = await setup(["--yes", "--agent", "codex", "--url", REMOTE], { fetch: daemon("remote") });
    expect(code, text).toBe(0);
    expect(text).toContain("reads its token from $BOTNOTE_TOKEN; left as is");
    expect(readFileSync(file(".codex", "config.toml"), "utf8")).toContain(existing);
    expect(readFileSync(file(".codex", "config.toml"), "utf8")).not.toContain(TOKEN);
  });

  it("keeps a Claude Code MCP entry that gets its token from a helper command", async () => {
    box.env.BOTNOTE_TOKEN = TOKEN;
    box.env.BOTNOTE_URL = REMOTE;
    const existing = { type: "http", url: `${REMOTE}/mcp`, headersHelper: "/usr/local/bin/botnote-headers" };
    writeFileSync(file(".claude.json"), JSON.stringify({ numStartups: 3, mcpServers: { botnote: existing } }));
    const remote = { fetch: daemon("remote") };
    const { code, text } = await setup(["--yes", "--agent", "claude-code", "--url", REMOTE], remote);
    expect(code, text).toBe(0);
    expect(text).toContain("gets its headers from a helper command; left as is");
    expect(calls().filter((c) => c.startsWith("claude mcp"))).toEqual([]);
    expect(json(".claude.json")).toEqual({ numStartups: 3, mcpServers: { botnote: existing } });
    expect((await setup(["--check", "--agent", "claude-code", "--url", REMOTE], remote)).code).toBe(0);

    const removed = await setup(["--remove", "--yes", "--agent", "claude-code"]);
    expect(removed.code, removed.text).toBe(0);
    expect(json(".claude.json").mcpServers.botnote).toEqual(existing);
  });

  it("never replaces a config file it cannot parse", async () => {
    mkdirSync(file(".cursor"), { recursive: true });
    writeFileSync(file(".cursor", "mcp.json"), "{ not json");
    const { code, text } = await setup(["--yes", "--agent", "cursor"]);
    expect(code).toBe(1);
    expect(text).toContain("is not valid JSON");
    expect(readFileSync(file(".cursor", "mcp.json"), "utf8")).toBe("{ not json");
  });

  it("replaces a Claude Code MCP server that points at another daemon", async () => {
    writeFileSync(
      file(".claude.json"),
      JSON.stringify({ numStartups: 3, mcpServers: { botnote: { type: "http", url: "http://127.0.0.1:9999/mcp" } } })
    );
    const { code, text } = await setup(["--yes", "--agent", "claude-code"]);
    expect(code, text).toBe(0);
    expect(calls().slice(-2)).toEqual([
      "claude mcp remove botnote --scope user",
      `claude mcp add --transport http --scope user botnote ${LOCAL}/mcp`
    ]);
    expect(json(".claude.json")).toEqual({ numStartups: 3, mcpServers: { botnote: { type: "http", url: `${LOCAL}/mcp` } } });
  });

  it("says so when the client command is missing instead of installing by hand", async () => {
    rmSync(path.dirname(box.home), { recursive: true, force: true });
    box = makeSandbox([]);
    mkdirSync(file(".claude"));
    mkdirSync(file(".codex"));
    const { code, text } = await setup(["--yes"]);
    expect(code).toBe(1);
    expect(text).toContain("Found Claude Code (~/.claude exists)");
    expect(text).toContain("the claude command is not on PATH");
    expect(text).toContain(`claude mcp add --transport http --scope user botnote ${LOCAL}/mcp`);
    expect(text).toContain("the codex command is not on PATH");
    expect(tomlString(tomlTable(readFileSync(file(".codex", "config.toml"), "utf8"), "mcp_servers.botnote")!, "url")).toBe(
      `${LOCAL}/mcp`
    );
  });

  it("finds nothing on a machine without agents and prints the generic alternative", async () => {
    rmSync(path.dirname(box.home), { recursive: true, force: true });
    box = makeSandbox([]);
    const { code, text } = await setup(["--yes"]);
    expect(code).toBe(1);
    expect(text).toContain("No supported agent found");
    expect(text).toContain("npx add-mcp");
    expect(readdirSync(box.home)).toEqual([]);
  });
});

describe("botnote setup against a remote daemon", () => {
  beforeEach(() => {
    mkdirSync(file(".cursor"), { recursive: true });
  });

  function saveLogin(token = TOKEN, baseUrl = REMOTE): void {
    mkdirSync(file(".config", "botnote"), { recursive: true });
    writeFileSync(file(".config", "botnote", "config.json"), JSON.stringify({ baseUrl, token }));
  }

  it("fails with a clear message when no token is saved and nobody can be asked", async () => {
    const before = snapshot();
    const { code, text } = await setup(["--yes", "--url", REMOTE], { fetch: daemon("remote") });
    expect(code).toBe(1);
    expect(text).toContain(`${REMOTE} needs an API token and none is saved for it.`);
    expect(text).toContain("botnote login");
    expect(calls()).toEqual([]);
    expect(snapshot()).toEqual(before);
  });

  it("uses the token saved by botnote login and never prints or passes it on a command line", async () => {
    saveLogin();
    const { code, text } = await setup(["--yes"], { fetch: daemon("remote") });
    expect(code, text).toBe(0);
    expect(text).toContain(`Daemon ${REMOTE}: reachable, token from ~/.config/botnote/config.json`);
    expect(text).not.toContain(TOKEN);
    expect(calls().join("\n")).not.toContain(TOKEN);
    expect(calls()).toContain("claude mcp add-json botnote - --scope user");
    expect(calls().some((c) => c.startsWith("codex mcp add"))).toBe(false);

    expect(json(".claude.json").mcpServers.botnote).toEqual({
      type: "http",
      url: `${REMOTE}/mcp`,
      headers: { Authorization: `Bearer ${TOKEN}` }
    });

    const toml = readFileSync(file(".codex", "config.toml"), "utf8");
    expect(tomlString(tomlTable(toml, "mcp_servers.botnote")!, "url")).toBe(`${REMOTE}/mcp`);
    expect(toml).toContain(`http_headers = { Authorization = "Bearer ${TOKEN}" }`);
    expect(statSync(file(".codex", "config.toml")).mode & 0o777).toBe(0o600);
    expect(json(".cursor", "mcp.json").mcpServers.botnote).toEqual({
      url: `${REMOTE}/mcp`,
      headers: { Authorization: `Bearer ${TOKEN}` }
    });
    expect(statSync(file(".cursor", "mcp.json")).mode & 0o777).toBe(0o600);
    expect(readFileSync(file(".config", "botnote", "setup.json"), "utf8")).not.toContain(TOKEN);
    expect(text).toContain(`npx add-mcp ${REMOTE}/mcp --header 'Authorization: Bearer \${BOTNOTE_TOKEN}'`);

    const before = snapshot();
    const callsBefore = calls();
    const second = await setup(["--yes"], { fetch: daemon("remote") });
    expect(second.code, second.text).toBe(0);
    expect(calls()).toEqual(callsBefore);
    expect(snapshot()).toEqual(before);
    expect((await setup(["--check"])).code).toBe(0);
  });

  it("explains what to do when Claude Code refuses the token on stdin", async () => {
    saveLogin();
    const { code, text } = await setup(["--yes", "--agent", "claude-code"], {
      fetch: daemon("remote"),
      env: { ...box.env, FAKE_FAIL: "mcp add-json" }
    });
    expect(code).toBe(1);
    expect(text).toContain("run setup from a plain terminal");
    expect(text).not.toContain(TOKEN);
    expect(existsSync(file(".claude.json"))).toBe(false);
  });

  it("stops inside a Claude Code session before asking anyone to approve a token", async () => {
    const env = { ...box.env, CLAUDE_CODE_CHILD_SESSION: "1" };
    const before = snapshot();
    const seen: string[] = [];
    const fresh = await setup(["--yes", "--url", REMOTE], { fetch: daemon("remote", seen), env });
    expect(fresh.code).toBe(1);
    expect(fresh.text).toContain("in a regular terminal");
    expect(fresh.text).toContain(`npx botnote setup --url ${REMOTE}`);
    expect(seen.some((call) => call.includes("/v1/auth/device"))).toBe(false);
    expect(calls()).toEqual([]);
    expect(snapshot()).toEqual(before);

    saveLogin();
    const saved = await setup(["--yes"], { fetch: daemon("remote"), env });
    expect(saved.code).toBe(1);
    expect(calls()).toEqual([]);
  });

  it("still runs inside a Claude Code session when Claude Code is connected or not involved", async () => {
    const env = { ...box.env, CLAUDE_CODE_CHILD_SESSION: "1" };
    saveLogin();
    const others = await setup(["--yes", "--agent", "codex"], { fetch: daemon("remote"), env });
    expect(others.code, others.text).toBe(0);
    expect((await setup(["--yes"], { fetch: daemon("remote") })).code).toBe(0);
    const again = await setup(["--yes"], { fetch: daemon("remote"), env });
    expect(again.code, again.text).toBe(0);
    expect(again.text).toContain("Everything is already set up");
  });

  it("asks for --yes before it asks for an approval nobody could follow up on", async () => {
    const seen: string[] = [];
    const { code, text } = await setup(["--url", REMOTE], { fetch: daemon("remote", seen) });
    expect(code).toBe(1);
    expect(text).toContain("pass --yes");
    expect(seen.some((call) => call.includes("/v1/auth/device"))).toBe(false);
  });

  it("does not offer a token saved for another instance", async () => {
    saveLogin(TOKEN, "https://another.example.test");
    const seen: string[] = [];
    const { code, text } = await setup(["--yes", "--url", REMOTE], { fetch: daemon("remote", seen) });
    expect(code).toBe(1);
    expect(text).toContain("needs an API token");
    expect(calls()).toEqual([]);
  });

  it("prompts for the token on a terminal, hides it, and saves it like botnote login", async () => {
    const questions: Array<{ q: string; hidden?: boolean }> = [];
    const { code, text } = await setup(["--yes", "--url", REMOTE, "--agent", "cursor"], {
      fetch: daemon("remote"),
      interactive: true,
      ask: async (q, opts) => {
        questions.push({ q, hidden: opts?.hidden });
        return ` ${TOKEN}\n`;
      }
    });
    expect(code, text).toBe(0);
    expect(questions).toEqual([{ q: "Token (bn_..., input hidden): ", hidden: true }]);
    expect(text).not.toContain(TOKEN);
    expect(json(".config", "botnote", "config.json")).toEqual({ baseUrl: REMOTE, token: TOKEN });
    expect(statSync(file(".config", "botnote", "config.json")).mode & 0o777).toBe(0o600);
    expect(json(".cursor", "mcp.json").mcpServers.botnote.headers.Authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("rejects a pasted token the daemon does not accept and saves nothing", async () => {
    const before = snapshot();
    const wrong = `bn_${"0".repeat(48)}`;
    const { code, text } = await setup(["--yes", "--url", REMOTE], {
      fetch: daemon("remote"),
      interactive: true,
      ask: async () => wrong
    });
    expect(code).toBe(1);
    expect(text).toContain("rejected that token");
    expect(text).not.toContain(wrong);
    expect(snapshot()).toEqual(before);
  });

  it("refuses to write the token into a file inside a git repository", async () => {
    saveLogin();
    mkdirSync(file(".cursor", ".git"));
    const { code, text } = await setup(["--yes", "--agent", "cursor"], { fetch: daemon("remote") });
    expect(code).toBe(1);
    expect(text).toContain("is inside a git repository");
    expect(existsSync(file(".cursor", "mcp.json"))).toBe(false);
  });

  it("stops before touching anything when the daemon is unreachable", async () => {
    const before = snapshot();
    const { code, text } = await setup(["--yes", "--url", REMOTE], {
      fetch: (async () => {
        throw new TypeError("fetch failed");
      }) as typeof fetch
    });
    expect(code).toBe(1);
    expect(text).toContain(`cannot reach botnote at ${REMOTE}`);
    expect(snapshot()).toEqual(before);
  });
});

describe("botnote setup approved in the browser", () => {
  beforeEach(() => {
    mkdirSync(file(".cursor"), { recursive: true });
  });

  /** A remote daemon that also speaks the device flow, answering polls from `script`. */
  function deviceDaemon(script: Array<[number, unknown]>, seen: Array<{ url: string; body: any }> = []): typeof fetch {
    const base = daemon("remote");
    return (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "POST") seen.push({ url, body: JSON.parse(String(init.body)) });
      if (url.endsWith("/v1/auth/device")) {
        return Response.json({
          deviceCode: "bnd_secret-device-code",
          userCode: "BCDF-GHJK",
          verificationUri: `${REMOTE}/device`,
          verificationUriComplete: `${REMOTE}/device?code=BCDF-GHJK`,
          expiresIn: 600,
          interval: 5
        });
      }
      if (url.endsWith("/v1/auth/device/token")) {
        const [status, body] = script.shift() ?? [400, { error: "authorization_pending" }];
        return Response.json(body, { status });
      }
      return base(input, init);
    }) as typeof fetch;
  }

  it("shows the link and code, waits at the daemon's pace, and stores the token like a pasted one", async () => {
    const seen: Array<{ url: string; body: any }> = [];
    const sleeps: number[] = [];
    const { code, text } = await setup(["--yes", "--url", REMOTE, "--agent", "cursor"], {
      fetch: deviceDaemon(
        [
          [400, { error: "authorization_pending" }],
          [400, { error: "slow_down" }],
          [400, { error: "authorization_pending" }],
          [200, { token: TOKEN, name: "my laptop" }]
        ],
        seen
      ),
      sleep: async (ms) => {
        sleeps.push(ms);
      }
    });
    expect(code, text).toBe(0);
    expect(text).toContain(`${REMOTE}/device?code=BCDF-GHJK`);
    expect(text).toContain("Code BCDF-GHJK, valid for 10 minutes");
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain("bnd_secret-device-code");
    expect(seen[0]).toEqual({
      url: `${REMOTE}/v1/auth/device`,
      body: { clientName: "botnote CLI", hostname: "test-host" }
    });
    expect(seen.slice(1).every((c) => c.body.deviceCode === "bnd_secret-device-code")).toBe(true);
    expect(sleeps).toEqual([5000, 5000, 10000, 10000]);
    expect(json(".config", "botnote", "config.json")).toEqual({ baseUrl: REMOTE, token: TOKEN });
    expect(json(".cursor", "mcp.json").mcpServers.botnote.headers.Authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("stops without changing anything when the request is denied or expires", async () => {
    const before = snapshot();
    const denied = await setup(["--yes", "--url", REMOTE], {
      fetch: deviceDaemon([[400, { error: "access_denied" }]])
    });
    expect(denied.code).toBe(1);
    expect(denied.text).toContain("denied in the browser");

    const expired = await setup(["--yes", "--url", REMOTE], {
      fetch: deviceDaemon([[400, { error: "expired_token" }]])
    });
    expect(expired.code).toBe(1);
    expect(expired.text).toContain("expired before it was approved");

    let polls = 0;
    const never = await setup(["--yes", "--url", REMOTE], {
      fetch: deviceDaemon([]),
      sleep: async () => {
        polls++;
      }
    });
    expect(never.code).toBe(1);
    expect(never.text).toContain("expired before it was approved");
    expect(polls).toBe(120);
    expect(calls()).toEqual([]);
    expect(snapshot()).toEqual(before);
  });

  it("sends the person to create the owner account first, then goes on by itself", async () => {
    let asked = 0;
    const fresh = (async (input: string | URL | Request, init?: RequestInit) =>
      String(input).endsWith("/v1/auth/status")
        ? Response.json({ setupRequired: ++asked < 4 })
        : deviceDaemon([[200, { token: TOKEN }]])(input, init)) as typeof fetch;
    const { code, text } = await setup(["--yes", "--url", REMOTE, "--agent", "cursor"], {
      fetch: fresh,
      sleep: async () => {}
    });
    expect(code, text).toBe(0);
    expect(text).toContain(`${REMOTE}/login`);
    expect(text.indexOf("Account created.")).toBeLessThan(text.indexOf("Approve this machine"));
    expect(asked).toBe(4);
  });

  it("changes nothing when nobody creates the account", async () => {
    const before = snapshot();
    const { code, text } = await setup(["--yes", "--url", REMOTE], {
      fetch: (async (input: string | URL | Request, init?: RequestInit) =>
        String(input).endsWith("/v1/auth/status")
          ? Response.json({ setupRequired: true })
          : daemon("remote")(input, init)) as typeof fetch,
      sleep: async () => {}
    });
    expect(code).toBe(1);
    expect(text).toContain("No account was created in time");
    expect(snapshot()).toEqual(before);
  });

  it("falls back to a pasted token when the daemon has no accounts to approve with", async () => {
    const noAccounts = (async (input: string | URL | Request, init?: RequestInit) =>
      String(input).endsWith("/v1/auth/device")
        ? Response.json({ error: "device_auth_unavailable" }, { status: 400 })
        : daemon("remote")(input, init)) as typeof fetch;

    const unattended = await setup(["--yes", "--url", REMOTE], { fetch: noAccounts });
    expect(unattended.code).toBe(1);
    expect(unattended.text).toContain("--token-stdin");

    const pasted = await setup(["--yes", "--url", REMOTE, "--agent", "cursor"], {
      fetch: noAccounts,
      interactive: true,
      ask: async () => TOKEN
    });
    expect(pasted.code, pasted.text).toBe(0);
    expect(json(".config", "botnote", "config.json").token).toBe(TOKEN);
  });

  it("takes a token from stdin with --token-stdin and checks it before saving", async () => {
    const before = snapshot();
    const wrong = await setup(["--yes", "--url", REMOTE, "--agent", "cursor", "--token-stdin"], {
      fetch: daemon("remote"),
      readStdin: () => `bn_${"0".repeat(48)}\n`
    });
    expect(wrong.code).toBe(1);
    expect(wrong.text).toContain("rejected that token");
    expect(snapshot()).toEqual(before);

    const { code, text } = await setup(["--yes", "--url", REMOTE, "--agent", "cursor", "--token-stdin"], {
      fetch: daemon("remote"),
      readStdin: () => `${TOKEN}\n`
    });
    expect(code, text).toBe(0);
    expect(text).not.toContain(TOKEN);
    expect(json(".config", "botnote", "config.json")).toEqual({ baseUrl: REMOTE, token: TOKEN });
    expect(json(".cursor", "mcp.json").mcpServers.botnote.headers.Authorization).toBe(`Bearer ${TOKEN}`);
  });
});

describe("setup helpers", () => {
  it("edits one TOML table and leaves the rest of the file byte for byte", () => {
    const original = [
      "# my codex config",
      'model = "gpt-5"',
      "",
      "[mcp_servers.botnote]",
      'url = "https://old.example/mcp"',
      "",
      "[mcp_servers.botnote.http_headers]",
      'Authorization = "Bearer old"',
      "",
      "[mcp_servers.other] # keep",
      'command = "x"',
      ""
    ].join("\n");
    expect(tomlTable(original, "mcp_servers.botnote")).toContain("Bearer old");
    const removed = removeTomlTable(original, "mcp_servers.botnote");
    expect(removed).toBe('# my codex config\nmodel = "gpt-5"\n\n[mcp_servers.other] # keep\ncommand = "x"\n');
    const replaced = setTomlTable(original, "mcp_servers.botnote", '[mcp_servers.botnote]\nurl = "https://new.example/mcp"');
    expect(replaced).toBe(`${removed}\n[mcp_servers.botnote]\nurl = "https://new.example/mcp"\n`);
    expect(setTomlTable(replaced, "mcp_servers.botnote", '[mcp_servers.botnote]\nurl = "https://new.example/mcp"')).toBe(replaced);
    expect(removeTomlTable(removed, "mcp_servers.botnote")).toBe(removed);
  });

  it("rejects options it does not know with the usage line", async () => {
    const { code, text } = await setup(["--agent", "emacs"]);
    expect(code).toBe(2);
    expect(text).toContain('unknown agent "emacs"');
    expect((await setup(["--frobnicate"])).code).toBe(2);
  });
});

describe("botnote setup through the CLI entry point", () => {
  it("is dispatched by `botnote setup` and listed in the usage text", async () => {
    const cli = (...args: string[]) =>
      new Promise<{ status: number; stdout: string }>((resolve) => {
        execFile(
          process.execPath,
          [path.join(ROOT, "node_modules/tsx/dist/cli.mjs"), path.join(ROOT, "packages/cli/src/bin.ts"), ...args],
          { env: box.env },
          (error, stdout) => resolve({ status: typeof error?.code === "number" ? error.code : error ? 1 : 0, stdout })
        );
      });
    const check = await cli("setup", "--check");
    expect(check.stdout).toContain("Claude Code: not installed");
    expect(check.status).toBe(1);
    expect((await cli("help")).stdout).toContain("botnote setup [--url URL]");
  });
});

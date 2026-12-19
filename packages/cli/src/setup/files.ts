import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import path from "node:path";

export type JsonObject = Record<string, unknown>;

export function isObject(v: unknown): v is JsonObject {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function homeDir(env: NodeJS.ProcessEnv): string {
  const home = env.HOME ?? env.USERPROFILE;
  if (!home) throw new Error("HOME is not set; cannot locate agent configuration.");
  return home;
}

export function botnoteConfigDir(env: NodeJS.ProcessEnv): string {
  return env.XDG_CONFIG_HOME
    ? path.join(env.XDG_CONFIG_HOME, "botnote")
    : path.join(homeDir(env), ".config", "botnote");
}

export function tildePath(p: string, env: NodeJS.ProcessEnv): string {
  const home = env.HOME ?? env.USERPROFILE;
  return home && (p === home || p.startsWith(home + path.sep)) ? `~${p.slice(home.length)}` : p;
}

export function which(cmd: string, env: NodeJS.ProcessEnv): string | null {
  const exts = process.platform === "win32" ? (env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";") : [""];
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, cmd + ext);
      try {
        if (statSync(candidate).isFile()) return candidate;
      } catch {
        // not in this directory
      }
    }
  }
  return null;
}

export function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export function readText(p: string): string | null {
  try {
    return readFileSync(p, "utf8");
  } catch {
    return null;
  }
}

/** null when the file is absent. Throws on a file that exists but does not
 *  parse, so a caller never replaces content it could not read. */
export function readJsonObject(p: string): JsonObject | null {
  const text = readText(p);
  if (text === null) return null;
  if (!text.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${p} is not valid JSON; fix or remove it, then run setup again.`);
  }
  if (!isObject(parsed)) throw new Error(`${p} does not hold a JSON object.`);
  return parsed;
}

/** For files setup only reads to learn the client's state: unreadable means unknown. */
export function readJsonLenient(p: string): JsonObject | null {
  try {
    return readJsonObject(p);
  } catch {
    return null;
  }
}

export function insideGitRepo(file: string): boolean {
  let dir = path.resolve(path.dirname(file));
  for (;;) {
    if (existsSync(path.join(dir, ".git"))) return true;
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

export interface WriteOpts {
  /** The content carries a credential: refuse a git work tree and keep the file private. */
  secret?: boolean;
}

/** Replaces a file, leaving the previous content next to it as `<file>.bak`. */
export function writeWithBackup(file: string, content: string, opts: WriteOpts = {}): void {
  if (opts.secret && insideGitRepo(file)) {
    throw new Error(
      `${file} is inside a git repository; setup does not write a token there. Add the token to that client by hand.`
    );
  }
  mkdirSync(path.dirname(file), { recursive: true });
  let mode = opts.secret ? 0o600 : 0o644;
  if (existsSync(file)) {
    const previous = statSync(file).mode & 0o777;
    mode = opts.secret ? previous & 0o700 : previous;
    copyFileSync(file, `${file}.bak`);
    chmodSync(`${file}.bak`, previous & (opts.secret ? 0o700 : 0o777));
  }
  writeFileSync(file, content, { mode });
  chmodSync(file, mode);
}

export function writeJsonWithBackup(file: string, value: JsonObject, opts: WriteOpts = {}): void {
  writeWithBackup(file, `${JSON.stringify(value, null, 2)}\n`, opts);
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Numeric dotted comparison; a pre-release suffix is ignored. */
export function compareVersions(a: string, b: string): number {
  const parts = (v: string) => v.split("-")[0]!.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pa = parts(a);
  const pb = parts(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

// ----- TOML tables, edited as text -----
// config.toml belongs to Codex and to the user. Rewriting it through a parser
// would drop comments and ordering, so setup only ever touches the lines of
// its own table.

function tableRange(lines: string[], header: string): { start: number; end: number } | null {
  const isOwn = (line: string) => {
    const t = line.trim();
    return t === `[${header}]` || t.startsWith(`[${header}.`);
  };
  const start = lines.findIndex((l) => l.trim() === `[${header}]`);
  if (start < 0) return null;
  let end = start + 1;
  while (end < lines.length) {
    const t = lines[end]!.trim();
    if (t.startsWith("[") && !isOwn(lines[end]!)) break;
    end++;
  }
  while (end > start + 1 && lines[end - 1]!.trim() === "") end--;
  return { start, end };
}

export function tomlTable(text: string, header: string): string | null {
  const lines = text.split("\n");
  const range = tableRange(lines, header);
  return range ? lines.slice(range.start, range.end).join("\n") : null;
}

export function removeTomlTable(text: string, header: string): string {
  const lines = text.split("\n");
  const range = tableRange(lines, header);
  if (!range) return text;
  let end = range.end;
  while (end < lines.length && lines[end]!.trim() === "") end++;
  lines.splice(range.start, end - range.start);
  return lines.join("\n");
}

export function setTomlTable(text: string, header: string, block: string): string {
  const base = removeTomlTable(text, header).replace(/\s+$/, "");
  return `${base ? `${base}\n\n` : ""}${block.trim()}\n`;
}

export function tomlString(text: string, key: string): string | null {
  const m = new RegExp(`^\\s*${key}\\s*=\\s*"((?:[^"\\\\]|\\\\.)*)"`, "m").exec(text);
  return m ? m[1]!.replace(/\\(["\\])/g, "$1") : null;
}

export function tomlQuote(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

// ----- what setup wrote, so --remove undoes only that -----

export interface AgentRecord {
  /** setup installed the plugin (it was not there before). */
  plugin?: boolean;
  /** setup registered the marketplace. */
  marketplace?: boolean;
  /** setup wrote the MCP server entry. */
  mcp?: boolean;
  /** Daemon URL the agent was pointed at. */
  url?: string;
  /** sha256 of the token handed to the agent, to notice a rotated token without storing it twice. */
  tokenHash?: string;
}

export type SetupRecords = Record<string, AgentRecord>;

function recordsPath(env: NodeJS.ProcessEnv): string {
  return path.join(botnoteConfigDir(env), "setup.json");
}

export function readRecords(env: NodeJS.ProcessEnv): SetupRecords {
  const raw = readJsonLenient(recordsPath(env));
  const agents = raw?.agents;
  return isObject(agents) ? (structuredClone(agents) as SetupRecords) : {};
}

export function writeRecords(env: NodeJS.ProcessEnv, records: SetupRecords): void {
  const file = recordsPath(env);
  const kept = Object.fromEntries(Object.entries(records).filter(([, r]) => Object.keys(r).length > 0));
  if (Object.keys(kept).length === 0) {
    rmSync(file, { force: true });
    return;
  }
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ version: 1, agents: kept }, null, 2)}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
}

// ----- the CLI's own config, the file `botnote login` writes -----

export interface SavedConfig {
  baseUrl?: string;
  token?: string;
}

export function cliConfigPath(env: NodeJS.ProcessEnv): string {
  return path.join(botnoteConfigDir(env), "config.json");
}

export function readCliConfig(env: NodeJS.ProcessEnv): SavedConfig {
  const raw = readJsonLenient(cliConfigPath(env));
  return {
    baseUrl: typeof raw?.baseUrl === "string" ? raw.baseUrl : undefined,
    token: typeof raw?.token === "string" ? raw.token : undefined
  };
}

export function writeCliConfig(env: NodeJS.ProcessEnv, cfg: { baseUrl: string; token: string }): void {
  const file = cliConfigPath(env);
  if (insideGitRepo(file)) {
    throw new Error(`${file} is inside a git repository; setup does not save a token there.`);
  }
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  chmodSync(file, 0o600);
}

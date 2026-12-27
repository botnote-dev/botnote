#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { parseArgs, UsageError, type Args, type FlagSpec } from "./args.js";
import { DEFAULT_BASE_URL, envValue, sameBaseUrl, unreachableHint } from "./config.js";
import {
  colorEnabled,
  displayTitle,
  formatRows,
  isFinished,
  makePaint,
  parseStatus,
  statusWord,
  type Row
} from "./format.js";
import { runSetup } from "./setup/index.js";
import { VERSION } from "./version.js";

interface BotnoteConfig {
  baseUrl: string;
  token?: string;
}

function configDir(): string {
  const home = process.env.HOME ?? process.env.USERPROFILE ?? "";
  const xdg = process.env.XDG_CONFIG_HOME;
  return xdg ? path.join(xdg, "botnote") : path.join(home, ".config", "botnote");
}

function configPath(): string {
  return path.join(configDir(), "config.json");
}

function readConfig(): BotnoteConfig {
  const p = configPath();
  const envBaseUrl = envValue(process.env.BOTNOTE_URL);
  const envToken = envValue(process.env.BOTNOTE_TOKEN);
  let saved: Partial<BotnoteConfig> = {};
  if (existsSync(p)) {
    try {
      saved = JSON.parse(readFileSync(p, "utf8")) as Partial<BotnoteConfig>;
    } catch {
      // An unreadable config counts as no config.
    }
  }
  const baseUrl = envBaseUrl ?? saved.baseUrl ?? DEFAULT_BASE_URL;
  // BOTNOTE_URL can point somewhere other than the instance the saved token
  // was issued by; that host must not receive it.
  const savedToken =
    saved.token && sameBaseUrl(saved.baseUrl ?? DEFAULT_BASE_URL, baseUrl) ? saved.token : undefined;
  return { baseUrl, token: envToken ?? savedToken };
}

function writeConfig(cfg: BotnoteConfig): void {
  const dir = configDir();
  mkdirSync(dir, { recursive: true });
  const file = configPath();
  writeFileSync(file, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  // `mode` only applies to a file that did not exist yet.
  chmodSync(file, 0o600);
}

const VERBOSE =
  process.argv.includes("--verbose") || ["1", "true"].includes(process.env.BOTNOTE_DEBUG ?? "");

const paint = makePaint(colorEnabled(process.stdout, process.env));

function plainApiMessage(status: number, responseText: string): string {
  let body: { error?: unknown; message?: unknown; details?: unknown } = {};
  try {
    const parsed: unknown = JSON.parse(responseText);
    if (parsed && typeof parsed === "object") body = parsed;
  } catch {
    // Not JSON (a proxy's error page, say): the status code is all there is.
  }
  if (body.error === "validation_error" && Array.isArray(body.details) && body.details.length) {
    const details = (body.details as Array<{ path?: string; message?: string }>)
      .map((d) => [d.path?.replace(/^\//, ""), d.message].filter(Boolean).join(": "))
      .join("; ");
    return `the server did not accept the request: ${details}`;
  }
  if (typeof body.message === "string" && body.message.trim()) return body.message;
  // Routes answer either with a code (`not_found`) or with a sentence.
  if (typeof body.error === "string" && /\s/.test(body.error.trim())) return body.error;
  if (status === 404) return "not found";
  if (status === 403) return "you are not allowed to do that";
  if (status === 409) return "that conflicts with what the server already has";
  if (status === 429) return "too many requests; try again in a moment";
  if (status >= 500) return `the server failed (HTTP ${status}); run again with --verbose for details`;
  const code = typeof body.error === "string" ? `: ${body.error.replace(/_/g, " ")}` : "";
  return `the server refused the request (HTTP ${status}${code})`;
}

/** Carries the raw request for `--verbose`; the message itself is plain words. */
class ApiError extends Error {
  constructor(
    readonly method: string,
    readonly path: string,
    readonly status: number,
    readonly responseText: string,
    message = plainApiMessage(status, responseText)
  ) {
    super(message);
  }

  get raw(): string {
    return `${this.method} ${this.path} -> ${this.status}: ${this.responseText}`;
  }

  /** The same failure, said in terms of what the user typed. */
  as(message: string): ApiError {
    return new ApiError(this.method, this.path, this.status, this.responseText, message);
  }
}

function errorText(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return VERBOSE && err instanceof ApiError ? `${message}\n  ${err.raw}` : message;
}

async function apiFetch(
  method: string,
  path: string,
  init: { headers?: Record<string, string>; body?: RequestInit["body"]; allowNoAuth?: boolean } = {}
): Promise<Response> {
  const cfg = readConfig();
  const headers: Record<string, string> = { ...init.headers };
  if (cfg.token) headers.authorization = `Bearer ${cfg.token}`;
  let res: Response;
  try {
    // `duplex` is required by Node's fetch for streamed request bodies and is
    // not in the DOM RequestInit type.
    res = await fetch(`${cfg.baseUrl}${path}`, {
      method,
      headers,
      body: init.body,
      duplex: "half"
    } as RequestInit);
  } catch (err) {
    console.error(unreachableHint(cfg.baseUrl, err));
    process.exit(1);
  }
  if (res.status === 401 && !init.allowNoAuth) {
    console.error(
      "401 unauthorized — run `botnote login` and paste a token from Settings → API tokens."
    );
    process.exit(1);
  }
  if (!res.ok) {
    const text = await res.text();
    throw new ApiError(method, path, res.status, text);
  }
  return res;
}

async function callApi<T>(
  method: string,
  path: string,
  body?: unknown,
  opts: { allowNoAuth?: boolean } = {}
): Promise<T> {
  const res = await apiFetch(method, path, {
    // Fastify rejects a JSON content type that comes with no body.
    headers: body ? { "content-type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
    allowNoAuth: opts.allowNoAuth
  });
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

function usage(): string {
  return `botnote ${VERSION}

Usage:
  botnote login                            Save a token to ~/.config/botnote/config.json
  botnote logout                           Wipe the saved token
  botnote whoami                           Show the server, token, and member in use
  botnote setup [--url URL] [--agent claude-code|codex|cursor]... [--yes]
                                           Connect the coding agents on this machine to botnote
                                           (MCP, skills, hooks); --check reports, --remove undoes
                                           A remote daemon is approved in the browser, or takes
                                           a token on stdin with --token-stdin

  botnote serve                            Run the daemon (botnote-server on PATH, else npx botnote-server)

  botnote projects [--all] [--json]        List projects (--all includes archived ones)
  botnote project archive KEY|UUID         Archive a project
  botnote project restore KEY|UUID         Restore an archived project
  botnote today [--project KEY] [--json]   Show today + overdue tasks
  botnote tasks [--project KEY] [--status S] [--all] [--limit N] [--json]
                                           List unfinished tasks, newest first (default limit 50);
                                           --all includes done and cancelled ones
  botnote show ID [--worklog N] [--json]   Show a task or memory: fields, body, sub-tasks and
                                           the latest N worklog entries (default 5)
  botnote search "<query>" [--project KEY] [--limit 10] [--json]
                                           Search tasks, memories and worklog entries

  botnote task "<title>" --project KEY [--due YYYY-MM-DD] [--priority P]
                       [--body "..."] [--parent ID] [--assignee WHO]
                       [--repeat daily|weekly|monthly|yearly] [--interval N]
                       [--on MO,WE] [--anchor scheduled|completion]
                       [--count N] [--until YYYY-MM-DD]
                                           Create a task
  botnote remember "<body>" --project KEY [--pin]
                                           Create a memory (\`botnote note\` is an alias)
  botnote done ID [--worklog "..."]        Mark a task done, optionally with a worklog entry
  botnote update ID [--status S] [--priority P] [--due YYYY-MM-DD|none]
                    [--title "..."] [--body "..."] [--project KEY] [--tags a,b]
                    [--parent ID|none] [--assignee WHO|none]
                                           Update a task or memory
  botnote worklog ID "<body>"              Append a worklog entry
  botnote delete ID...                     Move tasks or memories to the trash
  botnote restore ID...                    Bring them back from the trash
  botnote recurrence ID                    Show recurrence for a task
  botnote skip ID [--reason "..."]         Skip current recurring occurrence
  botnote stop-recurrence ID [--reason "..."]
                                           Stop a task's recurrence series

  botnote export [--out FILE] [--vectors]  Dump the workspace as JSON Lines (stdout by default)
  botnote import FILE                      Load a dump; existing ids are skipped, conflicts reported

ID is KEY-SEQ (OPS-12, case-insensitive), a UUID, or the first 8+ characters of one.
A task or memory belongs to a project: pass --project KEY (or set BOTNOTE_PROJECT),
or --no-project to file it outside any project.
Status S is open, in_progress, done or cancelled. Priority P is urgent, high, medium, low or none.

Flags for every command:
  --verbose     when a request fails, also print the raw request and response
  --help        show this text

Env:
  BOTNOTE_URL     override the server base URL (default ${DEFAULT_BASE_URL}, the daemon on this machine)
  BOTNOTE_TOKEN   override the saved bearer token (not needed for a trusted local daemon);
                  the saved token is only sent to the URL it was saved with
  BOTNOTE_PROJECT default project key for \`task\` and \`remember\`
  BOTNOTE_DEBUG   1 behaves like --verbose
  NO_COLOR        turn colour off (it is only used when the output is a terminal)

Config: ${configPath()}
Docs:   https://botnote.net/docs
`;
}

// ----- subcommands -----

async function cmdLogin(): Promise<void> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const current = readConfig();
  const baseUrl = (await rl.question(`Base URL [${current.baseUrl}]: `)).trim() || current.baseUrl;
  const token = (await rl.question("Token (bn_..., empty for a trusted local daemon): ")).trim();
  rl.close();
  if (token && !token.startsWith("bn_")) {
    console.error("token should start with 'bn_'. Aborting.");
    process.exit(1);
  }
  writeConfig(token ? { baseUrl, token } : { baseUrl });
  console.log(`saved to ${configPath()}`);
}

function cmdLogout(): void {
  const p = configPath();
  if (existsSync(p)) {
    rmSync(p);
    console.log(`removed ${p}`);
  } else {
    console.log("no config to remove");
  }
}

interface WhoamiResponse {
  via?: string;
  user?: { name: string; role: string } | null;
  /** Who the request acts as. Absent on older servers. */
  identity?: {
    user: { name: string; role: string } | null;
    token: { name: string; prefix: string } | null;
  } | null;
}

async function cmdWhoami(): Promise<void> {
  const cfg = readConfig();
  console.log(`baseUrl: ${cfg.baseUrl}`);
  let who: WhoamiResponse | null = null;
  let problem = "";
  try {
    const res = await fetch(`${cfg.baseUrl}/v1/auth/whoami`, {
      headers: cfg.token ? { authorization: `Bearer ${cfg.token}` } : {},
      signal: AbortSignal.timeout(5000)
    });
    if (res.status === 401) problem = "the server rejected this token; run `botnote login`";
    else if (!res.ok) problem = plainApiMessage(res.status, await res.text());
    else who = (await res.json()) as WhoamiResponse;
  } catch {
    problem = "the server is unreachable";
  }

  const reportsIdentity = who?.identity !== undefined;
  const token = who?.identity?.token ?? null;
  const member = who?.identity?.user ?? who?.user ?? null;
  const unrecognized = Boolean(cfg.token) && reportsIdentity && !token;

  let tokenNote = "";
  if (token) tokenNote = ` (${token.name})`;
  else if (unrecognized) tokenNote = " (not recognized by the server)";
  console.log(`token:   ${cfg.token ? `${cfg.token.slice(0, 11)}…${tokenNote}` : "(none)"}`);

  let memberLine: string;
  if (!who) memberLine = `(unknown: ${problem})`;
  else if (member) {
    const trusted = who.via === "trusted_origin" ? ", through a trusted connection without a token" : "";
    memberLine = `${member.name} (${member.role}${trusted})`;
  } else if (token) memberLine = "(this token is not linked to a member)";
  else if (reportsIdentity) memberLine = "(none; the server has no accounts)";
  else memberLine = "(unknown; this server is too old to say)";
  console.log(`member:  ${memberLine}`);
  console.log(`config:  ${configPath()}`);
}

interface Project {
  id: string;
  key: string;
  name: string;
  status: string;
  color: string;
  icon: string;
  archivedAt: string | null;
}

interface Entity {
  id: string;
  projectId: string | null;
  kind: string;
  title: string | null;
  body: string;
  status: string;
  dueAt: string | null;
  priority: string;
  sequenceId: number | null;
  tags: string[];
  deletedAt?: string | null;
  parentId?: string | null;
  pinned?: boolean;
  actorKind?: string;
  createdAt?: string;
  completedAt?: string | null;
  assignee?: { id: string; name: string; me: boolean } | null;
}

interface RecurrenceRule {
  id: string;
  rrule: string;
  anchor: string;
  enabled: boolean;
  nextOccurrenceAt: string | null;
}

interface RecurrenceDetails {
  rule: RecurrenceRule;
  currentOccurrence: Entity | null;
}

interface SkipOccurrenceResult {
  skipped: Entity;
  next: Entity | null;
  rule: RecurrenceRule;
}

interface TasksRangeResult {
  scheduled: Entity[];
  overdue: Entity[];
  backlog: Entity[];
}

const projectLists = new Map<boolean, Promise<Project[]>>();

/** One command reads the project list several times (keys, labels, error
 *  hints); ask the server once. */
function listProjects(includeArchived = false): Promise<Project[]> {
  let list = projectLists.get(includeArchived);
  if (!list) {
    list = callApi<Project[]>(
      "GET",
      includeArchived ? "/v1/projects?includeArchived=true" : "/v1/projects"
    );
    projectLists.set(includeArchived, list);
  }
  return list;
}

function printJson(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

function shortRef(e: Entity, projectsById: Map<string, Project>): string {
  const p = e.projectId ? projectsById.get(e.projectId) : undefined;
  return p && e.sequenceId != null ? `${p.key}-${e.sequenceId}` : e.id.slice(0, 8);
}

function rowsFor(entities: Entity[], projectsById: Map<string, Project>): Row[] {
  return entities.map((entity) => ({ entity, ref: shortRef(entity, projectsById) }));
}

function positiveInt(flag: string, value: string | true | undefined, fallback: number, min = 1): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (typeof value !== "string" || !Number.isInteger(n) || n < min) {
    throw new UsageError(`--${flag} expects a whole number of at least ${min}; got ${String(value)}`);
  }
  return n;
}

async function cmdProjects(args: Args): Promise<void> {
  const projects = await listProjects(Boolean(args.flags.all));
  if (args.flags.json) return printJson(projects);
  if (projects.length === 0) console.log("no projects yet");
  for (const p of projects) {
    const archived = p.archivedAt ? ` (archived ${p.archivedAt.slice(0, 10)})` : "";
    console.log(`${p.key.padEnd(10)} [${p.status.padEnd(8)}] ${p.name}${archived}`);
  }
}

async function cmdProject(args: Args): Promise<void> {
  const [action, keyOrId] = args.positional;
  if (!action || !keyOrId || (action !== "archive" && action !== "restore")) {
    console.error("usage: botnote project archive KEY|UUID");
    console.error("   or: botnote project restore KEY|UUID");
    process.exit(1);
  }

  const projectId = await resolveProjectId(keyOrId, { includeArchived: true });
  const project = await callApi<Project>("PATCH", `/v1/projects/${projectId}`, {
    status: action === "archive" ? "archived" : "active"
  });
  console.log(`✓ ${action === "archive" ? "archived" : "restored"} project ${project.key}`);
}

async function cmdToday(args: Args): Promise<void> {
  const projectId = await resolveProjectFlag(args, { includeArchived: true });
  const today = new Date();
  const from = new Date(today);
  from.setHours(0, 0, 0, 0);
  const to = new Date(today);
  to.setHours(23, 59, 59, 999);
  const [projects, data] = await Promise.all([
    listProjects(true),
    callApi<TasksRangeResult>("POST", "/v1/tasks/range", {
      from: from.toISOString(),
      to: to.toISOString(),
      projectIds: projectId ? [projectId] : null,
      includeBacklog: false,
      includeDone: false
    })
  ]);
  if (args.flags.json) return printJson({ overdue: data.overdue, scheduled: data.scheduled });
  const projectsById = new Map(projects.map((p) => [p.id, p]));
  printSection("Overdue", data.overdue, projectsById);
  printSection("Today", data.scheduled, projectsById);
}

function printSection(title: string, tasks: Entity[], projectsById: Map<string, Project>): void {
  console.log(`\n${paint.bold(`## ${title} (${tasks.length})`)}`);
  if (tasks.length === 0) {
    console.log("  —");
    return;
  }
  for (const line of formatRows(rowsFor(tasks, projectsById), paint)) console.log(`  ${line}`);
}

const RECENT_PAGE = 100;
/** Same ceiling as the server's per-project task list. */
const TASK_SCAN_CAP = 5000;

/** Newest first. `more` says whether tasks beyond `limit` matched; `total` is
 *  the full count when the server handed over the whole list. */
async function fetchTasks(
  projectId: string | undefined,
  keep: (t: Entity) => boolean,
  limit: number
): Promise<{ tasks: Entity[]; more: boolean; total: number | null }> {
  if (projectId) {
    const all = (await callApi<Entity[]>("GET", `/v1/projects/${projectId}/tasks`)).filter(keep);
    return { tasks: all.slice(0, limit), more: all.length > limit, total: all.length };
  }
  const tasks: Entity[] = [];
  for (let offset = 0; offset < TASK_SCAN_CAP; offset += RECENT_PAGE) {
    const page = await callApi<Entity[]>("POST", "/v1/recent", {
      kinds: ["task"],
      limit: RECENT_PAGE,
      offset
    });
    for (const t of page) if (keep(t)) tasks.push(t);
    if (tasks.length > limit) return { tasks: tasks.slice(0, limit), more: true, total: null };
    if (page.length < RECENT_PAGE) break;
  }
  return { tasks, more: false, total: tasks.length };
}

async function cmdTasks(args: Args): Promise<void> {
  const status = typeof args.flags.status === "string" ? parseStatus(args.flags.status) : null;
  const all = Boolean(args.flags.all);
  const limit = positiveInt("limit", args.flags.limit, 50);
  const projectId = await resolveProjectFlag(args, { includeArchived: true });
  const keep = (t: Entity): boolean => (status ? t.status === status : all || !isFinished(t.status));
  const [projects, found] = await Promise.all([
    listProjects(true),
    fetchTasks(projectId, keep, limit)
  ]);
  const hidden = found.total == null ? "more" : `${found.total - found.tasks.length} more`;
  const moreHint = `${hidden} not shown — raise --limit${projectId ? "" : " or narrow with --project KEY"}`;
  if (args.flags.json) {
    printJson(found.tasks);
    if (found.more) console.error(moreHint);
    return;
  }
  if (found.tasks.length === 0) {
    const what = status ? `${statusWord(status)} tasks` : all ? "tasks" : "unfinished tasks";
    console.log(`no ${what}${status || all ? "" : " (--all includes done and cancelled ones)"}`);
    return;
  }
  const projectsById = new Map(projects.map((p) => [p.id, p]));
  for (const line of formatRows(rowsFor(found.tasks, projectsById), paint)) console.log(line);
  if (found.more) console.log(paint.dim(`… ${moreHint}`));
}

function localStamp(iso: string): string {
  const d = new Date(iso);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

/** The server lists worklog entries oldest first and caps the list here. */
const WORKLOG_FETCH_LIMIT = 500;

async function cmdShow(args: Args): Promise<void> {
  const identifier = args.positional[0];
  if (!identifier) {
    console.error("usage: botnote show ID [--worklog N] [--json]");
    process.exit(1);
  }
  const worklogCount = positiveInt("worklog", args.flags.worklog, 5, 0);
  const entity = await resolveEntity(identifier);
  const [projects, children, worklog, parent] = await Promise.all([
    listProjects(true),
    callApi<Entity[]>("GET", `/v1/entities/${entity.id}/children`),
    callApi<Entity[]>("GET", `/v1/entities/${entity.id}/worklog?limit=${WORKLOG_FETCH_LIMIT}`),
    entity.parentId
      ? callApi<Entity>("GET", `/v1/entities/${entity.parentId}`).catch(() => null)
      : Promise.resolve(null)
  ]);
  const latest = worklogCount === 0 ? [] : worklog.slice(-worklogCount);
  const projectsById = new Map(projects.map((p) => [p.id, p]));
  const project = entity.projectId ? projectsById.get(entity.projectId) ?? null : null;
  if (args.flags.json) {
    return printJson({ entity, project, parent, children, worklog: latest });
  }

  const isTask = entity.kind === "task";
  const kindWord = entity.kind === "note" ? "memory" : entity.kind.replace(/_/g, " ");
  console.log(`${paint.cyan(shortRef(entity, projectsById))}  ${paint.bold(displayTitle(entity))}`);
  const field = (name: string, value: string) => console.log(`  ${paint.dim(name.padEnd(9))} ${value}`);
  if (!isTask) field("kind", kindWord);
  if (isTask) {
    field("status", statusWord(entity.status));
    field("due", entity.dueAt ? entity.dueAt.slice(0, 10) : "no date");
    field("priority", entity.priority);
    if (entity.assignee !== undefined) field("assignee", assigneeWord(entity));
  }
  if (entity.pinned) field("pinned", "yes");
  if (entity.tags.length) field("tags", entity.tags.join(", "));
  field("project", project ? `${project.key} — ${project.name}` : "none");
  if (parent) field("parent", `${shortRef(parent, projectsById)} ${displayTitle(parent)}`);
  if (entity.createdAt) field("created", localStamp(entity.createdAt));
  if (entity.completedAt) field("completed", localStamp(entity.completedAt));
  if (entity.deletedAt) field("trash", `deleted ${localStamp(entity.deletedAt)}`);

  if (entity.body.trim()) console.log(`\n${entity.body.trimEnd()}`);

  const subtasks = children.filter((c) => c.kind === "task");
  const related = children.filter((c) => c.kind !== "task");
  for (const [title, list] of [
    ["Sub-tasks", subtasks],
    ["Related", related]
  ] as const) {
    if (list.length === 0) continue;
    console.log(`\n${paint.bold(`${title} (${list.length})`)}`);
    for (const line of formatRows(rowsFor(list, projectsById), paint)) console.log(`  ${line}`);
  }

  if (latest.length) {
    const total = worklog.length >= WORKLOG_FETCH_LIMIT ? `${WORKLOG_FETCH_LIMIT}+` : String(worklog.length);
    const heading =
      latest.length < worklog.length ? `Worklog (latest ${latest.length} of ${total})` : `Worklog (${total})`;
    console.log(`\n${paint.bold(heading)}`);
    for (const entry of latest) {
      const who = entry.actorKind ? ` · ${entry.actorKind}` : "";
      console.log(`  ${paint.dim(`${entry.createdAt ? localStamp(entry.createdAt) : "-"}${who}`)}`);
      for (const line of entry.body.trimEnd().split("\n")) console.log(`    ${line}`);
    }
  }
}

async function resolveProjectId(
  keyOrId?: string,
  opts: { includeArchived?: boolean } = {}
): Promise<string | undefined> {
  if (!keyOrId) {
    const env = process.env.BOTNOTE_PROJECT;
    if (env) return resolveProjectId(env, opts);
    return undefined;
  }
  if (/^[0-9a-f-]{36}$/i.test(keyOrId)) return keyOrId;
  const projects = await listProjects(opts.includeArchived);
  const hit = projects.find((p) => p.key.toUpperCase() === keyOrId.toUpperCase());
  if (!hit) throw new Error(`project ${keyOrId} not found — ${existingProjects(projects)}`);
  return hit.id;
}

function existingProjects(projects: Project[]): string {
  return projects.length
    ? `projects: ${projects.map((p) => p.key).join(", ")}`
    : "there are no projects yet";
}

/** `--project` as a filter: unlike on create, BOTNOTE_PROJECT does not apply. */
async function resolveProjectFlag(
  args: Args,
  opts: { includeArchived?: boolean } = {}
): Promise<string | undefined> {
  return typeof args.flags.project === "string"
    ? resolveProjectId(args.flags.project, opts)
    : undefined;
}

/** Work is filed under a project, the same rule the MCP tools follow; leaving
 *  one out has to be said, not forgotten. */
async function projectForNewEntity(args: Args, what: string): Promise<string | null> {
  const flag = typeof args.flags.project === "string" ? args.flags.project : undefined;
  if (args.flags["no-project"]) {
    if (flag) throw new UsageError("pass either --project KEY or --no-project, not both");
    return null;
  }
  const projectId = await resolveProjectId(flag);
  if (projectId) return projectId;
  const projects = await listProjects();
  throw new Error(
    projects.length
      ? `which project? Pass --project KEY (${existingProjects(projects)}), or --no-project to file this ${what} outside any project`
      : `there are no projects yet — create one in the web UI, or pass --no-project to file this ${what} outside any project`
  );
}

/** KEY-SEQ when the entity has one. Otherwise the full id, the only other
 *  form `resolveEntity` accepts. */
async function entityLabel(e: Entity): Promise<string> {
  if (!e.projectId || e.sequenceId == null) return e.id;
  const project = (await listProjects(true)).find((p) => p.id === e.projectId);
  return project ? `${project.key}-${e.sequenceId}` : e.id;
}

async function resolveEntity(identifier: string): Promise<Entity> {
  const notFound = (err: unknown, message: string): never => {
    throw err instanceof ApiError && err.status === 404 ? err.as(message) : err;
  };
  const match = /^([A-Z][A-Z0-9_]*)-(\d+)$/i.exec(identifier);
  if (match) {
    const key = match[1]!.toUpperCase();
    const seq = Number(match[2]);
    try {
      return await callApi<Entity>("GET", `/v1/projects/by-key/${key}/entities/by-seq/${seq}`);
    } catch (err) {
      const projects = await listProjects(true);
      return notFound(
        err,
        projects.some((p) => p.key.toUpperCase() === key)
          ? `${key}-${seq} not found`
          : `project ${key} not found — ${existingProjects(projects)}`
      );
    }
  }
  if (/^[0-9a-f-]{36}$/i.test(identifier) || /^[0-9a-f]{8,32}$/i.test(identifier)) {
    try {
      return await callApi<Entity>("GET", `/v1/entities/${identifier}`);
    } catch (err) {
      return notFound(err, `${identifier} not found`);
    }
  }
  throw new Error(
    `${identifier} is not an identifier — use KEY-SEQ such as OPS-12, a UUID, or the first 8+ characters of one`
  );
}

function splitList(value: unknown): string[] | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  return value
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

function recurrenceBody(args: Args, dueAt: string | null): Record<string, unknown> | null {
  const repeat = args.flags.repeat as string | undefined;
  const rrule = args.flags.rrule as string | undefined;
  if (!repeat && !rrule) return null;
  if (!dueAt && !args.flags.dtstart) {
    throw new Error("recurring tasks require --due YYYY-MM-DD or --dtstart ISO");
  }
  const body: Record<string, unknown> = {};
  if (rrule) body.rrule = rrule;
  else body.preset = repeat;
  if (args.flags.interval) body.interval = Number(args.flags.interval);
  const weekdays = splitList(args.flags.on);
  if (weekdays) body.byWeekday = weekdays.map((d) => d.toUpperCase());
  const monthDays = splitList(args.flags["month-day"]);
  if (monthDays) body.byMonthDay = monthDays.map(Number);
  const months = splitList(args.flags.month);
  if (months) body.byMonth = months.map(Number);
  if (args.flags.until) body.until = new Date(`${args.flags.until as string}T23:59:59Z`).toISOString();
  if (args.flags.count) body.count = Number(args.flags.count);
  if (args.flags.dtstart) body.dtstart = args.flags.dtstart;
  if (args.flags.timezone) body.timezone = args.flags.timezone;
  if (args.flags.anchor) body.anchor = args.flags.anchor;
  return body;
}

async function cmdTask(args: Args): Promise<void> {
  const title = args.positional.join(" ").trim();
  if (!title) {
    console.error('usage: botnote task "<title>" --project KEY [--due YYYY-MM-DD] [--priority P]');
    process.exit(1);
  }
  const dueAt = typeof args.flags.due === "string" ? parseDueFlag(args.flags.due) : null;
  const priority =
    typeof args.flags.priority === "string"
      ? requireEnum("priority", args.flags.priority, PRIORITIES)
      : "none";
  const projectId = await projectForNewEntity(args, "task");
  const parentId =
    typeof args.flags.parent === "string" ? (await resolveEntity(args.flags.parent)).id : undefined;
  const entity = await callApi<Entity>("POST", "/v1/tasks", {
    projectId,
    title,
    actorKind: "human",
    dueAt,
    priority,
    ...(typeof args.flags.body === "string" ? { body: args.flags.body } : {}),
    ...(parentId ? { parentId } : {}),
    ...(typeof args.flags.assignee === "string" ? { assignee: args.flags.assignee } : {})
  });
  const extras = (): void => {
    if (parentId) console.log(`  parent: ${args.flags.parent as string}`);
    if (typeof args.flags.assignee === "string") console.log(`  assignee: ${assigneeWord(entity)}`);
  };
  const recurrence = recurrenceBody(args, dueAt);
  if (recurrence) {
    const rule = await callApi<RecurrenceRule>("POST", `/v1/tasks/${entity.id}/recurrence`, recurrence);
    console.log(`✓ created recurring task ${await entityLabel(entity)} ${displayTitle(entity)}`);
    console.log(`  recurrence ${rule.rrule} (${rule.anchor})`);
    extras();
    return;
  }
  console.log(`✓ created task ${await entityLabel(entity)} ${displayTitle(entity)}`);
  extras();
}

/** Who the server says the task now belongs to, not what was typed. */
function assigneeWord(e: Entity): string {
  return e.assignee ? e.assignee.name : "(unassigned)";
}

const CLEAR_WORDS = new Set(["none", "clear", "null"]);

const PRIORITIES = ["urgent", "high", "medium", "low", "none"] as const;

/** Date-only CLI input becomes noon UTC, so a due date reads the same in every
 *  timezone the user might be in. `none` / `clear` wipes the field. */
function parseDueFlag(value: string): string | null {
  const v = value.trim().toLowerCase();
  if (CLEAR_WORDS.has(v)) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value.trim())) {
    throw new Error(`--due expects YYYY-MM-DD or none; got ${value}`);
  }
  const date = new Date(`${value.trim()}T12:00:00Z`);
  if (Number.isNaN(date.getTime())) throw new Error(`--due is not a real date: ${value}`);
  return date.toISOString();
}

function requireEnum<T extends string>(
  flag: string,
  value: string,
  allowed: readonly T[]
): T {
  if (!(allowed as readonly string[]).includes(value)) {
    throw new Error(`--${flag} must be one of: ${allowed.join(", ")}; got ${value}`);
  }
  return value as T;
}

/** Echo an entity back the way the user addressed it, so the confirmation line
 *  is greppable against what they typed. */
function describeEntity(identifier: string, e: Entity): string {
  return `${identifier} [${statusWord(e.status)}] ${displayTitle(e)}`;
}

async function updatePatchFromFlags(args: Args): Promise<Record<string, unknown>> {
  const patch: Record<string, unknown> = {};
  if (typeof args.flags.status === "string") {
    patch.status = parseStatus(args.flags.status);
  }
  if (typeof args.flags.priority === "string") {
    patch.priority = requireEnum("priority", args.flags.priority, PRIORITIES);
  }
  if (typeof args.flags.due === "string") {
    patch.dueAt = parseDueFlag(args.flags.due);
  }
  if (typeof args.flags.title === "string") {
    patch.title = args.flags.title;
  }
  if (typeof args.flags.body === "string") {
    patch.body = args.flags.body;
  }
  if (typeof args.flags.parent === "string") {
    patch.parentId = CLEAR_WORDS.has(args.flags.parent.trim().toLowerCase())
      ? null
      : (await resolveEntity(args.flags.parent)).id;
  }
  if (typeof args.flags.assignee === "string") {
    patch.assignee = args.flags.assignee;
  }
  if (typeof args.flags.project === "string") {
    patch.projectId = await resolveProjectId(args.flags.project);
  }
  const tags = splitList(args.flags.tags);
  if (tags) patch.tags = tags;
  return patch;
}

async function cmdUpdate(args: Args): Promise<void> {
  const identifier = args.positional[0];
  if (!identifier) {
    console.error(
      'usage: botnote update ID [--status S] [--priority P] [--due YYYY-MM-DD|none] [--title "..."] [--body "..."] [--project KEY] [--tags a,b] [--parent ID|none] [--assignee WHO|none]'
    );
    process.exit(1);
  }
  const patch = await updatePatchFromFlags(args);
  if (Object.keys(patch).length === 0) {
    console.error("nothing to update — pass at least one of --status --priority --due --title --body --project --tags --parent --assignee");
    process.exit(1);
  }
  const target = await resolveEntity(identifier);
  const updated = await callApi<Entity>("PATCH", `/v1/entities/${target.id}`, patch);
  console.log(`✓ updated ${describeEntity(identifier, updated)}`);
  for (const [field, value] of Object.entries(patch)) {
    if (field === "assignee") console.log(`  assignee: ${assigneeWord(updated)}`);
    else if (field === "parentId") console.log(`  parent: ${value === null ? "(cleared)" : (args.flags.parent as string)}`);
    else if (field === "body") console.log(`  body: replaced (${String(value).length} characters)`);
    else {
      const shown = field === "status" ? statusWord(String(value)) : String(value);
      console.log(`  ${field}: ${value === null ? "(cleared)" : shown}`);
    }
  }
}

async function cmdDone(args: Args): Promise<void> {
  const identifier = args.positional[0];
  if (!identifier) {
    console.error('usage: botnote done ID [--worklog "..."]');
    process.exit(1);
  }
  const target = await resolveEntity(identifier);
  const updated = await callApi<Entity>("PATCH", `/v1/entities/${target.id}`, { status: "done" });
  console.log(`✓ done ${describeEntity(identifier, updated)}`);
  // A closing worklog entry is what the next session reads first, so make it
  // one command instead of two.
  if (typeof args.flags.worklog === "string") {
    await callApi<Entity>("POST", `/v1/entities/${target.id}/worklog`, {
      body: args.flags.worklog,
      actorKind: "human"
    });
    console.log("  worklog entry added");
  }
}

/** Runs `act` on every identifier, so one bad identifier does not hold up the
 *  rest; the exit code still says whether all of them went through. */
async function forEachEntity(
  command: string,
  args: Args,
  act: (identifier: string, target: Entity) => Promise<string>
): Promise<void> {
  if (args.positional.length === 0) {
    console.error(`usage: botnote ${command} ID...`);
    process.exit(1);
  }
  let failed = 0;
  for (const identifier of args.positional) {
    try {
      console.log(`✓ ${await act(identifier, await resolveEntity(identifier))}`);
    } catch (err) {
      failed++;
      const text = errorText(err);
      console.error(text.toUpperCase().startsWith(identifier.toUpperCase()) ? `✗ ${text}` : `✗ ${identifier}: ${text}`);
    }
  }
  if (failed) process.exit(1);
}

function cmdDelete(args: Args): Promise<void> {
  return forEachEntity("delete", args, async (identifier, target) => {
    if (target.deletedAt) return `already in trash: ${describeEntity(identifier, target)}`;
    await callApi<void>("DELETE", `/v1/entities/${target.id}`);
    return `trashed ${describeEntity(identifier, target)} (undo: botnote restore ${identifier})`;
  });
}

function cmdRestore(args: Args): Promise<void> {
  return forEachEntity("restore", args, async (identifier, target) => {
    if (!target.deletedAt) return `not in trash: ${describeEntity(identifier, target)}`;
    const restored = await callApi<Entity>("POST", `/v1/entities/${target.id}/restore`);
    return `restored ${describeEntity(identifier, restored)}`;
  });
}

async function cmdWorklog(args: Args): Promise<void> {
  const [identifier, ...bodyParts] = args.positional;
  const body = bodyParts.join(" ").trim();
  if (!identifier || !body) {
    console.error('usage: botnote worklog ID "<body>"');
    process.exit(1);
  }
  const target = await resolveEntity(identifier);
  const entry = await callApi<Entity>("POST", `/v1/entities/${target.id}/worklog`, {
    body,
    actorKind: "human"
  });
  console.log(`✓ logged on ${identifier} (${entry.id.slice(0, 8)})`);
}

async function recurrenceOf(identifier: string, task: Entity): Promise<RecurrenceDetails> {
  try {
    return await callApi<RecurrenceDetails>("GET", `/v1/tasks/${task.id}/recurrence`);
  } catch (err) {
    throw err instanceof ApiError && err.status === 404 ? err.as(`${identifier} does not repeat`) : err;
  }
}

async function cmdRecurrence(args: Args): Promise<void> {
  const identifier = args.positional[0];
  if (!identifier) {
    console.error("usage: botnote recurrence ID");
    process.exit(1);
  }
  const task = await resolveEntity(identifier);
  const details = await recurrenceOf(identifier, task);
  console.log(`enabled: ${details.rule.enabled}`);
  console.log(`rrule:   ${details.rule.rrule}`);
  console.log(`anchor:  ${details.rule.anchor}`);
  console.log(`next:    ${details.rule.nextOccurrenceAt ?? "-"}`);
}

async function cmdSkip(args: Args): Promise<void> {
  const identifier = args.positional[0];
  if (!identifier) {
    console.error('usage: botnote skip ID [--reason "..."]');
    process.exit(1);
  }
  const task = await resolveEntity(identifier);
  const result = await callApi<SkipOccurrenceResult>(
    "POST",
    `/v1/tasks/${task.id}/skip-occurrence`,
    { reason: args.flags.reason as string | undefined, actorKind: "human" }
  );
  console.log(`✓ skipped ${await entityLabel(result.skipped)}`);
  console.log(`next: ${result.next ? await entityLabel(result.next) : "-"}`);
}

async function cmdStopRecurrence(args: Args): Promise<void> {
  const identifier = args.positional[0];
  if (!identifier) {
    console.error("usage: botnote stop-recurrence ID");
    process.exit(1);
  }
  const task = await resolveEntity(identifier);
  const details = await recurrenceOf(identifier, task);
  await callApi<RecurrenceRule>("POST", `/v1/recurrences/${details.rule.id}/stop`, {
    reason: args.flags.reason as string | undefined
  });
  console.log(`✓ stopped recurrence on ${identifier}`);
}

async function cmdRemember(args: Args): Promise<void> {
  const body = args.positional.join(" ").trim();
  if (!body) {
    console.error('usage: botnote remember "<body>" --project KEY [--pin]');
    process.exit(1);
  }
  const projectId = await projectForNewEntity(args, "memory");
  const entity = await callApi<Entity>("POST", "/v1/notes", {
    projectId,
    body,
    actorKind: "human",
    pinned: Boolean(args.flags.pin)
  });
  console.log(
    `✓ created ${entity.pinned ? "pinned " : ""}memory ${await entityLabel(entity)} ${displayTitle(entity)}`
  );
}

interface SearchHit {
  entity: Entity;
  score: number;
}
interface SearchResponse {
  hits: SearchHit[];
  embeddingUsed: boolean;
}

async function cmdSearch(args: Args): Promise<void> {
  const query = args.positional.join(" ").trim();
  if (!query) {
    console.error('usage: botnote search "<query>" [--project KEY] [--limit N] [--json]');
    process.exit(1);
  }
  const limit = positiveInt("limit", args.flags.limit, 10);
  if (limit > 100) throw new UsageError("--limit for search is at most 100");
  const projectId = await resolveProjectFlag(args, { includeArchived: true });
  const [data, projects] = await Promise.all([
    callApi<SearchResponse>("POST", "/v1/search", { query, limit, projectId: projectId ?? null }),
    listProjects(true)
  ]);
  if (args.flags.json) return printJson(data);
  if (data.hits.length === 0) {
    console.log(`nothing matches "${query}"`);
    return;
  }
  const projectsById = new Map(projects.map((p) => [p.id, p]));
  const lines = formatRows(rowsFor(data.hits.map((h) => h.entity), projectsById), paint);
  data.hits.forEach((h, i) => {
    console.log(lines[i]);
    const snippet = h.entity.body.replace(/\s+/g, " ").trim().slice(0, 100);
    if (snippet && snippet !== displayTitle(h.entity)) console.log(paint.dim(`    ${snippet}`));
  });
  if (!data.embeddingUsed && VERBOSE) {
    console.log(paint.dim("\nkeyword match only: the server has no embedding provider configured"));
  }
}

async function cmdExport(args: Args): Promise<void> {
  const out = typeof args.flags.out === "string" ? args.flags.out : null;
  const vectors = args.flags.vectors === true;
  const res = await apiFetch("GET", `/v1/export${vectors ? "?vectors=1" : ""}`);
  if (!res.body) throw new Error("export returned no body");
  let lines = 0;
  const counter = async function* (source: AsyncIterable<Uint8Array>) {
    for await (const chunk of source) {
      for (const byte of chunk) if (byte === 10) lines++;
      yield chunk;
    }
  };
  const sink = out ? createWriteStream(out) : process.stdout;
  await pipeline(Readable.fromWeb(res.body as import("node:stream/web").ReadableStream), counter, sink, {
    end: Boolean(out)
  });
  if (out) console.error(`exported ${Math.max(lines - 1, 0)} records to ${out}`);
}

interface ImportReport {
  formatVersion: number;
  botnoteVersion: string;
  exportedAt: string;
  sourceWorkspace: { id: string; slug: string; name: string };
  counts: Record<string, { imported: number; skipped: number; conflicts: number }>;
  conflicts: Array<{ type: string; id: string; reason: string }>;
  conflictsTotal: number;
  entitiesWithoutVector: number;
}

async function cmdImport(args: Args): Promise<void> {
  const file = args.positional[0];
  if (!file) throw new Error('usage: botnote import FILE');
  if (!existsSync(file)) throw new Error(`no such file: ${file}`);
  const res = await apiFetch("POST", "/v1/import", {
    headers: { "content-type": "application/x-ndjson" },
    body: Readable.toWeb(createReadStream(file)) as unknown as RequestInit["body"]
  });
  const report = (await res.json()) as ImportReport;
  console.log(
    `imported dump from ${report.sourceWorkspace.name || report.sourceWorkspace.id} (botnote ${report.botnoteVersion}, format ${report.formatVersion}, exported ${report.exportedAt})`
  );
  for (const [type, c] of Object.entries(report.counts)) {
    if (c.imported + c.skipped + c.conflicts === 0) continue;
    console.log(
      `  ${type.padEnd(21)} imported ${String(c.imported).padStart(6)}  skipped ${String(c.skipped).padStart(6)}  conflicts ${String(c.conflicts).padStart(6)}`
    );
  }
  if (report.entitiesWithoutVector > 0) {
    console.log(
      `  ${report.entitiesWithoutVector} entities arrived without a vector; the daemon re-embeds them in the background`
    );
  }
  if (report.conflictsTotal > 0) {
    console.log(`conflicts (${report.conflictsTotal}):`);
    for (const c of report.conflicts) console.log(`  ${c.type} ${c.id}: ${c.reason}`);
    if (report.conflictsTotal > report.conflicts.length) {
      console.log(`  ... ${report.conflictsTotal - report.conflicts.length} more`);
    }
    process.exitCode = 3;
  }
}

function cmdServe(): void {
  // The daemon is its own package (botnote-server, AGPL-3.0); this CLI only
  // launches it so it can stay MIT and dependency-light.
  const run = (cmd: string, argv: string[]) => spawnSync(cmd, argv, { stdio: "inherit" });
  let result = run("botnote-server", []);
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
    result = run("npx", ["-y", `botnote-server@${VERSION}`]);
  }
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}

const ENTITY_CREATE_FLAGS: FlagSpec = { project: "value", "no-project": "boolean" };

/** Every flag a command understands. A command missing here (one added
 *  elsewhere) is parsed permissively. */
const COMMAND_FLAGS: Record<string, FlagSpec> = {
  login: {},
  logout: {},
  whoami: {},
  serve: {},
  projects: { all: "boolean", json: "boolean" },
  project: {},
  today: { project: "value", json: "boolean" },
  tasks: { project: "value", status: "value", all: "boolean", limit: "value", json: "boolean" },
  show: { worklog: "value", json: "boolean" },
  search: { project: "value", limit: "value", json: "boolean" },
  task: {
    ...ENTITY_CREATE_FLAGS,
    due: "value",
    priority: "value",
    body: "value",
    parent: "value",
    assignee: "value",
    repeat: "value",
    rrule: "value",
    interval: "value",
    on: "value",
    "month-day": "value",
    month: "value",
    until: "value",
    count: "value",
    dtstart: "value",
    timezone: "value",
    anchor: "value"
  },
  remember: { ...ENTITY_CREATE_FLAGS, pin: "boolean" },
  note: { ...ENTITY_CREATE_FLAGS, pin: "boolean" },
  done: { worklog: "value" },
  update: {
    status: "value",
    priority: "value",
    due: "value",
    title: "value",
    body: "value",
    project: "value",
    tags: "value",
    parent: "value",
    assignee: "value"
  },
  worklog: {},
  delete: {},
  restore: {},
  recurrence: {},
  skip: { reason: "value" },
  "stop-recurrence": { reason: "value" },
  export: { out: "value", vectors: "boolean" },
  import: {}
};

async function main(): Promise<void> {
  const [, , subcommand, ...rest] = process.argv;
  switch (subcommand) {
    case undefined:
    case "help":
    case "-h":
    case "--help":
      process.stdout.write(usage());
      return;
  }
  // `botnote search foo --help` asks for help, not for a search of "foo".
  if (rest.includes("--help") || rest.includes("-h")) {
    process.stdout.write(usage());
    return;
  }
  const args = parseArgs(rest, COMMAND_FLAGS[subcommand] ?? null, subcommand);
  switch (subcommand) {
    case "version":
    case "-v":
    case "--version":
      console.log(VERSION);
      return;
    case "login":
      return cmdLogin();
    case "logout":
      return cmdLogout();
    case "whoami":
      return cmdWhoami();
    case "setup":
      process.exitCode = await runSetup(rest);
      return;
    case "serve":
      return cmdServe();
    case "projects":
      return cmdProjects(args);
    case "project":
      return cmdProject(args);
    case "today":
      return cmdToday(args);
    case "tasks":
      return cmdTasks(args);
    case "show":
      return cmdShow(args);
    case "task":
      return cmdTask(args);
    case "recurrence":
      return cmdRecurrence(args);
    case "skip":
      return cmdSkip(args);
    case "stop-recurrence":
      return cmdStopRecurrence(args);
    case "remember":
    case "note":
      return cmdRemember(args);
    case "done":
      return cmdDone(args);
    case "update":
      return cmdUpdate(args);
    case "worklog":
      return cmdWorklog(args);
    case "delete":
      return cmdDelete(args);
    case "restore":
      return cmdRestore(args);
    case "search":
      return cmdSearch(args);
    case "export":
      return cmdExport(args);
    case "import":
      return cmdImport(args);
    default:
      console.error(`unknown subcommand: ${subcommand}\n`);
      process.stdout.write(usage());
      process.exit(2);
  }
}

main().catch((err) => {
  console.error(errorText(err));
  process.exit(err instanceof UsageError ? 2 : 1);
});

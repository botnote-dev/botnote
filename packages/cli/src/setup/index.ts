import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import os from "node:os";
import readline from "node:readline";
import { Writable } from "node:stream";
import { DEFAULT_BASE_URL, envValue, sameBaseUrl, unreachableHint } from "../config.js";
import { VERSION } from "../version.js";
import {
  AGENTS,
  AGENT_IDS,
  type Agent,
  type AgentContext,
  type AgentId,
  type Exec,
  type Plan,
  type Target,
  claudeMcpRegistered
} from "./agents.js";
import { cliConfigPath, homeDir, readCliConfig, readRecords, tildePath, writeCliConfig, writeRecords } from "./files.js";

export interface SetupDeps {
  env: NodeJS.ProcessEnv;
  exec: Exec;
  fetch: typeof fetch;
  out: (line: string) => void;
  /** A person is at the terminal and can answer a question. */
  interactive: boolean;
  ask: (question: string, opts?: { hidden?: boolean }) => Promise<string>;
  /** Everything piped to the command, for --token-stdin. */
  readStdin: () => string;
  sleep: (ms: number) => Promise<void>;
  /** Shown on the approval page so the person can tell which machine asks. */
  hostname: string;
  version: string;
}

interface Options {
  url?: string;
  agents: AgentId[];
  yes: boolean;
  check: boolean;
  remove: boolean;
  tokenStdin: boolean;
}

class SetupError extends Error {}
class UsageError extends SetupError {}

export const SETUP_USAGE =
  "usage: botnote setup [--url URL] [--agent claude-code|codex|cursor]... [--yes] [--check] [--remove] [--token-stdin]";

function parseOptions(argv: string[]): Options {
  const opts: Options = { agents: [], yes: false, check: false, remove: false, tokenStdin: false };
  for (let i = 0; i < argv.length; i++) {
    const [flag, inline] = argv[i]!.split(/=(.*)/s, 2) as [string, string | undefined];
    const value = () => {
      const v = inline ?? argv[++i];
      if (v === undefined || v.startsWith("--")) throw new UsageError(`${flag} needs a value\n${SETUP_USAGE}`);
      return v;
    };
    switch (flag) {
      case "--url":
        opts.url = value();
        break;
      case "--agent":
        for (const id of value().split(",").map((s) => s.trim()).filter(Boolean)) {
          if (!AGENT_IDS.includes(id as AgentId)) {
            throw new UsageError(`unknown agent "${id}"; choose from ${AGENT_IDS.join(", ")}`);
          }
          if (!opts.agents.includes(id as AgentId)) opts.agents.push(id as AgentId);
        }
        break;
      case "--yes":
      case "-y":
        opts.yes = true;
        break;
      case "--check":
        opts.check = true;
        break;
      case "--remove":
        opts.remove = true;
        break;
      case "--token-stdin":
        opts.tokenStdin = true;
        break;
      default:
        throw new UsageError(`unknown option ${argv[i]}\n${SETUP_USAGE}`);
    }
  }
  if (opts.check && opts.remove) throw new UsageError("--check and --remove cannot be combined");
  if (opts.tokenStdin && (opts.check || opts.remove)) {
    throw new UsageError("--token-stdin only applies when setup configures agents");
  }
  return opts;
}

function normalizeUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new SetupError(`"${raw}" is not a URL; expected something like https://botnote.example.com`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new SetupError(`"${raw}" must start with http:// or https://`);
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

function isLoopbackUrl(url: string): boolean {
  const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
  return host === "localhost" || host.endsWith(".localhost") || host === "::1" || host.startsWith("127.");
}

function resolveUrl(opts: Options, env: NodeJS.ProcessEnv): string {
  return normalizeUrl(opts.url ?? envValue(env.BOTNOTE_URL) ?? readCliConfig(env).baseUrl ?? DEFAULT_BASE_URL);
}

/**
 * BOTNOTE_TOKEN belongs to the instance the environment already points at:
 * BOTNOTE_URL, else the saved one, else the local default. `--url` naming
 * any other host must not be handed it.
 */
function envTokenIsFor(url: string, env: NodeJS.ProcessEnv): boolean {
  const configured = [envValue(env.BOTNOTE_URL), readCliConfig(env).baseUrl].filter(
    (candidate): candidate is string => Boolean(candidate)
  );
  if (configured.length === 0) return sameBaseUrl(DEFAULT_BASE_URL, url);
  return configured.some((candidate) => sameBaseUrl(candidate, url));
}

/** A token saved or exported for one instance is never offered to another. */
function knownToken(url: string, env: NodeJS.ProcessEnv): { token: string; source: string } | null {
  const fromEnv = envValue(env.BOTNOTE_TOKEN);
  if (fromEnv && envTokenIsFor(url, env)) return { token: fromEnv, source: "BOTNOTE_TOKEN" };
  const saved = readCliConfig(env);
  if (saved.token && saved.baseUrl && normalizeUrl(saved.baseUrl) === url) {
    return { token: saved.token, source: tildePath(cliConfigPath(env), env) };
  }
  return null;
}

type Probe = "accepted" | "recognized" | "rejected" | "unknown";

async function probe(deps: SetupDeps, url: string, token?: string): Promise<Probe> {
  let res: Response;
  try {
    res = await deps.fetch(`${url}/v1/auth/whoami`, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(10_000)
    });
  } catch {
    return "unknown";
  }
  if (res.status === 401) return "rejected";
  if (!res.ok) return "unknown";
  const body = (await res.json().catch(() => null)) as { identity?: { token?: unknown } | null } | null;
  return body?.identity?.token ? "recognized" : "accepted";
}

async function checkReachable(deps: SetupDeps, url: string): Promise<void> {
  let res: Response;
  try {
    res = await deps.fetch(`${url}/health`, { signal: AbortSignal.timeout(10_000) });
  } catch (err) {
    throw new SetupError(unreachableHint(url, err));
  }
  if (!res.ok) throw new SetupError(`${url}/health answered ${res.status}; is this a botnote daemon?`);
}

const DEVICE_CLIENT_NAME = "botnote CLI";

interface DeviceStart {
  deviceCode: string;
  userCode: string;
  verificationUriComplete: string;
  expiresIn: number;
  interval: number;
}

async function postJson(deps: SetupDeps, url: string, body: unknown): Promise<{ status: number; body: any }> {
  const res = await deps.fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000)
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

/**
 * Asks the daemon for a token that a signed-in person approves in the
 * browser. Returns null when the daemon does not offer that (no accounts, or
 * an older version), so the caller can fall back to a pasted token.
 */
async function requestDeviceToken(deps: SetupDeps, url: string): Promise<string | null> {
  let started: { status: number; body: any };
  try {
    started = await postJson(deps, `${url}/v1/auth/device`, {
      clientName: DEVICE_CLIENT_NAME,
      hostname: deps.hostname.slice(0, 120) || "unknown host"
    });
  } catch {
    return null;
  }
  if (started.status === 429) {
    throw new SetupError(
      `${url} has too many sign-in requests waiting. Try again in a few minutes, or pass a token with --token-stdin.`
    );
  }
  const start = started.body as Partial<DeviceStart> | null;
  if (started.status !== 200 || !start?.deviceCode || !start.userCode || !start.verificationUriComplete) {
    return null;
  }

  deps.out("Approve this machine in a browser where you are signed in to botnote:");
  deps.out(`  ${start.verificationUriComplete}`);
  deps.out(
    `Code ${start.userCode}, valid for ${Math.round((start.expiresIn ?? 600) / 60)} minutes. Waiting for approval... (a token can be piped in instead with --token-stdin)`
  );

  let interval = Math.max(1, start.interval ?? 5);
  let waited = 0;
  while (waited < (start.expiresIn ?? 600)) {
    await deps.sleep(interval * 1000);
    waited += interval;
    let polled: { status: number; body: any };
    try {
      polled = await postJson(deps, `${url}/v1/auth/device/token`, { deviceCode: start.deviceCode });
    } catch {
      continue;
    }
    if (polled.status === 200 && typeof polled.body?.token === "string") {
      deps.out("Approved.");
      return polled.body.token;
    }
    const error: unknown = polled.body?.error;
    if (error === "authorization_pending" || error === "rate_limited") continue;
    if (error === "slow_down") {
      interval += 5;
      continue;
    }
    if (error === "access_denied") throw new SetupError("The request was denied in the browser. Nothing was changed.");
    if (error === "expired_token") break;
    throw new SetupError(
      `${url} answered ${polled.status}${typeof error === "string" ? ` (${error})` : ""} while waiting for approval. Nothing was changed.`
    );
  }
  throw new SetupError("The request expired before it was approved. Run setup again. Nothing was changed.");
}

const ACCOUNT_WAIT_SECONDS = 600;
const ACCOUNT_POLL_SECONDS = 3;

/**
 * A new instance refuses everything until its owner account exists. Send the
 * person to create it and wait, so one run of setup is enough. A daemon that
 * does not report its status is left to the steps after this one.
 */
async function waitForOwner(deps: SetupDeps, url: string): Promise<void> {
  const setupRequired = async (): Promise<boolean | null> => {
    try {
      const res = await deps.fetch(`${url}/v1/auth/status`, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) return null;
      return ((await res.json()) as { setupRequired?: unknown } | null)?.setupRequired === true;
    } catch {
      return null;
    }
  };
  if ((await setupRequired()) !== true) return;
  deps.out("This botnote instance has no account yet. Create the owner account in a browser:");
  deps.out(`  ${url}/login`);
  deps.out(`Waiting up to ${ACCOUNT_WAIT_SECONDS / 60} minutes...`);
  for (let waited = 0; waited < ACCOUNT_WAIT_SECONDS; waited += ACCOUNT_POLL_SECONDS) {
    await deps.sleep(ACCOUNT_POLL_SECONDS * 1000);
    if ((await setupRequired()) === false) {
      deps.out("Account created.");
      return;
    }
  }
  throw new SetupError("No account was created in time. Create it, then run setup again. Nothing was changed.");
}

/**
 * Claude Code refuses a server entry on stdin from inside its own sessions, so
 * a run that has a token to register would fail there after the person
 * approved it. Stop before asking them for anything.
 */
async function refuseInsideClaudeCode(
  deps: SetupDeps,
  opts: Options,
  ctx: AgentContext,
  agents: Agent[],
  target: Target
): Promise<void> {
  if (!envValue(deps.env.CLAUDE_CODE_CHILD_SESSION) || !agents.some((a) => a.id === "claude-code")) return;
  if (!opts.tokenStdin) {
    if ((await probe(deps, target.url)) !== "rejected") return;
    const known = knownToken(target.url, deps.env);
    if (known && (await probe(deps, target.url, known.token)) === "recognized") {
      if (claudeMcpRegistered(ctx, { ...target, token: known.token })) return;
    }
  }
  throw new SetupError(
    [
      `${target.url} needs an API token, and Claude Code does not let setup register one from inside its own session. Nothing was changed.`,
      "Run this yourself in a regular terminal, then start a new Claude Code session:",
      `  npx botnote setup --url ${target.url}`
    ].join("\n")
  );
}

async function saveVerified(deps: SetupDeps, url: string, raw: string): Promise<{ token: string; note: string }> {
  const token = raw.trim();
  if (!token.startsWith("bn_")) throw new SetupError("a botnote token starts with 'bn_'. Nothing was changed.");
  if ((await probe(deps, url, token)) === "rejected") {
    throw new SetupError(`${url} rejected that token. Nothing was changed.`);
  }
  writeCliConfig(deps.env, { baseUrl: url, token });
  return { token, note: `token saved to ${tildePath(cliConfigPath(deps.env), deps.env)}` };
}

async function resolveToken(
  deps: SetupDeps,
  opts: Options,
  url: string
): Promise<{ token?: string; note: string }> {
  if (opts.tokenStdin) return saveVerified(deps, url, deps.readStdin());

  const known = knownToken(url, deps.env);
  if (envValue(deps.env.BOTNOTE_TOKEN) && !envTokenIsFor(url, deps.env)) {
    deps.out(
      `BOTNOTE_TOKEN was not sent to ${url}: this environment is set up for another instance. If the token is for ${url}, set BOTNOTE_URL=${url} along with it.`
    );
  }
  let rejected = false;
  if (known) {
    const result = await probe(deps, url, known.token);
    // A trusted connection answers 200 for any token, so only a token the
    // server names is worth handing to the agents.
    if (result === "recognized" || (result === "accepted" && !isLoopbackUrl(url))) {
      return { token: known.token, note: `token from ${known.source}` };
    }
    rejected = result === "rejected";
  }
  const anonymous = await probe(deps, url);
  if (anonymous === "accepted" || anonymous === "recognized" || (anonymous === "unknown" && isLoopbackUrl(url))) {
    return { note: "no token needed, this machine is trusted" };
  }

  const why = rejected
    ? `The token from ${known!.source} was rejected by ${url}.`
    : `${url} needs an API token and none is saved for it.`;
  deps.out(why);
  if (!deps.interactive && !opts.yes) {
    throw new SetupError(
      "Nothing was changed: this run cannot ask for confirmation. Run it in a terminal, or pass --yes to apply the steps without a prompt."
    );
  }
  const approved = await requestDeviceToken(deps, url);
  if (approved) return saveVerified(deps, url, approved);

  const how = `Create a token in Settings -> API tokens (${url}/settings)`;
  if (!deps.interactive) {
    throw new SetupError(
      `${how}, then pipe it to \`botnote setup --token-stdin\`, save it with \`botnote login\`, or set BOTNOTE_TOKEN together with BOTNOTE_URL. Nothing was changed.`
    );
  }
  deps.out(`${how} and paste it here.`);
  return saveVerified(deps, url, await deps.ask("Token (bn_..., input hidden): ", { hidden: true }));
}

/** For --check: the token the agents should hold, without asking for one. */
async function tokenInUse(deps: SetupDeps, url: string): Promise<string | undefined> {
  const known = knownToken(url, deps.env);
  if (!known) return undefined;
  if (!isLoopbackUrl(url)) return known.token;
  return (await probe(deps, url, known.token)) === "recognized" ? known.token : undefined;
}

function pickAgents(opts: Options, ctx: AgentContext, out: SetupDeps["out"]): Agent[] {
  const found: Agent[] = [];
  const missing: string[] = [];
  for (const agent of AGENTS) {
    const why = agent.detect(ctx);
    const wanted = opts.agents.length === 0 || opts.agents.includes(agent.id);
    if (why && wanted) out(`Found ${agent.name} (${why})`);
    if (!why && wanted) missing.push(agent.name);
    if (wanted && (why || opts.agents.length > 0)) found.push(agent);
  }
  if (missing.length > 0) {
    out(`Not found: ${missing.join(", ")}${opts.agents.length > 0 ? " (configured anyway, --agent names it)" : ""}`);
  }
  return found;
}

function otherClients(target: Target): string {
  return target.token
    ? `Any other MCP client: npx add-mcp ${target.mcpUrl} --header 'Authorization: Bearer \${BOTNOTE_TOKEN}'`
    : `Any other MCP client: npx add-mcp ${target.mcpUrl}`;
}

function printPlan(out: SetupDeps["out"], name: string, plan: Plan): void {
  out("");
  out(`${name}:`);
  for (const step of plan.steps) out(`  - ${step.label}`);
  for (const note of plan.notes) out(`  note: ${note}`);
  for (const problem of plan.problems) out(`  cannot do: ${problem}`);
  if (plan.steps.length + plan.notes.length + plan.problems.length === 0) out("  nothing to do");
}

function applyPlans(
  deps: SetupDeps,
  ctx: AgentContext,
  plans: Array<{ agent: Agent; plan: Plan }>,
  after?: (agent: Agent) => void
): number {
  let failures = 0;
  try {
    for (const { agent, plan } of plans) {
      failures += plan.problems.length;
      if (plan.steps.length === 0) {
        after?.(agent);
        continue;
      }
      deps.out("");
      deps.out(`${agent.name}:`);
      let failed = false;
      for (const step of plan.steps) {
        try {
          step.run();
          deps.out(`  done    ${step.label}`);
        } catch (err) {
          deps.out(`  FAILED  ${step.label}`);
          deps.out(`          ${err instanceof Error ? err.message : String(err)}`);
          failed = true;
          failures++;
          break;
        }
      }
      if (!failed) after?.(agent);
    }
  } finally {
    writeRecords(deps.env, ctx.records);
  }
  return failures;
}

async function confirm(deps: SetupDeps, opts: Options, question: string): Promise<boolean> {
  if (opts.yes) return true;
  if (!deps.interactive) {
    throw new SetupError("Nothing was changed: pass --yes to apply these steps without a prompt.");
  }
  deps.out("");
  const answer = (await deps.ask(`${question} [Y/n] `)).trim().toLowerCase();
  return answer === "" || answer === "y" || answer === "yes";
}

async function setup(argv: string[], deps: SetupDeps): Promise<number> {
  const opts = parseOptions(argv);
  const { out, env } = deps;
  const ctx: AgentContext = {
    env,
    home: homeDir(env),
    exec: deps.exec,
    version: deps.version,
    records: readRecords(env)
  };

  if (opts.remove) {
    const agents = AGENTS.filter(
      (a) => ctx.records[a.id] && (opts.agents.length === 0 || opts.agents.includes(a.id))
    );
    if (agents.length === 0) {
      out("Nothing to remove: setup has not configured an agent on this machine.");
      return 0;
    }
    const plans = agents.map((agent) => ({ agent, plan: agent.remove(ctx) }));
    for (const { agent, plan } of plans) printPlan(out, agent.name, plan);
    if (!(await confirm(deps, opts, "Remove these?"))) {
      out("Nothing was changed.");
      return 1;
    }
    const failures = applyPlans(deps, ctx, plans, (agent) => delete ctx.records[agent.id]);
    out("");
    out(failures === 0 ? "Removed. The token saved by `botnote login` is untouched." : "Some steps failed; see above.");
    return failures === 0 ? 0 : 1;
  }

  const url = resolveUrl(opts, env);
  const target: Target = { url, mcpUrl: `${url}/mcp` };

  if (opts.check) {
    target.token = await tokenInUse(deps, url);
    out(`botnote ${deps.version}, daemon ${url}`);
    const agents = pickAgents(opts, ctx, () => {});
    if (agents.length === 0) {
      out("No supported agent found (looked for Claude Code, Codex and Cursor).");
      return 1;
    }
    let missing = 0;
    for (const agent of agents) {
      const status = agent.status(ctx, target);
      if (status.state !== "installed") missing++;
      out(`${agent.name}: ${status.state}`);
      for (const detail of status.details) out(`  ${detail}`);
    }
    if (missing > 0) out("Run `botnote setup` to fix this.");
    return missing === 0 ? 0 : 1;
  }

  out(`botnote setup ${deps.version}`);
  const agents = pickAgents(opts, ctx, out);
  if (agents.length === 0) {
    out("No supported agent found (looked for Claude Code, Codex and Cursor).");
    out(otherClients(target));
    return 1;
  }
  await checkReachable(deps, url);
  await waitForOwner(deps, url);
  await refuseInsideClaudeCode(deps, opts, ctx, agents, target);
  const auth = await resolveToken(deps, opts, url);
  target.token = auth.token;
  out(`Daemon ${url}: reachable, ${auth.note}`);

  const plans = agents.map((agent) => ({ agent, plan: agent.plan(ctx, target) }));
  for (const { agent, plan } of plans) printPlan(out, agent.name, plan);
  const stepCount = plans.reduce((n, p) => n + p.plan.steps.length, 0);
  const problemCount = plans.reduce((n, p) => n + p.plan.problems.length, 0);
  if (stepCount === 0) {
    out("");
    out(problemCount === 0 ? "Everything is already set up; nothing was changed." : "Nothing was changed.");
    out(otherClients(target));
    return problemCount === 0 ? 0 : 1;
  }
  if (!(await confirm(deps, opts, "Apply these steps?"))) {
    out("Nothing was changed.");
    return 1;
  }
  const failures = applyPlans(deps, ctx, plans);
  out("");
  out(
    failures === 0
      ? "Done. Start a new session in each agent to load botnote."
      : "Some steps could not be completed; see above. Running setup again retries only what is missing."
  );
  out(otherClients(target));
  return failures === 0 ? 0 : 1;
}

function ask(question: string, opts: { hidden?: boolean } = {}): Promise<string> {
  let muted = false;
  const output = new Writable({
    write(chunk, _encoding, done) {
      if (!muted) process.stdout.write(chunk);
      done();
    }
  });
  const rl = readline.createInterface({ input: process.stdin, output, terminal: true });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      if (opts.hidden) process.stdout.write("\n");
      resolve(answer);
    });
    muted = Boolean(opts.hidden);
  });
}

function defaultDeps(): SetupDeps {
  const env = process.env;
  return {
    env,
    exec: (file, args, opts) => {
      const res = spawnSync(file, args, {
        env,
        input: opts?.input,
        encoding: "utf8",
        stdio: [opts?.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
        timeout: 180_000
      });
      if (res.error) return { status: 1, stdout: "", stderr: res.error.message };
      return { status: res.status ?? 1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
    },
    fetch,
    out: (line) => process.stdout.write(`${line}\n`),
    interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    ask,
    readStdin: () => readFileSync(0, "utf8"),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    hostname: os.hostname(),
    version: VERSION
  };
}

/** Returns the process exit code. */
export async function runSetup(argv: string[], overrides: Partial<SetupDeps> = {}): Promise<number> {
  const deps = { ...defaultDeps(), ...overrides };
  try {
    return await setup(argv, deps);
  } catch (err) {
    deps.out(err instanceof Error ? err.message : String(err));
    return err instanceof UsageError ? 2 : 1;
  }
}

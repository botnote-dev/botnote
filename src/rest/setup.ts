import type { FastifyInstance, FastifyRequest } from "fastify";
import { envValue } from "../config.js";
import { lastAgentActivity } from "../service/agent_activity.js";
import { MCP_PATH } from "./mcp.js";
import { matchedRoute } from "./route_match.js";
import type { ServerContext } from "./server.js";

const HOST_PATTERN = /^(?:[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?|\[[0-9a-f:.]+\])(?::\d{1,5})?$/i;

/**
 * The origin the caller reached this daemon at. Host and scheme come from the
 * request; Fastify only believes x-forwarded-host / x-forwarded-proto from a
 * peer in BOTNOTE_TRUST_PROXY. A proxy that forwards the host but not the
 * scheme would yield http for an https site, so when BOTNOTE_PUBLIC_URL names
 * the same host its scheme wins. Returns null for a host header that is not a
 * plain host name: the value is echoed into text an agent acts on.
 */
export function publicOrigin(
  req: Pick<FastifyRequest, "host" | "protocol">,
  env: NodeJS.ProcessEnv = process.env
): string | null {
  const host = req.host?.trim().toLowerCase();
  if (!host || !HOST_PATTERN.test(host)) return null;
  const configured = envValue(env.BOTNOTE_PUBLIC_URL);
  if (configured) {
    try {
      const url = new URL(configured);
      if (url.host.toLowerCase() === host) return url.origin;
    } catch {
      // An unusable BOTNOTE_PUBLIC_URL is reported at boot; the request stands.
    }
  }
  return `${req.protocol === "https" ? "https" : "http"}://${host}`;
}

export function setupGuide(origin: string): string {
  return `# Set up botnote

You are a coding agent, and the user asked you to read this page and help
connect you to their botnote instance at ${origin}.

botnote is a task and memory store for coding agents. You keep the user's
projects, tasks, worklog and long-lived memories in it through MCP tools, and
the user follows along in the web UI at ${origin}.

Do the steps in order. Stop and tell the user when a step fails; the last
section says what to check.

## 1. Check that the owner account exists

    curl ${origin}/v1/auth/status

If the answer has \`"setupRequired": true\`, nobody has claimed this instance
yet and it refuses every other request. Ask the user to open
${origin}/login in a browser and create the owner account (email and
password), and wait until they say it is done. Never ask for the password and
never create the account for them.

## 2. Connect

Ask the user to run this themselves in a regular terminal on their machine, not
inside an agent session (needs Node 20 or later):

    npx botnote setup --url ${origin}

Do not run it for them: Claude Code refuses to register a server with an API
token this way from inside one of its own sessions.

It finds the agents installed on this machine (Claude Code, Codex, Cursor),
shows what it will change, and registers the botnote MCP server and plugin
for them. Options:

- \`--agent claude-code|codex|cursor\` limits it to one agent; repeat it for several.
- \`--yes\` skips the confirmation.
- \`--check\` changes nothing and reports whether each agent is connected.
- \`--remove\` undoes the setup.

On the machine that runs the instance the command may need nothing more. An
instance in Docker, or on another machine, asks for approval: the command
prints a link for the user to approve in their browser, or asks for an API
token in the terminal. Tell the user to expect that, and wait until they say
the command is done.

Never ask the user to paste a token or password into this conversation, and
never write one into a file in the repository.

## 3. Verify

Call the \`opening_brief\` MCP tool. When it answers with the workspace brief,
you are connected.

If you have no botnote tools, your MCP servers were loaded before the setup
ran. Ask the user to start a new session (or reload MCP servers) and to say:
"Use botnote to manage work in this repository". You can confirm the setup
itself with \`npx botnote setup --check\`.

## 4. Start tracking

1. Ask the user which repository or project botnote should track. Offer the
   repository you are working in as the default.
2. Call \`list_projects\`. If the project is not there, create it with
   \`create_project\`: a short uppercase key (for example \`WEB\`), a name, and one
   line describing it.
3. Create the first task with \`create_task\` in that project: what the user is
   working on right now, as a verb phrase, with \`status: "in_progress"\` and
   today's \`dueAt\` so it appears on Today's calendar immediately. Ask if you
   do not know.
4. Tell the user the task is visible at ${origin}.

From then on, call \`opening_brief\` at the start of every session, record
progress on a task with \`add_worklog\`, and store conclusions worth applying
again with \`remember\`.

## When a step fails

- \`npx\` is missing or Node is older than 20: ask the user to install Node 20
  or later, then run the command again.
- The command cannot reach ${origin}: check that the instance is running
  (\`curl ${origin}/health\` answers \`{"ok":true,...}\`) and that this machine can
  reach that address. An instance on another machine needs its public URL,
  not a loopback address.
- The command or a tool answers 403 \`setup_required\`: the owner account does
  not exist yet; go back to step 1.
- The command or a tool answers 401 \`unauthenticated\`: ask the user to run
  the setup command again and approve it in the browser.
- The command says it cannot run inside a Claude Code session: ask the user to
  run it in a regular terminal instead.
- The setup succeeded but the tools are still missing: the session is older
  than the setup. Start a new one.
- Anything else: show the user the exact error and stop. Do not edit agent
  configuration files by hand and do not look for credentials elsewhere.
`;
}

function mcpKey(req: FastifyRequest): string {
  return `${req.scope.workspaceId}:${req.scope.userId ?? ""}`;
}

export function registerSetupRoutes(
  app: FastifyInstance,
  ctx: Pick<ServerContext, "db">
): void {
  const mcpSeenAt = new Map<string, Date>();

  app.get("/setup.md", async (req, reply) => {
    const origin = publicOrigin(req);
    reply.header("cache-control", "no-store");
    reply.type("text/markdown; charset=utf-8");
    if (!origin) {
      return reply.code(400).send("The Host header of this request is not a valid host name.\n");
    }
    return setupGuide(origin);
  });

  // Runs after the auth hook, so only a caller the gate let in is counted.
  // Kept in memory: it is a hint for the first-run guide, and tokens and
  // agent writes still answer after a restart.
  app.addHook("onRequest", async (req) => {
    if (req.method === "POST" && matchedRoute(req) === MCP_PATH) mcpSeenAt.set(mcpKey(req), new Date());
  });

  app.get(
    "/v1/setup/status",
    {
      schema: {
        tags: ["settings"],
        summary: "When an agent last reached this instance for the caller, and how it is known."
      }
    },
    async (req) => {
      const stored = await lastAgentActivity(req.scope, ctx.db);
      const mcpAt = mcpSeenAt.get(mcpKey(req));
      const seen = mcpAt && (!stored || mcpAt > stored.at) ? { at: mcpAt, via: "mcp" as const } : stored;
      return { agentSeenAt: seen?.at ?? null, via: seen?.via ?? null };
    }
  );
}

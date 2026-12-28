import { Link, useSearchParams } from "react-router-dom";
import { useMe } from "../../api/hooks";
import { SelectField } from "../SelectField";
import { SetupCommand, CopyLine } from "./FirstRunGuide";
import { useAgentStatus } from "./useFirstRun";

const REPO = "https://github.com/botnote-dev/botnote";
const DOCS = "https://botnote.net/docs";
const CLIENTS = [
  { value: "claude", label: "Claude Code" },
  { value: "codex", label: "Codex" },
  { value: "cursor", label: "Cursor" },
  { value: "apps", label: "Claude or ChatGPT app" },
  { value: "mcp", label: "MCP" },
  { value: "cli", label: "CLI" },
  { value: "skills", label: "Skills CLI" }
];

function isLoopbackHost(hostname: string): boolean {
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1" || hostname === "[::1]";
}

export function ConnectSection() {
  const { data: status } = useAgentStatus();
  const { data: me } = useMe();
  const [params, setParams] = useSearchParams();
  const client = CLIENTS.find((c) => c.value === params.get("client"))?.value;
  const origin = window.location.origin;
  const endpoint = `${origin}/mcp`;
  const needsToken = Boolean(me) || !isLoopbackHost(window.location.hostname);
  const reachableFromApps = window.location.protocol === "https:" && !isLoopbackHost(window.location.hostname);

  const cursorMcpJson = JSON.stringify(
    {
      mcpServers: {
        botnote: needsToken
          ? { url: endpoint, headers: { Authorization: "Bearer <token>" } }
          : { url: endpoint }
      }
    },
    null,
    2
  );

  const steps: Record<string, [string, string][]> = {
    claude: [
      [
        "Install in Claude Code",
        "/plugin marketplace add botnote-dev/botnote\n/plugin install botnote@botnote"
      ],
      [
        needsToken
          ? "Enter this address when Claude Code asks for the botnote address."
          : "Enter this address when Claude Code asks for the botnote address, then start a new session. No token is needed.",
        origin
      ],
      ...(needsToken
        ? ([
            [
              "If this instance offers sign-in, approve the connection under /mcp in Claude Code. Otherwise register the server with an API token (replace <token>):",
              `claude mcp add --transport http --scope user botnote ${endpoint} --header "Authorization: Bearer <token>"`
            ]
          ] as [string, string][])
        : [])
    ],
    codex: [
      [
        "Install the skills plugin",
        `codex plugin marketplace add ${REPO}.git --sparse .agents/plugins --sparse plugins/botnote\ncodex plugin add botnote@botnote-plugins`
      ],
      needsToken
        ? [
            "Set BOTNOTE_TOKEN in your environment, then connect and restart Codex.",
            `codex mcp add botnote --url ${endpoint} --bearer-token-env-var BOTNOTE_TOKEN`
          ]
        : ["Register the MCP server, then restart Codex.", `codex mcp add botnote --url ${endpoint}`]
    ],
    cursor: needsToken
      ? [
          ["Add the marketplace, then install botnote@botnote-plugins.", REPO],
          ["In Plugins > Configure, set BOTNOTE_TOKEN and use this BOTNOTE_URL:", origin],
          ["Or register MCP directly in ~/.cursor/mcp.json (replace <token>):", cursorMcpJson]
        ]
      : [
          [
            "Add to ~/.cursor/mcp.json (Cursor's plugin requires an API token; local no-account instances connect directly via mcp.json):",
            cursorMcpJson
          ]
        ],
    apps: [
      ["Add a custom connector with this address, then approve the connection in your browser.", endpoint]
    ],
    mcp: [
      ["Streamable HTTP endpoint", endpoint],
      [
        "Generic installer (add-mcp)",
        needsToken
          ? `npx add-mcp ${endpoint} --header 'Authorization: Bearer \${BOTNOTE_TOKEN}'`
          : `npx add-mcp ${endpoint}`
      ],
      [
        needsToken
          ? "Windsurf, Zed, OpenCode, and other URL-based MCP clients (replace <token>):"
          : "Windsurf, Zed, OpenCode, and other URL-based MCP clients:",
        cursorMcpJson
      ],
      [
        "Claude Code (MCP only, without the plugin):",
        needsToken
          ? `claude mcp add --transport http botnote ${endpoint} --header "Authorization: Bearer <token>"`
          : `claude mcp add --transport http botnote ${endpoint}`
      ],
      [
        needsToken
          ? "Codex: set BOTNOTE_TOKEN and add to ~/.codex/config.toml"
          : "Codex: add to ~/.codex/config.toml",
        needsToken
          ? `[mcp_servers.botnote]\nurl = "${endpoint}"\nbearer_token_env_var = "BOTNOTE_TOKEN"`
          : `[mcp_servers.botnote]\nurl = "${endpoint}"`
      ]
    ],
    cli: [
      ["Run the setup wizard", `npx botnote setup --url ${origin}`],
      ["Install the optional CLI", "npm install -g botnote"],
      [`Sign in and enter ${origin} when prompted`, "botnote login"]
    ],
    skills: [
      ["Install workflow skills only. Connect MCP separately.", "npx skills add botnote-dev/botnote"],
      ["MCP endpoint", endpoint]
    ]
  };

  return (
    <>
      <section className="space-y-4 rounded-xl border border-kumo-line bg-kumo-base p-5">
        <h2 className="text-base font-semibold">Connect an agent</h2>
        <SetupCommand status={status} />
        <Link to="/setup" className="inline-block text-sm text-kumo-link hover:underline">
          Open setup guide
        </Link>
      </section>
      <section className="space-y-4">
        <SelectField
          label="Manual setup"
          placeholder="Choose a client or method"
          className="max-w-xs"
          options={CLIENTS}
          value={client ?? ""}
          onChange={(value) => setParams({ client: value }, { replace: true })}
        />
        {client && (
          <div className="space-y-5 rounded-xl border border-kumo-line bg-kumo-base p-5">
            {client === "apps" && !reachableFromApps && (
              <p className="text-sm text-kumo-subtle">
                The apps connect from their vendor's servers, which cannot reach this address. Give the instance a
                public https:// address first, or connect your coding agent with the command above.
              </p>
            )}
            {client === "apps" && (
              <p className="text-sm text-kumo-subtle">
                A connector brings the tools only. The skills and session hooks come with the plugin, which the command
                above installs on your machine.
              </p>
            )}
            {steps[client]?.map(([label, text]) => (
              <div className="space-y-2" key={label}>
                <p className="text-sm wrap-anywhere">{label}</p>
                <CopyLine label={`Copy: ${label}`} text={text} />
              </div>
            ))}
            <p className="text-sm text-kumo-subtle">
              <Link to="/settings/tokens" className="text-kumo-link">
                Create an API token
              </Link>{" "}
              for remote access. Trusted local connections can omit token settings.
            </p>
          </div>
        )}
        <div className="flex flex-wrap gap-x-4 gap-y-2 text-sm text-kumo-link">
          <a href={`${DOCS}/agents/updating`} target="_blank" rel="noreferrer">
            Plugin updates
          </a>
          <a href={`${DOCS}/reference/cli`} target="_blank" rel="noreferrer">
            CLI reference
          </a>
          <a href={`${DOCS}/agents/other-clients`} target="_blank" rel="noreferrer">
            MCP guide
          </a>
          <a href={`${DOCS}/agents/claude-chatgpt`} target="_blank" rel="noreferrer">
            Claude and ChatGPT apps
          </a>
        </div>
      </section>
    </>
  );
}

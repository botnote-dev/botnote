import { Link, useSearchParams } from "react-router-dom";
import { SelectField } from "../SelectField";
import { AgentPrompt, CopyLine } from "./FirstRunGuide";
import { useAgentStatus } from "./useFirstRun";

const REPO = "https://github.com/botnote-dev/botnote";
const DOCS = "https://botnote.net/docs";
const CLIENTS = [
  { value: "claude", label: "Claude Code" },
  { value: "codex", label: "Codex" },
  { value: "cursor", label: "Cursor" },
  { value: "mcp", label: "MCP" },
  { value: "cli", label: "CLI" },
  { value: "skills", label: "Skills CLI" }
];

export function ConnectSection() {
  const { data: status } = useAgentStatus();
  const [params, setParams] = useSearchParams();
  const client = CLIENTS.find((c) => c.value === params.get("client"))?.value;
  const origin = window.location.origin;
  const endpoint = `${origin}/mcp`;
  const steps: Record<string, [string, string][]> = {
    claude: [
      [
        "Install in Claude Code",
        "/plugin marketplace add botnote-dev/botnote\n/plugin install botnote@botnote"
      ],
      ["Set botnote_url to this address and supply botnote_token when prompted.", origin]
    ],
    codex: [
      [
        "Install the plugin",
        `codex plugin marketplace add ${REPO}.git --sparse .agents/plugins --sparse plugins/botnote\ncodex plugin add botnote@botnote-plugins`
      ],
      [
        "Set BOTNOTE_TOKEN in your environment, then connect and restart Codex.",
        `codex mcp add botnote --url ${endpoint} --bearer-token-env-var BOTNOTE_TOKEN`
      ]
    ],
    cursor: [
      ["Add the marketplace, then install botnote@botnote-plugins.", REPO],
      ["In Plugins > Configure, set BOTNOTE_TOKEN and use this BOTNOTE_URL:", origin]
    ],
    mcp: [
      ["Streamable HTTP endpoint", endpoint],
      [
        "Claude Code: replace <token> in ~/.claude.json",
        JSON.stringify(
          {
            mcpServers: {
              botnote: { type: "http", url: endpoint, headers: { Authorization: "Bearer <token>" } }
            }
          },
          null,
          2
        )
      ],
      [
        "Codex: set BOTNOTE_TOKEN and add to ~/.codex/config.toml",
        `[mcp_servers.botnote]\nurl = "${endpoint}"\nbearer_token_env_var = "BOTNOTE_TOKEN"`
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
      <section className="space-y-4 rounded-lg border border-kumo-line bg-kumo-base p-5">
        <h2 className="text-lg font-semibold">Connect an agent</h2>
        <AgentPrompt status={status} />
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
          <div className="space-y-5 rounded-lg border border-kumo-line bg-kumo-base p-5">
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
          <a href={`${DOCS}/agents`} target="_blank" rel="noreferrer">
            MCP guide
          </a>
        </div>
      </section>
    </>
  );
}

<div align="center">
  <a href="https://botnote.net">
    <img src="docs/images/logo.svg" alt="Botnote logo" width="72" height="72" />
  </a>

  <h1>botnote</h1>

  <p><strong>Open-Source Task Manager for Agents</strong></p>

  <p>
    Tasks, append-only worklogs, shared memory, and quarterly OKRs in one self-hosted workspace —<br />
    exposed to AI coding agents over MCP and to humans in a fast web app.
  </p>

  <p>
    <a href="https://github.com/botnote-dev/botnote/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/botnote-dev/botnote/ci.yml?branch=main&style=flat-square&label=CI" alt="CI" /></a>
    <a href="https://github.com/botnote-dev/botnote/releases"><img src="https://img.shields.io/github/v/release/botnote-dev/botnote?style=flat-square&color=0a7e83" alt="Latest release" /></a>
    <a href="LICENSING.md"><img src="https://img.shields.io/badge/license-AGPL--3.0%20%2F%20MIT-0a7e83?style=flat-square" alt="License: AGPL-3.0 / MIT" /></a>
    <a href="https://botnote.net/docs"><img src="https://img.shields.io/badge/docs-botnote.net-141515?style=flat-square" alt="Documentation" /></a>
    <a href="https://github.com/botnote-dev/botnote/stargazers"><img src="https://img.shields.io/github/stars/botnote-dev/botnote?style=flat-square&color=141515" alt="GitHub stars" /></a>
  </p>

  <p>
    <a href="https://botnote.net">Website</a> ·
    <a href="https://botnote.net/docs">Documentation</a> ·
    <a href="#quick-start">Quick Start</a> ·
    <a href="#agent-support">Agent Setup</a> ·
    <a href="https://botnote.net/docs/reference/mcp">MCP Reference</a>
  </p>
</div>

<br />

https://github.com/user-attachments/assets/84a02d59-5f53-4794-9c55-b10db21f82a6

## Why Botnote?

When you work with Claude Code, Codex, and Cursor across multiple projects, context fractures across chat histories, scratch files, and issue trackers. Every new session starts from zero, and you never have one clear picture of where every project stands.

**You don't fill Botnote in by hand.** Your coding agent reads a project's **Opening Brief** at session start, updates tasks and logs progress while it works, and records decisions worth keeping in **Memory**. You check **Today**, steer priorities on the board, and review OKRs in the web app.

### How Botnote compares

| Tool | What it's built for | How Botnote differs |
|---|---|---|
| **Linear** | Closed-source SaaS issue tracker for engineering teams | Open-source & self-hosted with unlimited tasks, built around the human-agent session loop (worklogs + pinned memory + opening brief) |
| **Jira / Plane** | Heavy sprint & multi-service enterprise trackers | One lightweight Node.js daemon + Postgres; zero sprint ceremony, fast enough for shared team projects and private personal work side by side |
| **Notion** | Free-form document wiki | Fixed, agent-friendly schema (`Tasks`, `Worklog`, `Memory`, `OKRs`) so agents stay tidy automatically instead of creating unstructured clutter |
| **`CLAUDE.md` / `AGENTS.md`** | Static repo conventions committed in Git | Complementary — keep static repo rules in Git, and put live cross-project state, tasks, worklogs, and team handoffs in Botnote |
| **Mem0 / `claude-mem`** | Background memory layers without a human task UI | Pairs human-readable, editable memories with tasks, worklogs, Today views, and boards in one workspace |

---

## Quick Start

### Option A: Let your agent install it

Paste this into Claude Code, Codex, or Cursor:

```text
Read https://botnote.net/install.md and install botnote
```

### Option B: Docker Compose setup

Requires **Docker Compose v2.20+**. Runs the daemon, web UI, REST API, Streamable HTTP MCP server, and Postgres (`pgvector`) on `http://127.0.0.1:4280`.

1. **Start Botnote** in an empty directory:

   ```bash
   curl -fsSLO https://raw.githubusercontent.com/botnote-dev/botnote/main/docker-compose.yml
   docker compose up -d
   ```

2. **Create your account** — open <http://127.0.0.1:4280> and choose an email and password. They stay on your instance.

3. **Connect your coding agents** — run this yourself in a regular terminal, not inside an agent session (needs Node.js 20+):

   ```bash
   npx botnote setup --url http://127.0.0.1:4280
   ```

   It finds Claude Code, Codex, and Cursor on your machine and prints a link. Open the link, enter a name for the token, and click **Approve**. Back in the terminal, confirm the listed changes to add the MCP server, workflow skills, and session hooks.

4. **Track your first project** — start a new agent session in your repository and send:

   ```text
   Use botnote to manage work in this repository
   ```

   Your agent creates the project and first task, and the web app switches immediately to your live workspace.

**Upgrading?** `docker compose up -d` alone keeps the image you already have. In the same directory, run `docker compose pull && docker compose up -d`. See [Upgrading](https://botnote.net/docs/self-hosting/upgrading).

> Need bare-metal Node.js + Postgres, HTTPS on your own domain, or Coolify/reverse-proxy setup? See the [Self-Hosting Guide](https://botnote.net/docs/self-hosting).

---

## Agent Support

Every connected agent shares the exact same projects, tasks, worklogs, and memories — finish half a feature in Claude Code on Friday, pick up the exact task in Codex on Monday.

| Agent / Client | Integration | Setup Guide |
|---|---|---|
| **Claude Code** | Bundled plugin (Streamable HTTP MCP + workflow skills + session hooks) | [Claude Code guide](https://botnote.net/docs/agents/claude-code) |
| **Codex** | Bundled skills plugin + Streamable HTTP MCP | [Codex guide](https://botnote.net/docs/agents/codex) |
| **Cursor** | Bundled plugin (Streamable HTTP MCP + workflow skills) | [Cursor guide](https://botnote.net/docs/agents/cursor) |
| **claude.ai, Claude Desktop & ChatGPT** | Custom connector with browser sign-in; the tools on every device, Claude Code included | [Claude and ChatGPT apps](https://botnote.net/docs/agents/claude-chatgpt) |
| **OpenCode, Antigravity & any MCP client** | Direct Streamable HTTP MCP at `https://<your-host>/mcp` + CLI (`botnote`) | [Other MCP clients](https://botnote.net/docs/agents/other-clients) |

---

## Core Primitives

### 1. Projects & Tasks

Organize work across shared team projects and private personal lists. Tasks carry readable `KEY-SEQ` IDs (`TRAIL-42`), statuses, priorities, due dates, sub-tasks, dependency links, recurring schedules, assignees, and Inbox notifications.

<p align="center">
  <img src="docs/images/project.png" alt="Botnote project Kanban board with tasks, priorities, tags, and assignees" width="100%" />
</p>

### 2. Worklog & Opening Brief

Instead of re-reading sprawling chat transcripts, agents append short **worklog** entries to a task as they go — what changed, what is next, and what is blocked. At the start of any session, `opening_brief` returns the project summary, pinned memories, active tasks, and latest worklog entries in one compact call.

### 3. Shared Memory & Hybrid Search

Decisions, conventions, and gotchas live as plain, human-editable notes right alongside the tasks they belong to. Pin critical rules so every session sees them automatically; find everything else with **hybrid retrieval** (Postgres BM25 full-text search + `pgvector` semantic similarity + time decay). Works locally out of the box with zero API keys (BM25), with optional embeddings configurable in **Settings → Search**.

<p align="center">
  <img src="docs/images/memory.png" alt="Botnote project Memory view showing pinned decisions and searchable project notes" width="100%" />
</p>

### 4. Quarterly OKRs & Structured Reviews

Keep long-term direction aligned with day-to-day agent execution: quarterly Objectives ranked by tier (`P0`–`P3`), monthly Key Results scored `0–100%` with linked `KEY-SEQ` tasks, and structured weekly/monthly Review scorecards (Summary, Outcomes, Top 5, Blockers, and Decisions).

<p align="center">
  <img src="docs/images/okr.png" alt="Botnote OKR view showing quarterly score summary, Objectives, and percentage-scored Key Results" width="100%" />
</p>

---

## Self-Hosting & Data Ownership

- **Tiny footprint**: one Node.js 20+ daemon (`botnote-server`) + Postgres 16+ with `pgvector`.
- **Multi-user ready**: email/password accounts, invite links, owner/admin/member roles, assignees, Inbox notifications, and per-project `private` / `shared` visibility.
- **No lock-in**: everything lives in your Postgres database and exports/imports anytime as portable JSON Lines (`GET /v1/export`, `POST /v1/import`).
- **Full API surface**: Web UI, CLI (`botnote`), Streamable HTTP MCP (`/mcp`), and JSON REST API (`/v1/*`, optional OpenAPI Swagger UI).

---

## Documentation

Full documentation is hosted at **[botnote.net/docs](https://botnote.net/docs)** (also mirrored in [`docs/user/`](docs/user/index.mdx) and available as [`llms.txt`](https://botnote.net/docs/llms.txt) for agents):

| Topic | Guides |
|---|---|
| **Getting Started** | [Quickstart](https://botnote.net/docs/quickstart) · [How Botnote works](https://botnote.net/docs/how-it-works) · [Web app tour](https://botnote.net/docs/app) |
| **Agents & MCP** | [Connect an agent](https://botnote.net/docs/agents) · [Working with agents](https://botnote.net/docs/agents/working-with-agents) · [MCP tools](https://botnote.net/docs/reference/mcp) |
| **Core Concepts** | [Tasks](https://botnote.net/docs/concepts/tasks) · [Worklog](https://botnote.net/docs/concepts/worklog) · [Memory](https://botnote.net/docs/concepts/memory) · [Opening brief](https://botnote.net/docs/concepts/opening-brief) · [Search](https://botnote.net/docs/concepts/search) · [Recurring tasks](https://botnote.net/docs/concepts/recurring-tasks) · [OKRs](https://botnote.net/docs/concepts/okrs) |
| **Teams & Self-Hosting** | [Members & accounts](https://botnote.net/docs/teams) · [Docker](https://botnote.net/docs/self-hosting/docker) · [Custom domain](https://botnote.net/docs/self-hosting/domain) · [Semantic search](https://botnote.net/docs/self-hosting/embeddings) · [Security](https://botnote.net/docs/self-hosting/security) · [Backups](https://botnote.net/docs/self-hosting/backups) |
| **Reference** | [CLI](https://botnote.net/docs/reference/cli) · [REST API](https://botnote.net/docs/reference/rest-api) · [Export format](https://botnote.net/docs/reference/export-format) |

---

## Packages

| Package | Contents | License |
|---|---|---|
| [`botnote`](packages/cli) | CLI, `botnote setup`, and Streamable HTTP MCP handler | MIT |
| `botnote-server` | Daemon: REST API, web UI, Postgres storage, background jobs | AGPL-3.0-only |

Only using MCP? You don't need either npm package on client machines — agents connect directly to your daemon's `/mcp` endpoint over Streamable HTTP.

---

## Development

Requires **Node.js 20+**, **pnpm 10**, and **Docker** (`docs-site/` requires Node 22.19+).

```bash
# 1. Start local Postgres (port 55434, pgvector enabled)
docker compose -f docker-compose.dev.yml up -d

# 2. Install dependencies
pnpm install

# 3. Run migrations
DATABASE_URL=postgres://botnote:botnote@127.0.0.1:55434/botnote pnpm db:migrate

# 4. Start the daemon (add BOTNOTE_ENABLE_SWAGGER=1 for Swagger UI at /docs)
DATABASE_URL=postgres://botnote:botnote@127.0.0.1:55434/botnote pnpm dev
```

### Tests

Tests require a disposable database whose name contains `test`:

```bash
docker exec botnote-postgres createdb -U botnote botnote_test || true
DATABASE_URL=postgres://botnote:botnote@127.0.0.1:55434/botnote_test pnpm db:migrate
BOTNOTE_TEST_DATABASE_URL=postgres://botnote:botnote@127.0.0.1:55434/botnote_test pnpm test

# Web UI tests & docs validation
pnpm --dir web test
pnpm --dir docs-site check
```

See [CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md) for codebase architecture, MIT/AGPL boundary rules, and pull request guidelines.

---

## License

Botnote is licensed per directory (see [LICENSING.md](LICENSING.md)):

- The daemon and web app (`src/`, `web/`, `docs-site/`, and everything not listed below) are licensed under [GNU Affero General Public License v3.0 only](LICENSE).
- The CLI, MCP server (`packages/cli/`), and editor plugins, skills, and marketplace manifests (`plugins/`, `.claude-plugin/`, `.cursor-plugin/`, `.agents/`) are licensed under the [MIT License](packages/cli/LICENSE).

Clients talking to the daemon over HTTP or MCP are not affected by the AGPL. Releases up to and including `v0.2.16` were published entirely under MIT and remain available under MIT.

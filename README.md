# botnote

Notion for bots. One small daemon on top of Postgres that stores projects, tasks, worklogs, and memory — and exposes them to AI coding agents via MCP and to people via a web app, CLI, and REST API.

## Why

Agents work best with one stable, queryable, write-friendly source of truth — not a stack of Notion + Jira + Slack + scratch files. You do not fill botnote in by hand: your coding agent reads it at session start, tracks tasks and progress while it works, and records decisions worth keeping. You follow progress and adjust priorities in the web app.

Three core primitives:

1. **Projects & tasks** — projects with a one-line description (so agents pick the right one), tasks with `KEY-SEQ` IDs, status, priority, due dates, sub-tasks, blockers, recurring rules, and quarterly OKRs.
2. **Worklog** — append-only progress entries on a task: what happened, what is next, what is blocking. The opening brief bundles the project description, pinned memory, open tasks, and the latest worklog of each in-progress task so the next session resumes where the last one stopped.
3. **Memory** — reusable conclusions (`kind = note`): decisions and their reasons, conventions, preferences, and gotchas. Project-level or workspace-wide, optionally pinned, found by hybrid retrieval (BM25 + vector + time decay).

## Quick start

1. Start an instance with Docker Compose (the daemon plus its Postgres with `pgvector`):

   ```bash
   curl -fsSLO https://raw.githubusercontent.com/botnote-dev/botnote/main/docker-compose.yml
   docker compose up -d        # web UI, REST and MCP on http://127.0.0.1:4280
   ```

2. Open <http://127.0.0.1:4280>. An empty instance shows the first-run guide.

   <!-- screenshot: first-run guide -->
   ![The first-run guide: one sentence to copy to your agent](docs/images/first-run.png)

3. Paste the sentence from the guide into Claude Code, Codex, or Cursor inside the repository you are working on:

   ```text
   Read http://127.0.0.1:4280/setup.md and set up botnote
   ```

   The agent reads `/setup.md` and runs `npx botnote setup --url http://127.0.0.1:4280`, which connects the agents on your machine (MCP server, workflow skills, and session hooks).

4. Tell the agent what to track:

   ```text
   Use botnote to manage work in this repository
   ```

   It creates the project and the first task, and the page turns into your task view.

## Documentation

Full usage and self-hosting docs live in [`docs/user/`](docs/user/index.mdx) (built by [`docs-site/`](docs-site/README.md) for <https://botnote.net/docs>):

| Topic | In this repository |
|---|---|
| Quickstart & mental model | [Quickstart](docs/user/quickstart.mdx) · [How botnote works](docs/user/how-it-works.mdx) |
| Connect & work with agents | [Connect an agent](docs/user/agents/index.mdx) · [Claude Code](docs/user/agents/claude-code.mdx) · [Codex](docs/user/agents/codex.mdx) · [Cursor](docs/user/agents/cursor.mdx) · [Working with agents](docs/user/agents/working-with-agents.mdx) |
| Concepts | [Projects](docs/user/concepts/projects.mdx) · [Tasks](docs/user/concepts/tasks.mdx) · [Worklog](docs/user/concepts/worklog.mdx) · [Memory](docs/user/concepts/memory.mdx) · [Opening brief](docs/user/concepts/opening-brief.mdx) · [Search](docs/user/concepts/search.mdx) · [Recurring tasks](docs/user/concepts/recurring-tasks.mdx) · [OKRs](docs/user/concepts/okrs.mdx) |
| Web app & teams | [Web app tour](docs/user/app/index.mdx) · [Inbox](docs/user/app/inbox.mdx) · [Members and accounts](docs/user/teams/index.mdx) · [Sharing and visibility](docs/user/teams/sharing.mdx) |
| Self-hosting | [Overview](docs/user/self-hosting/index.mdx) · [Your own domain](docs/user/self-hosting/domain.mdx) · [Configuration](docs/user/self-hosting/configuration.mdx) · [Security](docs/user/self-hosting/security.mdx) · [Backups](docs/user/self-hosting/backups.mdx) |
| Reference | [CLI](docs/user/reference/cli.mdx) · [MCP tools](docs/user/reference/mcp.mdx) · [REST API](docs/user/reference/rest-api.mdx) · [Export format](docs/user/reference/export-format.mdx) |

## Packages

This repository ships two npm packages:

| Package | Contents | License |
|---|---|---|
| [`botnote`](packages/cli) | CLI, `botnote setup`, and the MCP handler mounted at `/mcp` | MIT |
| `botnote-server` | The daemon: REST API, web UI, Postgres storage, background jobs | AGPL-3.0-only |

Only using MCP? You do not need either npm package on client machines — agents connect directly to your daemon's `/mcp` endpoint over Streamable HTTP.

## Development

Working on botnote itself requires Node 20+, pnpm, and Docker (the docs site needs Node 22.19+).

```bash
# 1. Spin up Postgres (port 55434, pgvector extension)
docker compose -f docker-compose.dev.yml up -d

# 2. Install deps
pnpm install

# 3. Apply schema
DATABASE_URL=postgres://botnote:botnote@127.0.0.1:55434/botnote pnpm db:migrate

# 4. Boot REST (add BOTNOTE_ENABLE_SWAGGER=1 for Swagger UI at http://localhost:4280/docs)
DATABASE_URL=postgres://botnote:botnote@127.0.0.1:55434/botnote pnpm dev
```

Embeddings are optional. Set `OPENAI_API_KEY` to enable hybrid (BM25 + cosine) search; without it, search is BM25-only.

### Tests

Tests must run against a disposable database whose name contains `test`:

```bash
docker compose -f docker-compose.dev.yml up -d
docker exec botnote-postgres createdb -U botnote botnote_test || true

DATABASE_URL=postgres://botnote:botnote@127.0.0.1:55434/botnote_test pnpm db:migrate
BOTNOTE_TEST_DATABASE_URL=postgres://botnote:botnote@127.0.0.1:55434/botnote_test pnpm test
```

### Docs site

```bash
pnpm --dir docs-site install
pnpm --dir docs-site dev       # http://localhost:4321/docs
pnpm --dir docs-site check     # validate links and frontmatter
pnpm --dir docs-site build     # static output in docs-site/dist/
```

### Releasing

Releases publish from CI via OIDC trusted publishing — never run `npm publish` locally:

```bash
pnpm version patch -m "Release %s"   # bumps both packages + plugin manifests, commits, tags
git push --follow-tags               # triggers publish-npm.yml and publish-image.yml
```

See [AGENTS.md](AGENTS.md) for codebase conventions and [docs/releasing.md](docs/releasing.md) for release details.

## License

The license depends on the directory:

- The daemon, `botnote-server` (`src/`, `web/`, `docs-site/`, and everything not listed below), is licensed under the [GNU Affero General Public License v3.0 only](LICENSE).
- The CLI and MCP server, `botnote` (`packages/cli/`), and the editor plugin, skills, and marketplace manifests (`plugins/`, `.claude-plugin/`, `.cursor-plugin/`, `.agents/`) are licensed under the [MIT License](packages/cli/LICENSE).

Clients that only talk to the daemon over HTTP or MCP are not affected by the AGPL. Releases up to and including v0.2.16 were published entirely under MIT and stay available under MIT. See [LICENSING.md](LICENSING.md) for details.

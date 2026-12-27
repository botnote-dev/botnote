# AGENTS.md — botnote codebase

Imperative conventions for any agent working on the botnote codebase itself.
(botnote itself stores no per-project AGENTS.md: a project carries a one-line
`description`, and conventions for agents live in pinned notes.)

## Critical

- NEVER commit `.env` or any file containing `OPENAI_API_KEY` or
  `DATABASE_URL` with real credentials.
- NEVER skip git hooks (`--no-verify`).
- ALWAYS run `pnpm typecheck` before committing.
- ALWAYS write idempotent migrations — `IF NOT EXISTS` on indexes,
  `CREATE OR REPLACE` on functions.

## Stack

- Node 20+, TypeScript ESM, pnpm
- Postgres 16+ + pgvector + tsvector, accessed via drizzle-orm + node-postgres
- Fastify 5 for REST, `@modelcontextprotocol/sdk` for MCP
- zod for runtime validation
- vitest for tests

## Layout

One repo, two npm packages (see `LICENSING.md`):

```
src/                # npm `botnote-server` (repo root package), AGPL-3.0-only
  db/               # drizzle schema + migrations + connection
  service/          # business logic — no transport, no IO besides db + openai
  rest/             # fastify routes — thin wrappers over service/
  cli.ts            # daemon entry point (bin `botnote-server`): REST + web + jobs
web/                # web UI served by the daemon, AGPL-3.0-only, own lockfile
packages/cli/       # npm `botnote`, MIT
  src/bin.ts        # `botnote` CLI; `serve` launches botnote-server
  src/mcp/          # MCP server — an HTTP client of the REST API, exported as
                    # the Streamable HTTP handler the daemon mounts at /mcp
plugins/botnote/    # Claude Code / Codex / Cursor plugin + skills, MIT
```

REST and MCP MUST share the service layer: MCP tools call the REST API, which
calls `src/service/`. Do not duplicate business logic in either transport.

The package boundary is one-way. `packages/cli/` MUST NOT import from `src/`:
MIT code that pulls in AGPL code stops being MIT-distributable. The daemon may
use the MIT package, but only as the npm dependency `botnote` through its
public entry points (`botnote/mcp`), never by relative path into
`packages/cli/`. Shared constants (for example the default port) are still
duplicated on purpose and pinned equal by a test.

## Schema rules

- `entities` is the single multi-kind table. Do not split per kind.
- Every write MUST set `actorKind` (agent | human | system).
- Every write MUST accept `idempotencyKey`. Re-writes with the same key
  return the existing record unchanged.
- `body_tsv` is a generated column from `body`. Do not write it directly.
- `body_vec` is populated async via the embedding worker. NULL is a valid
  intermediate state.

## Visibility rules

- A project is private to its owner or shared with every member. Content
  outside a project belongs to its author. See `docs/multi-user-design.md`.
- Every query on `entities` or `projects` in `src/service/` MUST apply
  `entityInScope` / `entityVisible` / `projectVisible` from
  `src/service/scope.ts` next to the workspace filter. Never filter by
  `workspace_id` alone.
- A new read route MUST be added to the sweep in `tests/members.test.ts`.
- NEVER build a request `Scope` without `userId`. Only background jobs run
  unrestricted.
- An instance without an owner account serves only `PUBLIC_ROUTES` and the web
  app; everything else answers `403 setup_required`. NEVER add a mode that
  serves data without an account.

## Search rules

- Hybrid retrieval default: RRF over BM25 + cosine + time decay.
- Single-query latency target: < 50ms at 10k entities.
- If `OPENAI_API_KEY` missing, fall back to BM25-only. Log a warning.
  Never throw on missing embedding.

## MCP rules

- All tools MUST set MCP 2025-03-26 annotations
  (`readOnlyHint`, `idempotentHint`, `destructiveHint`, `openWorldHint`).
- Tool descriptions are agent-facing. Keep them imperative, < 3 sentences.
- Expose `opening_brief` as both a tool AND a resource. The resource is
  what gets auto-injected when an MCP client opens a session.
- `/mcp` on the daemon (Streamable HTTP, stateless) is the only MCP transport.
  There is no stdio server; do not add one.
  `/mcp` goes through the same auth gate as `/v1`, and every REST call a tool
  makes is replayed in-process with the caller's credentials and peer address.
  NEVER give those inner calls an identity of their own.
- An OAuth access token (`bno_`) is accepted on `/mcp` and on those replayed
  calls (`isMcpToolCall`), nowhere else. NEVER accept one on `/v1` directly: a
  connection may do what the tools do and no more.
- A connection is approved on the consent page only (`/oauth/authorize`,
  served by `/v1/oauth/authorize*`). Those routes answer a browser session:
  NEVER an API token, another connection or a trusted loopback caller. The
  page MUST NOT open an address the server names unless the person pressed
  Approve or Deny: anyone can register a client.
- A client may name itself by the URL of a metadata document, which the daemon
  then fetches on a stranger's word. That request MUST go through
  `src/rest/cimd_fetch.ts`: public addresses only, the connection pinned to the
  addresses that were checked, no redirects, small and brief. NEVER fetch an
  address a client supplied any other way, and NEVER put text taken from such
  a document into a message shown to a person, beyond the app's name.

## Plugin rules

- `plugins/botnote/` is one directory that Claude Code, Codex and Cursor all
  read. Each agent's MCP entry lives in that agent's own manifest folder.
  NEVER put a `.mcp.json` at the plugin root: Codex reads one there whatever
  its manifest says.
- The Claude Code entry takes its address from the one `userConfig` option,
  `instance_url`. That option is required and MUST NOT get a default: left
  unfilled it keeps the server from loading, while a default would give
  everyone whose instance is elsewhere a second connection on the day the
  plugin updates.
- The Claude Code entry MUST NOT carry a token: when an `Authorization` header
  is refused, Claude Code reports a failure and does not fall back to sign-in.
- Skills and the curator name tools without a prefix. The hooks MUST recognise
  every name Claude Code gives a botnote tool (`TOOL_RE` in
  `plugins/botnote/scripts/session-hook.mjs`).
- A hook sends the saved token only to the instance it was saved for.

## Testing

- Every service operation needs a unit test for happy path + idempotency.
- Tests MUST use `BOTNOTE_TEST_DATABASE_URL`. Never run tests against a live
  database. The helper refuses database names that do not contain `test`.
- E2E smoke lives in `tests/e2e.test.ts`. Spawn the daemon against a throwaway
  Postgres database, exercise both REST and MCP transports, assert behavior
  matches.

## Releasing

Releases publish from CI, never from a developer machine.

```bash
pnpm version patch -m "Release %s"   # bumps both packages + all plugin manifests, commits, tags
git push --follow-tags               # the v* tag triggers the publish
```

Pushing a `v*` tag runs `.github/workflows/publish-npm.yml`, which typechecks,
runs the full test suite against a throwaway Postgres, builds, and publishes
`botnote` (packages/cli) and then `botnote-server` (repo root) to npm via
**OIDC trusted publishing** — no npm token anywhere in the pipeline. A package
whose version is already on npm is skipped, so a failed run can be re-run.
When npm and the Docker image are both out, `github-release.yml` creates the
GitHub release from the titles of the merged PRs. Do not create it by hand.

- NEVER run `npm publish` locally. Dev machines hold no npm publish credential
  and must not acquire one.
- A local publish failure is expected and means nothing. npm masks "not
  authorized to write this package" as `404 Not Found - PUT`, which reads like
  a missing package and invites a long wrong-way debugging detour into tokens,
  2FA, and package access policy. Do not take that bait.
- To check whether a release shipped, look at CI, not at local npm auth:

```bash
gh run list --workflow=publish-npm.yml --limit 5
npm view botnote version
npm view botnote-server version
```

- The registry manifest updates before the tarball finishes propagating to the
  CDN, so `npx botnote@<version>` can 404 for a few minutes after a successful
  publish. That is not a failed release.
- Releasing is also the deploy. The same `v*` tag runs
  `.github/workflows/publish-image.yml`, which pushes the image and makes the
  production host pull it (see `docs/deployment.md`). NEVER run
  `scripts/deploy.sh` to ship a release: it targets the retired Mac instance.
- To check whether a deploy landed:

```bash
gh run list --workflow=publish-image.yml --limit 3
curl -fsS https://mert.botnote.net/health
```

## CI and dependencies

- Pin every third-party GitHub Action to a full 40-character commit SHA, with
  the version in a trailing comment (`uses: actions/checkout@<sha> # v6.1.0`).
  Look the SHA up (`gh api repos/<owner>/<repo>/commits/<tag> --jq .sha`);
  NEVER write one from memory.
- CI runs `pnpm audit --prod --audit-level high` for the root workspace and for
  `web/`. Clear a finding by upgrading the dependency, not by ignoring the
  advisory.
- NEVER install a tool at an unpinned version (`@latest`) in a workflow that
  publishes.

## Style

- No comments unless WHY is non-obvious. Names carry meaning.
- No commented-out code. Delete or commit.
- No `console.log` outside the entry points (`src/cli.ts`, `packages/cli/src/bin.ts`).
  Use the fastify logger, or stderr in the MCP server.
- Errors: throw typed errors from service/, transports translate to
  HTTP status / MCP error codes.

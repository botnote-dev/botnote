# Deployment — production instance

How the maintainer's own instance at <https://mert.botnote.net> is served, and
how new code reaches it. Production moved from a Mac (launchd) to a VPS on
2026-11-24. It runs on exactly the public setup described in
[`self-hosting.md`](self-hosting.md): the published image and
`docker-compose.yml`, nothing private.

> Secrets (database password, deploy webhook token) live only
> in the Coolify resource and in GitHub repository secrets. Never copy their
> real values into this repo.

## Architecture

```
Internet
   │  https://mert.botnote.net
   ▼
Reverse proxy managed by Coolify  (routes the host name to the stack)
   ▼
botnote service  (image ghcr.io/botnote-dev/botnote-server, port 4280)
   ├─ REST API + /mcp     (Fastify)
   ├─ static web UI       (served from the image)
   └─ migrations on boot
   │
   ▼
Postgres service  (pgvector image from the same Compose file)
```

The VPS is a remote server managed by a Coolify instance that runs on another
machine. The stack is a Docker Compose resource in Coolify. Coolify pulls the
prebuilt image; nothing is ever built on the VPS.

`docker-compose.yml` trusts no reverse proxy by default, so the Coolify
resource has to set `BOTNOTE_TRUST_PROXY` to the subnet of the Docker network
that Coolify's proxy shares with the stack. Without it the instance still
serves, but every visitor counts as one client for rate limiting. See "Tell
botnote which proxy to trust" in
[`user/self-hosting/reverse-proxy.mdx`](user/self-hosting/reverse-proxy.mdx).

The apex `botnote.net` no longer serves the app.

## Deploy a new version

There is no manual deploy step. A release is the deploy:

```bash
pnpm version patch -m "Release %s"
git push --follow-tags
```

Pushing the `v*` tag runs two workflows:

- `publish-npm.yml` publishes `botnote` and `botnote-server` to npm.
- `publish-image.yml` builds and pushes the image to GHCR, then calls the
  Coolify webhook stored in the `DEPLOY_WEBHOOK_URL` and
  `DEPLOY_WEBHOOK_TOKEN` repository secrets. Coolify pulls the new image and
  restarts the stack.

Cycle for every change: branch in the dev checkout → PR → CI green → merge →
release tag → CI deploys. This instance is the only test environment, so keep
changes small and ship them the day they merge.

Each deploy restarts the whole stack, Postgres included, so the instance is
unavailable for about a minute.

### Check that a deploy landed

```bash
gh run list --workflow=publish-image.yml --limit 3
curl -fsS https://mert.botnote.net/health      # "version" must match the tag
```

The image build takes several minutes, and `/health` does not answer while the
stack restarts. An empty reply right after the workflow finishes is the
restart, not a failed deploy.

### Redeploy without a release

```bash
gh workflow run publish-image.yml -f deploy=true
```

This calls the same webhook, so the host pulls whatever tag it tracks. A run
from a branch publishes only a `sha-` image tag and never moves `latest` or a
released version.

### Roll back

Set `BOTNOTE_VERSION` on the Coolify resource to the previous version and
redeploy. Schema is not rolled back: migrations are expand-only (new columns
with defaults, new indexes, `IF NOT EXISTS`), so the previous release keeps
working on the newer schema. That is the rule that makes rollback safe; do not
write a migration that breaks it.

The webhook URL has to make the host pull the image, not only restart it. See
"Redeploying from CI" in [`self-hosting.md`](self-hosting.md) for the Coolify
endpoint that does.

## Database and backups

- The database is the only state. It lives in the Compose stack's Postgres
  volume on the VPS.
- Schema is applied by the migration runner on every daemon start
  (`src/db/migrate.ts`, tracked in the `_migrations` table).
- Coolify backs the database up every day at 03:00 UTC: a database backup
  schedule on the service's **Backups** page dumps the `postgres` container
  and uploads the dump to the S3 storage configured in Coolify (Cloudflare
  R2). It keeps 2 dumps on the VPS and 14 in R2.
- The dumps are `pg_dump` custom-format archives (`.dmp`), so they restore
  with `pg_restore`, not with `scripts/restore.sh`:

```bash
createdb botnote_restore
pg_restore --no-owner --no-privileges -d botnote_restore pg-dump-botnote-<id>.dmp
```

- The target needs Postgres 17 with the `vector` extension available. Verified
  on 2026-12-01 by restoring a downloaded dump into an empty local database and
  comparing row counts.
- To check that backups are running, open the service's **Backups** page and
  look at the latest execution. The schedule's "Missing backup alert after" is
  2 days: after that long without an execution, Coolify notifies through the
  backup failure channels (email).
- `scripts/backup.sh` and `scripts/restore.sh`, described in "Backup and
  restore" in [`self-hosting.md`](self-hosting.md), are the path for
  self-hosters without Coolify. Production does not use them.

## Checkouts on the maintainer's machines

- `/Users/jianhua/botnote-dev` on the MacBook is the development checkout. All
  branches and PRs start here.
- The Claude Code plugin installs from the GitHub marketplace, not from a
  local checkout.

## Legacy Mac instance (rollback copy)

The previous production ran on a Mac mini: a launchd agent
`com.botnote.daemon` serving `dist/cli.js` on port 4280 from
`/Users/jianhua/botnote`, a Postgres container on `127.0.0.1:55434`, and a
Cloudflare Tunnel in front.

- The daemon and its nightly backup job are stopped and disabled.
- The tunnel no longer has an ingress rule for `botnote.net`.
- The old database container (`botnote-postgres`) is the only rollback copy
  left. The dump directory `~/botnote-backups/` and the development checkout
  on that machine were deleted on 2026-12-04, once the VPS backups had been
  restored successfully.

Two scripts still target that instance and do nothing for the VPS:

- `scripts/deploy.sh` checks out a tag in the Mac checkout and restarts the
  launchd daemon. Do not use it to ship a release.
- `scripts/verify-migration.sh` rehearses migrations against a dump of the
  Mac's Postgres container. Until it is pointed at a dump from the VPS, it
  tests the rollback copy, not current production data.

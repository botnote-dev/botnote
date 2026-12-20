# Self-hosting botnote

The self-hosting documentation has moved into [`docs/user/self-hosting/`](user/self-hosting/index.mdx) (published at <https://botnote.net/docs/self-hosting>):

- [Overview](user/self-hosting/index.mdx) — choosing a setup, requirements, and architecture
- [Run on one machine](user/self-hosting/docker.mdx) — local Docker Compose on `127.0.0.1:4280`
- [Your own domain with HTTPS](user/self-hosting/domain.mdx) — bundled Caddy with automatic TLS
- [Behind an existing proxy](user/self-hosting/reverse-proxy.mdx) — nginx, Caddy, Cloudflare Tunnel, Traefik, Coolify, Dokploy
- [External Postgres](user/self-hosting/postgres.mdx) — managed or existing Postgres 16+ with `pgvector`
- [Run without Docker](user/self-hosting/without-docker.mdx) — `npx botnote-server` / `botnote serve` with `systemd` or `launchd`
- [Configuration reference](user/self-hosting/configuration.mdx) — every daemon and Compose environment variable
- [Authentication and security](user/self-hosting/security.mdx) — auth enforcement, loopback trust, proxies, rate limits, and password resets
- [Semantic search](user/self-hosting/embeddings.mdx) — built-in local ONNX, OpenAI, Ollama, and OpenAI-compatible embeddings
- [Upgrading](user/self-hosting/upgrading.mdx) — pinning versions, migrations, rollbacks, and CI redeploy webhooks
- [Backups and moving data](user/self-hosting/backups.mdx) — `scripts/backup.sh`, `scripts/restore.sh`, and `botnote export` / `import`
- [Troubleshooting](user/self-hosting/troubleshooting.mdx) — common errors and fixes

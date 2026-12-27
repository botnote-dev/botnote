#!/usr/bin/env node
import { createDb } from "./db/client.js";
import { migrate } from "./db/migrate.js";
import { EmbeddingService } from "./service/embedding.js";
import { purgeExpired } from "./service/entities.js";
import { LOCK_KEYS, withAdvisoryLock } from "./service/locks.js";
import { materializeScheduledRecurrences } from "./service/recurrence.js";
import { resolveDefaultScope } from "./service/scope.js";
import { pruneExpiredDeviceAuthorizations } from "./service/device_auth.js";
import { pruneExpiredOAuth } from "./service/oauth.js";
import { pruneExpired as pruneExpiredNotifications } from "./service/notifications.js";
import { pruneExpiredSessions } from "./service/sessions.js";
import { DEFAULT_PORT, envValue, privateEmbeddingUrlsAllowed } from "./config.js";
import { authConfigFromEnv, isLoopback } from "./rest/auth.js";
import { buildServer } from "./rest/server.js";
import { hasUsers, resetPassword } from "./service/users.js";
import { VERSION } from "./version.js";

const DEFAULT_RECURRENCE_MATERIALIZE_INTERVAL_MS = 5 * 60 * 1000;
// Trashed entities are hard-deleted after this many days. 0 disables auto-purge.
const DEFAULT_TRASH_RETENTION_DAYS = 30;
const DAILY_MS = 24 * 60 * 60 * 1000;
const TRASH_PURGE_INTERVAL_MS = DAILY_MS;
const SESSION_PRUNE_INTERVAL_MS = DAILY_MS;
// Re-queues task/note rows still without a vector: rows left behind by a
// restart or by a provider outage become searchable without manual backfill.
const EMBEDDING_SWEEP_INTERVAL_MS = 10 * 60 * 1000;

function endOfToday(): Date {
  const end = new Date();
  end.setHours(23, 59, 59, 999);
  return end;
}

async function runRest(): Promise<void> {
  const port = Number(envValue(process.env.BOTNOTE_PORT) ?? DEFAULT_PORT);
  const host = process.env.BOTNOTE_HOST ?? "127.0.0.1";
  const logLevel = process.env.BOTNOTE_LOG_LEVEL ?? "info";
  const recurrenceIntervalMs = Number(
    process.env.BOTNOTE_RECURRENCE_MATERIALIZE_INTERVAL_MS ??
      DEFAULT_RECURRENCE_MATERIALIZE_INTERVAL_MS
  );

  await migrate();

  const { db, pool } = createDb();
  const defaultScope = await resolveDefaultScope(db);
  const embedding = new EmbeddingService(db, {
    apiKey: process.env.OPENAI_API_KEY,
    allowPrivateUrls: privateEmbeddingUrlsAllowed()
  });
  await embedding.reloadConfig();

  const auth = authConfigFromEnv();
  const app = await buildServer({ db, embedding, logLevel, auth, defaultScope });
  await app.listen({ port, host });
  embedding.setLogger((msg) => app.log.warn(`embedding: ${msg}`));

  app.log.info(
    `botnote v${VERSION} listening on http://${host}:${port} (embeddings ${embedding.isEnabled() ? "ON" : "OFF"})`
  );
  if (embedding.runtimeStatus().reason === "blocked_base_url") {
    app.log.warn(
      "embeddings are off: the saved base URL is not allowed (a private, loopback or reserved address, or not http/https). Set BOTNOTE_ALLOW_PRIVATE_EMBEDDING_URL=1 to use a local embedding endpoint."
    );
  } else if (embedding.runtimeStatus().reason === "invalid_model") {
    app.log.warn(
      `embeddings are off: the saved local model "${embedding.runtimeStatus().model}" is not a valid Hugging Face org/model id.`
    );
  }
  if (!(await hasUsers(db))) {
    app.log.warn(
      `no account yet: open ${process.env.BOTNOTE_PUBLIC_URL || `http://localhost:${port}`} in a browser to create the owner account. The API and /mcp refuse requests until then.` +
        (process.env.BOTNOTE_PASSWORD || isLoopback(host) || host === "localhost"
          ? ""
          : " Whoever opens it first becomes the owner; set BOTNOTE_PASSWORD to ask for a setup code.")
    );
  }

  // Background jobs take a database-wide advisory lock so several daemon
  // instances on one database (hosted mode) never run the same pass twice.
  const materializeRecurrences = async () => {
    try {
      const run = await withAdvisoryLock(pool, LOCK_KEYS.recurrenceMaterializer, () =>
        materializeScheduledRecurrences(db, endOfToday(), 500, {
          onRuleError: (ruleId, err) =>
            app.log.error({ err, ruleId }, "recurrence rule failed to materialize; continuing with the rest")
        })
      );
      if (!run.acquired) {
        app.log.debug("recurrence materializer skipped: another instance holds the lock");
        return;
      }
      if (run.value.length > 0) {
        app.log.info(`materialized ${run.value.length} scheduled recurring task(s)`);
      }
    } catch (err) {
      app.log.error({ err }, "scheduled recurrence materializer failed");
    }
  };
  await materializeRecurrences();
  const recurrenceTimer =
    recurrenceIntervalMs > 0 ? setInterval(materializeRecurrences, recurrenceIntervalMs) : null;

  const trashRetentionDays = Number(
    process.env.BOTNOTE_TRASH_RETENTION_DAYS ?? DEFAULT_TRASH_RETENTION_DAYS
  );
  const purgeTrash = async () => {
    try {
      const run = await withAdvisoryLock(pool, LOCK_KEYS.trashPurge, () =>
        purgeExpired(db, trashRetentionDays)
      );
      if (!run.acquired) {
        app.log.debug("trash purge skipped: another instance holds the lock");
        return;
      }
      if (run.value > 0) {
        app.log.info(`purged ${run.value} trashed entit(ies) older than ${trashRetentionDays}d`);
      }
    } catch (err) {
      app.log.error({ err }, "trash purge failed");
    }
  };
  let trashTimer: NodeJS.Timeout | null = null;
  if (trashRetentionDays > 0) {
    await purgeTrash();
    trashTimer = setInterval(purgeTrash, TRASH_PURGE_INTERVAL_MS);
  }

  const pruneSessions = async () => {
    try {
      const run = await withAdvisoryLock(pool, LOCK_KEYS.sessionPrune, async () => {
        await pruneExpiredDeviceAuthorizations(db);
        await pruneExpiredOAuth(db);
        return pruneExpiredSessions(db);
      });
      if (!run.acquired) {
        app.log.debug("session prune skipped: another instance holds the lock");
        return;
      }
      if (run.value > 0) {
        app.log.info(`pruned ${run.value} expired session(s)`);
      }
    } catch (err) {
      app.log.error({ err }, "session prune failed");
    }
  };
  await pruneSessions();
  const sessionTimer = setInterval(pruneSessions, SESSION_PRUNE_INTERVAL_MS);

  const pruneNotifications = async () => {
    try {
      const run = await withAdvisoryLock(pool, LOCK_KEYS.notificationPrune, () => pruneExpiredNotifications(db));
      if (run.acquired && run.value > 0) app.log.info(`pruned ${run.value} old notification(s)`);
    } catch (err) {
      app.log.error({ err }, "notification prune failed");
    }
  };
  await pruneNotifications();
  const notificationTimer = setInterval(pruneNotifications, DAILY_MS);

  const sweepMissingEmbeddings = async () => {
    if (!embedding.isEnabled()) return;
    try {
      const queued = await embedding.enqueueMissing();
      if (queued.enqueued > 0) {
        app.log.info(
          `queued ${queued.enqueued} entit(ies) for embedding backfill (${queued.pendingCount} pending)`
        );
      }
    } catch (err) {
      app.log.error({ err }, "embedding backfill sweep failed");
    }
  };
  await sweepMissingEmbeddings();
  const embeddingTimer = setInterval(sweepMissingEmbeddings, EMBEDDING_SWEEP_INTERVAL_MS);

  const shutdown = async (sig: string) => {
    app.log.info(`shutting down on ${sig}`);
    if (recurrenceTimer) clearInterval(recurrenceTimer);
    if (trashTimer) clearInterval(trashTimer);
    clearInterval(sessionTimer);
    clearInterval(notificationTimer);
    clearInterval(embeddingTimer);
    await embedding.close();
    await app.close();
    process.exit(0);
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

// Old plugin configs ran `node dist/cli.js mcp`; without this they would boot
// a second daemon instead of an MCP server.
const cmd = process.argv[2];
if (cmd === "--help" || cmd === "-h" || cmd === "help") {
  console.log(`botnote-server ${VERSION}

Usage:
  botnote-server                         Start the REST, MCP, and web UI daemon
  botnote-server reset-password <email>  Reset a user's password and revoke sessions

Required environment variables:
  DATABASE_URL    Postgres 16+ connection string (with pgvector)

Common optional environment variables:
  BOTNOTE_HOST    Bind address (default 127.0.0.1)
  BOTNOTE_PORT    Port to listen on (default 4280)

Docs: https://botnote.net/docs/self-hosting/without-docker`);
  process.exit(0);
}
if (cmd === "--version" || cmd === "-v") {
  console.log(VERSION);
  process.exit(0);
}
if (cmd === "mcp") {
  console.error("There is no stdio MCP server. Point your MCP client at the daemon's /mcp endpoint instead.");
  process.exit(2);
}

// Recovery for a forgotten password, run on the daemon host:
//   node dist/cli.js reset-password <email>
async function runResetPassword(email: string | undefined): Promise<void> {
  if (!email) {
    console.error("Usage: botnote-server reset-password <email>");
    process.exit(2);
  }
  await migrate();
  const { db, pool } = createDb();
  const password = await resetPassword(db, email);
  await pool.end();
  if (!password) {
    console.error(`No account with the email ${email}.`);
    process.exit(1);
  }
  console.log(`New password for ${email}: ${password}`);
  console.log("Every browser signed in as this person has been signed out. Change it under Settings after signing in.");
}

const main = cmd === "reset-password" ? runResetPassword(process.argv[3]) : runRest();

main.catch((err) => {
  if (err instanceof Error && err.message === "DATABASE_URL is required") {
    console.error("DATABASE_URL is required. Set it to a Postgres 16+ (pgvector) connection string, or run with Docker Compose.");
    console.error("See https://botnote.net/docs/self-hosting/without-docker");
    process.exit(1);
  }
  console.error(err);
  process.exit(1);
});

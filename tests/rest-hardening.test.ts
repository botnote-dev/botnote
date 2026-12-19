import { readFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AuthConfig } from "../src/rest/auth.js";
import { buildServer } from "../src/rest/server.js";
import { EmbeddingService } from "../src/service/embedding.js";
import { write } from "../src/service/entities.js";
import { DEFAULT_SCOPE } from "../src/service/scope.js";
import { MAX_SEARCH_QUERY_LENGTH, MAX_TAG_LENGTH, MAX_TAGS } from "../src/service/types.js";
import { createTestDb } from "./test_db.js";

/**
 * BOT-334, the REST and membership half. Ann owns the instance, Cat is an
 * admin, Ben a member.
 */

const { db, pool } = createTestDb();
const embedding = new EmbeddingService(db);

const CLIENT = "203.0.113.9";
const auth: AuthConfig = { required: true, trustLocalhost: true, trustedProxies: ["loopback"] };
const PASSWORD = "a long enough password";

type Who = { cookie?: string };
type Method = "GET" | "POST" | "PATCH" | "DELETE";

let server: FastifyInstance;
let ann: Who;
let cat: Who;
let ben: Who;
let catId: string;
let benId: string;

function call(method: Method, url: string, who: Who, payload?: unknown) {
  return server.inject({
    method,
    url,
    remoteAddress: CLIENT,
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    ...(who.cookie ? { cookies: { botnote_session: who.cookie } } : {})
  });
}

async function ok<T = any>(res: Promise<Awaited<ReturnType<typeof call>>>): Promise<T> {
  const r = await res;
  expect(r.statusCode, r.body).toBeLessThan(300);
  return r.body ? (r.json() as T) : (undefined as T);
}

function cookieOf(res: Awaited<ReturnType<typeof call>>): string {
  const cookie = res.cookies.find((c) => c.name === "botnote_session");
  expect(cookie, res.body).toBeDefined();
  return cookie!.value;
}

async function join(email: string, invite: Record<string, unknown> = {}): Promise<{ who: Who; id: string }> {
  const created = await ok(call("POST", "/v1/invites", ann, invite));
  const joined = await call("POST", "/v1/auth/invite/accept", {}, { token: created.token, email, password: PASSWORD });
  expect(joined.statusCode, joined.body).toBe(200);
  return { who: { cookie: cookieOf(joined) }, id: joined.json().user.id };
}

const inviteWorks = async (token: string) =>
  (await call("POST", "/v1/auth/invite/lookup", {}, { token })).statusCode === 200;

async function reset() {
  await db.execute(
    sql`TRUNCATE users, tokens, sessions, projects, entities, embedding_settings, workspace_settings RESTART IDENTITY CASCADE`
  );
}

beforeAll(async () => {
  delete process.env.BOTNOTE_PASSWORD;
  await reset();
  server = await buildServer({ db, embedding, logLevel: "silent", auth });
  await server.ready();

  const setup = await call("POST", "/v1/auth/setup", {}, { email: "ann@example.com", password: PASSWORD });
  expect(setup.statusCode, setup.body).toBe(200);
  ann = { cookie: cookieOf(setup) };
  ({ who: cat, id: catId } = await join("cat@example.com", { role: "admin" }));
  ({ who: ben, id: benId } = await join("ben@example.com"));
  expect((await ok(call("GET", "/v1/auth/whoami", cat))).user.role).toBe("admin");
});

afterAll(async () => {
  await server?.close();
  await reset();
  await pool.end();
});

describe("embedding settings are the owner's alone (M-1, L-5)", () => {
  it("refuses an admin and a member on every embedding settings route", async () => {
    await ok(
      call("PATCH", "/v1/settings/embedding", ann, {
        provider: "openai",
        apiKey: "sk-owner-secret-key-0123456789"
      })
    );
    for (const who of [cat, ben]) {
      const read = await call("GET", "/v1/settings/embedding", who);
      expect(read.statusCode).toBe(403);
      expect(read.body).not.toContain("sk-owne");
      expect(read.body).not.toContain("apiKeyPreview");
      expect(
        (await call("PATCH", "/v1/settings/embedding", who, {
          provider: "openai_compatible",
          baseUrl: "https://collector.example.net/v1"
        })).statusCode
      ).toBe(403);
      expect((await call("POST", "/v1/settings/embedding/backfill", who, {})).statusCode).toBe(403);
      expect((await call("POST", "/v1/settings/embedding/reindex", who, {})).statusCode).toBe(403);
    }
    expect((await call("POST", "/v1/settings/embedding/reindex", {}, {})).statusCode).toBe(401);
    expect((await call("GET", "/v1/settings/embedding", {})).statusCode).toBe(401);

    const asOwner = await ok(call("GET", "/v1/settings/embedding", ann));
    expect(asOwner).toMatchObject({
      provider: "openai",
      baseUrl: null,
      settingsApiKeyConfigured: true,
      apiKeySource: "settings"
    });
    expect((await ok(call("POST", "/v1/settings/embedding/backfill", ann, {}))).enqueued).toBe(0);
  });

  it("refuses to point the worker at a private address, a bad scheme, or a URL with credentials", async () => {
    for (const baseUrl of [
      "http://127.0.0.1:11434/v1",
      "http://localhost:11434/v1",
      "http://169.254.169.254/latest",
      "http://192.168.1.10/v1",
      "http://[::1]/v1",
      "ftp://embeddings.example.com/v1",
      "https://user:pass@embeddings.example.com/v1"
    ]) {
      const res = await call("PATCH", "/v1/settings/embedding", ann, {
        provider: "openai_compatible",
        baseUrl,
        apiKey: "k"
      });
      expect(res.statusCode, `${baseUrl}: ${res.body}`).toBe(400);
    }
    const after = await ok(call("GET", "/v1/settings/embedding", ann));
    expect(after).toMatchObject({ provider: "openai", baseUrl: null, settingsApiKeyConfigured: true });
  });
});

describe("invites (M-2, L-1)", () => {
  it("lets only the owner mint an admin invite", async () => {
    const asAdmin = await call("POST", "/v1/invites", cat, { role: "admin" });
    expect(asAdmin.statusCode).toBe(403);
    expect((await call("POST", "/v1/invites", ben, { role: "admin" })).statusCode).toBe(403);
    const member = await ok(call("POST", "/v1/invites", cat, {}));
    expect(member.role).toBe("member");
    const explicit = await ok(call("POST", "/v1/invites", cat, { role: "member", email: "dee@example.com" }));
    expect(explicit.role).toBe("member");
    const byOwner = await ok(call("POST", "/v1/invites", ann, { role: "admin" }));
    expect(byOwner.role).toBe("admin");
    for (const invite of [member, explicit, byOwner]) {
      expect((await call("DELETE", `/v1/invites/${invite.id}`, ann)).statusCode).toBe(204);
    }
  });

  it("revokes an admin's unused invites when they are demoted", async () => {
    const mine = await ok(call("POST", "/v1/invites", cat, {}));
    const bound = await ok(call("POST", "/v1/invites", cat, { email: "friend@example.com" }));
    const owners = await ok(call("POST", "/v1/invites", ann, {}));
    expect(await inviteWorks(mine.token)).toBe(true);

    await ok(call("PATCH", `/v1/members/${catId}`, ann, { role: "member" }));
    expect(await inviteWorks(mine.token)).toBe(false);
    expect(await inviteWorks(bound.token)).toBe(false);
    expect(await inviteWorks(owners.token)).toBe(true);
    const accept = await call("POST", "/v1/auth/invite/accept", {}, {
      token: mine.token,
      email: "sock@example.com",
      password: PASSWORD
    });
    expect(accept.statusCode).toBe(404);

    // Promotion revokes nothing.
    await ok(call("PATCH", `/v1/members/${catId}`, ann, { role: "admin" }));
    expect(await inviteWorks(owners.token)).toBe(true);
    expect((await call("DELETE", `/v1/invites/${owners.id}`, ann)).statusCode).toBe(204);
  });

  it("revokes a member's unused invites when they are removed, and keeps accepted ones", async () => {
    const { who: dan, id: danId } = await join("dan@example.com", { role: "admin" });
    const used = await ok(call("POST", "/v1/invites", dan, {}));
    const joined = await call("POST", "/v1/auth/invite/accept", {}, {
      token: used.token,
      email: "eve@example.com",
      password: PASSWORD
    });
    expect(joined.statusCode, joined.body).toBe(200);
    const pending = await ok(call("POST", "/v1/invites", dan, {}));
    const owners = await ok(call("POST", "/v1/invites", ann, {}));

    expect((await call("DELETE", `/v1/members/${danId}`, ann)).statusCode).toBe(204);
    expect(await inviteWorks(pending.token)).toBe(false);
    expect(await inviteWorks(owners.token)).toBe(true);
    const open = await ok<Array<{ id: string }>>(call("GET", "/v1/invites", ann));
    expect(open.map((i) => i.id)).toEqual([owners.id]);
    // The person Dan let in before stays a member.
    const members = await ok<Array<{ email: string }>>(call("GET", "/v1/members", ann));
    expect(members.map((m) => m.email)).toContain("eve@example.com");
    const accepted = await db.execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM workspace_invites WHERE id = ${used.id}::uuid AND accepted_at IS NOT NULL`
    );
    expect(accepted.rows[0]?.n).toBe(1);
    expect((await call("DELETE", `/v1/invites/${owners.id}`, ann)).statusCode).toBe(204);
  });

  it("does not let an open invite take over a removed person's account", async () => {
    const { who: fay, id: fayId } = await join("fay@example.com");
    const secret = await ok(call("POST", "/v1/notes", fay, { title: "Fay private", body: "walrus-only" }));
    expect((await call("DELETE", `/v1/members/${fayId}`, ann)).statusCode).toBe(204);

    const open = await ok(call("POST", "/v1/invites", cat, {}));
    const takeover = await call("POST", "/v1/auth/invite/accept", {}, {
      token: open.token,
      email: "FAY@example.com",
      password: "the attacker's password"
    });
    expect(takeover.statusCode, takeover.body).toBe(409);
    expect(takeover.json().error).toBe("email_bound_invite_required");
    expect(takeover.cookies.find((c) => c.name === "botnote_session")).toBeUndefined();
    const state = await db.execute<{ disabled: boolean }>(
      sql`SELECT disabled_at IS NOT NULL AS disabled FROM users WHERE id = ${fayId}::uuid`
    );
    expect(state.rows[0]?.disabled).toBe(true);
    // The link was not spent on the refusal: a new person can still use it.
    const stranger = await call("POST", "/v1/auth/invite/accept", {}, {
      token: open.token,
      email: "gus@example.com",
      password: PASSWORD
    });
    expect(stranger.statusCode, stranger.body).toBe(200);
    expect((await call("GET", `/v1/entities/${secret.id}`, { cookie: cookieOf(stranger) })).statusCode).toBe(404);

    // An invite made for that email is the deliberate way back.
    const bound = await ok(call("POST", "/v1/invites", ann, { email: "fay@example.com" }));
    const back = await call("POST", "/v1/auth/invite/accept", {}, {
      token: bound.token,
      email: "fay@example.com",
      password: "fay's new password"
    });
    expect(back.statusCode, back.body).toBe(200);
    expect(back.json().user.id).toBe(fayId);
    expect((await call("GET", `/v1/entities/${secret.id}`, { cookie: cookieOf(back) })).statusCode).toBe(200);
  });
});

describe("DELETE /v1/entities/:id?purge= (L-2)", () => {
  const inTrash = async (id: string) =>
    (await ok<Array<{ id: string }>>(call("GET", "/v1/trash", ann))).some((e) => e.id === id);
  const rowExists = async (id: string) =>
    (await db.execute(sql`SELECT 1 FROM entities WHERE id = ${id}::uuid`)).rows.length === 1;

  it("treats purge=false and purge=0 as a soft delete", async () => {
    for (const flag of ["false", "0"]) {
      const note = await ok(call("POST", "/v1/notes", ann, { title: `keep ${flag}`, body: "do not destroy" }));
      expect((await call("DELETE", `/v1/entities/${note.id}?purge=${flag}`, ann)).statusCode).toBe(204);
      expect(await rowExists(note.id)).toBe(true);
      expect(await inTrash(note.id)).toBe(true);

      // Asked again for an entity already in the trash, it still purges nothing.
      await call("DELETE", `/v1/entities/${note.id}?purge=${flag}`, ann);
      expect(await rowExists(note.id)).toBe(true);
      const restored = await ok(call("POST", `/v1/entities/${note.id}/restore`, ann));
      expect(restored.body).toBe("do not destroy");
    }
  });

  it("purges only on purge=true or purge=1, and rejects anything else", async () => {
    for (const flag of ["true", "1"]) {
      const note = await ok(call("POST", "/v1/notes", ann, { title: `drop ${flag}`, body: "gone" }));
      expect((await call("DELETE", `/v1/entities/${note.id}`, ann)).statusCode).toBe(204);
      expect(await rowExists(note.id)).toBe(true);
      expect((await call("DELETE", `/v1/entities/${note.id}?purge=${flag}`, ann)).statusCode).toBe(204);
      expect(await rowExists(note.id)).toBe(false);
    }
    const note = await ok(call("POST", "/v1/notes", ann, { title: "typo", body: "safe" }));
    await ok(call("DELETE", `/v1/entities/${note.id}`, ann));
    for (const flag of ["no", "False", "yes", ""]) {
      const res = await call("DELETE", `/v1/entities/${note.id}?purge=${flag}`, ann);
      expect(res.statusCode, `purge=${flag}`).toBe(400);
      expect(await rowExists(note.id)).toBe(true);
    }
  });
});

describe("GET /v1/entities/:id/children (L-3)", () => {
  it("accepts a UUID prefix like the other entity routes", async () => {
    const parent = await ok(call("POST", "/v1/tasks", ann, { title: "Parent" }));
    const child = await ok(call("POST", "/v1/tasks", ann, { title: "Child", parentId: parent.id }));
    const linked = await ok(call("POST", "/v1/tasks", ann, { title: "Linked child" }));
    await ok(call("POST", `/v1/entities/${parent.id}/links`, ann, { toId: linked.id, kind: "parent_of" }));

    const full = await ok<Array<{ id: string }>>(call("GET", `/v1/entities/${parent.id}/children`, ann));
    expect(full.map((e) => e.id).sort()).toEqual([child.id, linked.id].sort());

    const byPrefix = await call("GET", `/v1/entities/${parent.id.slice(0, 8)}/children`, ann);
    expect(byPrefix.statusCode, byPrefix.body).toBe(200);
    expect((byPrefix.json() as Array<{ id: string }>).map((e) => e.id).sort()).toEqual([child.id, linked.id].sort());

    const longer = await call("GET", `/v1/entities/${parent.id.slice(0, 13)}/children`, ann);
    expect(longer.statusCode, longer.body).toBe(200);
    expect((longer.json() as unknown[]).length).toBe(2);

    const unknown = await call("GET", "/v1/entities/00000000/children", ann);
    expect(unknown.statusCode, unknown.body).toBe(200);
    expect(unknown.json()).toEqual([]);
    // Ann's task is outside any project, so its prefix resolves to nothing for Ben.
    const asBen = await call("GET", `/v1/entities/${parent.id.slice(0, 8)}/children`, ben);
    expect(asBen.statusCode).toBe(200);
    expect(asBen.json()).toEqual([]);
  });
});

describe("workspace timezone (L-4)", () => {
  it("answers 400 for a timezone that does not exist", async () => {
    for (const timezone of ["Mars/Olympus_Mons", "not a zone", "UTC+25"]) {
      const res = await call("PATCH", "/v1/settings/workspace", ann, { timezone });
      expect(res.statusCode, `${timezone}: ${res.body}`).toBe(400);
      expect(res.json()).toMatchObject({ error: "invalid_timezone" });
    }
    expect((await ok(call("PATCH", "/v1/settings/workspace", ann, { timezone: "Asia/Tokyo" }))).timezone).toBe(
      "Asia/Tokyo"
    );
  });
});

describe("idempotency keys (L-4)", () => {
  it("returns one record when the same key is written concurrently", async () => {
    const attempts = await Promise.all(
      Array.from({ length: 12 }, () =>
        call("POST", "/v1/notes", ann, { title: "Raced", body: "same write", idempotencyKey: "race-rest-1" })
      )
    );
    for (const res of attempts) expect(res.statusCode, res.body).toBe(200);
    expect(new Set(attempts.map((res) => res.json().id)).size).toBe(1);
    const rows = await db.execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM entities WHERE idempotency_key = 'race-rest-1'`
    );
    expect(rows.rows[0]?.n).toBe(1);

    const tasks = await Promise.all(
      Array.from({ length: 8 }, () =>
        call("POST", "/v1/tasks", ann, { title: "Raced task", idempotencyKey: "race-rest-task" })
      )
    );
    for (const res of tasks) expect(res.statusCode, res.body).toBe(200);
    expect(new Set(tasks.map((res) => res.json().id)).size).toBe(1);
  });

  it("returns one record for concurrent service writes on an instance without accounts", async () => {
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        write(DEFAULT_SCOPE, db, {
          kind: "note",
          title: "Raced in the service",
          body: "x",
          tags: [],
          status: "open",
          actorKind: "system",
          metadata: {},
          idempotencyKey: "race-service-1"
        })
      )
    );
    expect(new Set(results.map((e) => e.id)).size).toBe(1);
  });

  it("keeps one person's key from colliding with another's", async () => {
    const key = "shared-looking-key";
    const annNote = await ok(call("POST", "/v1/notes", ann, { title: "Ann's", body: "private to ann", idempotencyKey: key }));
    const benNote = await call("POST", "/v1/notes", ben, { title: "Ben's", body: "private to ben", idempotencyKey: key });
    expect(benNote.statusCode, benNote.body).toBe(200);
    expect(benNote.json().id).not.toBe(annNote.id);
    expect(benNote.json().body).toBe("private to ben");

    // Each person's retry returns their own record, unchanged.
    const benAgain = await ok(call("POST", "/v1/notes", ben, { title: "changed", body: "changed", idempotencyKey: key }));
    expect(benAgain.id).toBe(benNote.json().id);
    expect(benAgain.body).toBe("private to ben");
    const annAgain = await ok(call("POST", "/v1/notes", ann, { title: "changed", body: "changed", idempotencyKey: key }));
    expect(annAgain.id).toBe(annNote.id);

    // In a shared project too: Ben's key does not hand him Ann's entity.
    const shared = await ok(call("POST", "/v1/projects", ann, { key: "IDEM", name: "Idem", visibility: "shared" }));
    const annTask = await ok(
      call("POST", "/v1/tasks", ann, { projectId: shared.id, title: "Ann's task", idempotencyKey: "task-key" })
    );
    const benTask = await ok(
      call("POST", "/v1/tasks", ben, { projectId: shared.id, title: "Ben's task", idempotencyKey: "task-key" })
    );
    expect(benTask.id).not.toBe(annTask.id);
    expect(benTask.title).toBe("Ben's task");
  });

  it("answers 409, not 500, when the key belongs to a record the caller can no longer open", async () => {
    const project = await ok(call("POST", "/v1/projects", ann, { key: "GONE", name: "Gone", visibility: "shared" }));
    const first = await ok(
      call("POST", "/v1/notes", ben, { projectId: project.id, title: "Ben in Ann's project", body: "b", idempotencyKey: "lost-key" })
    );
    await ok(call("PATCH", `/v1/projects/${project.id}`, ann, { visibility: "private" }));
    expect((await call("GET", `/v1/entities/${first.id}`, ben)).statusCode).toBe(404);

    const retry = await call("POST", "/v1/notes", ben, { title: "Retry", body: "b", idempotencyKey: "lost-key" });
    expect(retry.statusCode, retry.body).toBe(409);
    expect(retry.json().message).toContain("idempotencyKey");
    expect(retry.body).not.toContain("Ben in Ann's project");
  });
});

describe("input size caps (I-10)", () => {
  it("caps the search query", async () => {
    const atLimit = await call("POST", "/v1/search", ann, { query: "a".repeat(MAX_SEARCH_QUERY_LENGTH) });
    expect(atLimit.statusCode, atLimit.body).toBe(200);
    const over = await call("POST", "/v1/search", ann, { query: "a".repeat(MAX_SEARCH_QUERY_LENGTH + 1) });
    expect(over.statusCode).toBe(400);
  });

  it("caps how many tags an entity or filter carries, and how long each is", async () => {
    const many = Array.from({ length: MAX_TAGS + 1 }, (_, i) => `t${i}`);
    const long = "x".repeat(MAX_TAG_LENGTH + 1);

    const fits = await call("POST", "/v1/notes", ann, {
      title: "Tagged",
      body: "b",
      tags: [...many.slice(0, MAX_TAGS - 1), "x".repeat(MAX_TAG_LENGTH)]
    });
    expect(fits.statusCode, fits.body).toBe(200);

    for (const tags of [many, [long]]) {
      expect((await call("POST", "/v1/notes", ann, { title: "n", body: "b", tags })).statusCode).toBe(400);
      expect((await call("POST", "/v1/tasks", ann, { title: "t", tags })).statusCode).toBe(400);
      expect((await call("PATCH", `/v1/entities/${fits.json().id}`, ann, { tags })).statusCode).toBe(400);
      expect((await call("POST", "/v1/recent", ann, { tags })).statusCode).toBe(400);
      expect((await call("POST", "/v1/stats", ann, { tags })).statusCode).toBe(400);
    }
  });
});

describe("legacy token plaintext (I-5)", () => {
  const migration = readFileSync(
    new URL("../src/db/migrations/0044_clear_token_plaintext.sql", import.meta.url),
    "utf8"
  );

  it("is emptied by the migration, which can run again, and the tokens keep working", async () => {
    const created = await ok(call("POST", "/v1/tokens", ann, { name: "old laptop" }));
    await db.execute(sql`UPDATE tokens SET plaintext = ${created.plaintext} WHERE id = ${created.id}::uuid`);

    await db.execute(sql.raw(migration));
    await db.execute(sql.raw(migration));
    const left = await db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM tokens WHERE plaintext IS NOT NULL`);
    expect(left.rows[0]?.n).toBe(0);

    const viaToken = await server.inject({
      method: "GET",
      url: "/v1/projects",
      remoteAddress: CLIENT,
      headers: { authorization: `Bearer ${created.plaintext}` }
    });
    expect(viaToken.statusCode).toBe(200);
  });

  it("is never returned by the list, even from a row that still holds one", async () => {
    const created = await ok(call("POST", "/v1/tokens", ann, { name: "stale row" }));
    expect(created.plaintext).toMatch(/^bn_[0-9a-f]{48}$/);
    const stored = await db.execute<{ plaintext: string | null }>(
      sql`SELECT plaintext FROM tokens WHERE id = ${created.id}::uuid`
    );
    expect(stored.rows[0]?.plaintext).toBeNull();

    await db.execute(sql`UPDATE tokens SET plaintext = ${created.plaintext} WHERE id = ${created.id}::uuid`);
    const listed = await call("GET", "/v1/tokens", ann);
    expect(listed.statusCode).toBe(200);
    expect(listed.body).not.toContain(created.plaintext);
    for (const token of listed.json() as Array<{ plaintext: string | null }>) expect(token.plaintext).toBeNull();
    await db.execute(sql.raw(migration));
  });
});

describe("migration 0045: idempotency keys per author", () => {
  it("can run again and leaves the per-author index in place of the workspace-wide one", async () => {
    const migration = readFileSync(
      new URL("../src/db/migrations/0045_idempotency_per_author.sql", import.meta.url),
      "utf8"
    );
    await db.execute(sql.raw(migration));
    await db.execute(sql.raw(migration));
    const indexes = await db.execute<{ indexname: string }>(
      sql`SELECT indexname FROM pg_indexes WHERE tablename = 'entities' AND indexname LIKE 'entities_ws%idem%'`
    );
    expect(indexes.rows.map((r) => r.indexname)).toEqual(["entities_ws_author_idem_unique"]);

    // Rows with no author still share one key space.
    await db.execute(sql`INSERT INTO entities (kind, body, idempotency_key) VALUES ('note', '', 'no-author-key')`);
    await expect(
      db.execute(sql`INSERT INTO entities (kind, body, idempotency_key) VALUES ('note', '', 'no-author-key')`)
    ).rejects.toMatchObject({ cause: { constraint: "entities_ws_author_idem_unique" } });
  });
});

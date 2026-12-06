import { sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { AuthConfig } from "../src/rest/auth.js";
import { buildServer } from "../src/rest/server.js";
import { EmbeddingService } from "../src/service/embedding.js";
import { remove, write } from "../src/service/entities.js";
import { count, emit, list, markRead, pruneExpired } from "../src/service/notifications.js";
import { createProject } from "../src/service/projects.js";
import { DEFAULT_SCOPE, scopeFor, type Scope } from "../src/service/scope.js";
import { createTestDb } from "./test_db.js";

/**
 * Two people in one workspace: Ann owns the instance, Ben joined by invite.
 * Every item is about a task, and a person only ever sees items about tasks
 * they may see.
 */

const { db, pool } = createTestDb();
const embedding = new EmbeddingService(db);
const CLIENT = "203.0.113.9";
const auth: AuthConfig = { required: true, trustLocalhost: true, trustedProxies: ["loopback"] };
const WS = DEFAULT_SCOPE.workspaceId;

type Who = { cookie?: string; bearer?: string };

let server: FastifyInstance;
let ann: Who;
let ben: Who;
let annId: string;
let benId: string;
let annScope: Scope;
let benScope: Scope;
let sharedProject: string;
let annPrivateProject: string;

function call(method: "GET" | "POST" | "PATCH" | "DELETE", url: string, who: Who, payload?: unknown) {
  return server.inject({
    method,
    url,
    remoteAddress: CLIENT,
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    ...(who.cookie ? { cookies: { botnote_session: who.cookie } } : {}),
    ...(who.bearer ? { headers: { authorization: `Bearer ${who.bearer}` } } : {})
  });
}

function cookieOf(res: Awaited<ReturnType<typeof call>>): string {
  return res.cookies.find((c) => c.name === "botnote_session")!.value;
}

const base = { body: "", tags: [], status: "open" as const, actorKind: "human" as const, metadata: {} };

async function task(scope: Scope, projectId: string | null, title: string) {
  return write(scope, db, { kind: "task", ...(projectId ? { projectId } : {}), title, ...base });
}

function notify(recipientUserId: string, entityId: string, more: Partial<Parameters<typeof emit>[1]> = {}) {
  return emit(db, { workspaceId: WS, recipientUserId, type: "assigned", entityId, ...more });
}

beforeAll(async () => {
  delete process.env.BOTNOTE_PASSWORD;
  await db.execute(sql`TRUNCATE users, tokens, sessions, projects, entities RESTART IDENTITY CASCADE`);
  server = await buildServer({ db, embedding, logLevel: "silent", auth });
  await server.ready();

  const setup = await call("POST", "/v1/auth/setup", {}, { email: "ann@example.com", password: "correct horse battery" });
  ann = { cookie: cookieOf(setup) };
  annId = setup.json().user.id;
  const invite = (await call("POST", "/v1/invites", ann, {})).json();
  const joined = await call("POST", "/v1/auth/invite/accept", {}, {
    token: invite.token,
    email: "ben@example.com",
    name: "Ben",
    password: "another long password"
  });
  ben = { cookie: cookieOf(joined) };
  benId = joined.json().user.id;
  annScope = scopeFor(WS, { userId: annId, role: "owner" });
  benScope = scopeFor(WS, { userId: benId, role: "member" });

  sharedProject = (await createProject(annScope, db, { key: "HOME", name: "Home", visibility: "shared" })).id;
  annPrivateProject = (await createProject(annScope, db, { key: "PRIV", name: "Ann only" })).id;
}, 30000);

beforeEach(async () => {
  await db.execute(sql`TRUNCATE notifications`);
});

afterAll(async () => {
  await server?.close();
  // Later test files expect an instance without accounts.
  await db.execute(sql`TRUNCATE users, tokens, sessions, projects, entities RESTART IDENTITY CASCADE`);
  await pool.end();
});

describe("notification storage", () => {
  it("folds repeated events into one unread item and starts a new one after it is read", async () => {
    const t = await task(annScope, sharedProject, "Folded");
    await notify(annId, t.id, { type: "worklog_added", actorUserId: benId });
    await notify(annId, t.id, { type: "worklog_added", actorUserId: benId });
    let items = await list(annScope, db);
    expect(items).toHaveLength(1);
    expect(items[0]!.notification).toMatchObject({ type: "worklog_added", eventCount: 2, readAt: null });
    expect(items[0]!.entity).toMatchObject({ id: t.id, title: "Folded", projectKey: "HOME" });
    expect(await count(annScope, db)).toEqual({ unread: 1, decisions: 0 });

    expect(await markRead(annScope, db, { all: true })).toBe(1);
    expect(await count(annScope, db)).toEqual({ unread: 0, decisions: 0 });
    await notify(annId, t.id, { type: "worklog_added", actorUserId: benId });
    items = await list(annScope, db);
    expect(items).toHaveLength(2);
    expect(await list(annScope, db, { unread: true })).toHaveLength(1);
  });

  it("does not count the same source entry twice and shows its excerpt", async () => {
    const t = await task(annScope, sharedProject, "With worklog");
    const entry = await write(benScope, db, {
      kind: "worklog",
      projectId: sharedProject,
      parentId: t.id,
      ...base,
      body: "Rotated the certificates on both hosts."
    });
    await notify(annId, t.id, { type: "worklog_added", sourceEntityId: entry.id, actorUserId: benId });
    await notify(annId, t.id, { type: "worklog_added", sourceEntityId: entry.id, actorUserId: benId });
    const [item] = await list(annScope, db);
    expect(item!.notification.eventCount).toBe(1);
    expect(item!.excerpt).toBe("Rotated the certificates on both hosts.");
  });

  it("keeps the first `from` of a status change and drops the item when the status comes back", async () => {
    const t = await task(annScope, sharedProject, "Status");
    const change = (from: string, to: string) =>
      notify(annId, t.id, { type: "status_changed", actorUserId: benId, payload: { from, to } });
    await change("open", "in_progress");
    await change("in_progress", "done");
    const [item] = await list(annScope, db);
    expect(item!.notification.payload).toEqual({ from: "open", to: "done" });
    expect(item!.notification.eventCount).toBe(2);

    await change("done", "open");
    expect(await list(annScope, db)).toEqual([]);
  });

  it("shows a person only their own items about tasks they can see", async () => {
    const secret = await task(annScope, annPrivateProject, "Ann's private task");
    const loose = await task(annScope, null, "Ann's loose task");
    const shared = await task(annScope, sharedProject, "Shared task");
    const trashed = await task(annScope, sharedProject, "Trashed task");
    for (const t of [secret, loose, shared, trashed]) await notify(benId, t.id, { actorUserId: annId });
    await notify(annId, shared.id, { actorUserId: benId });
    await remove(annScope, db, trashed.id);

    const bens = await list(benScope, db);
    expect(bens.map((i) => i.entity.title)).toEqual(["Shared task"]);
    expect(await count(benScope, db)).toEqual({ unread: 1, decisions: 0 });
    expect(JSON.stringify(bens)).not.toContain("private");
    expect((await list(annScope, db)).map((i) => i.notification.recipientUserId)).toEqual([annId]);

    expect(await markRead(annScope, db, { ids: bens.map((i) => i.notification.id) })).toBe(0);
    expect(await count(benScope, db)).toEqual({ unread: 1, decisions: 0 });
  });

  it("sweeping mark-read leaves a waiting decision alone; naming it marks it", async () => {
    const t = await task(annScope, sharedProject, "Decide");
    await notify(annId, t.id, { type: "decision_requested" });
    await notify(annId, t.id, { type: "worklog_added", actorUserId: benId });
    expect(await count(annScope, db)).toEqual({ unread: 2, decisions: 1 });

    expect(await markRead(annScope, db, { all: true })).toBe(1);
    expect(await markRead(annScope, db, { entityId: t.id })).toBe(0);
    const waiting = await list(annScope, db, { unread: true });
    expect(waiting.map((i) => i.notification.type)).toEqual(["decision_requested"]);

    expect(await markRead(annScope, db, { ids: [waiting[0]!.notification.id] })).toBe(1);
    expect(await count(annScope, db)).toEqual({ unread: 0, decisions: 0 });
  });

  it("gives a request without a person nothing to read or mark", async () => {
    const t = await task(annScope, sharedProject, "Nobody");
    await notify(annId, t.id);
    expect(await list(DEFAULT_SCOPE, db)).toEqual([]);
    expect(await count(DEFAULT_SCOPE, db)).toEqual({ unread: 0, decisions: 0 });
    expect(await markRead(DEFAULT_SCOPE, db, { all: true })).toBe(0);
  });

  it("pages by last event time", async () => {
    const titles = ["First", "Second", "Third"];
    for (const title of titles) await notify(annId, (await task(annScope, sharedProject, title)).id);
    const page = await list(annScope, db, { limit: 2 });
    expect(page.map((i) => i.entity.title)).toEqual(["Third", "Second"]);
    const rest = await list(annScope, db, { limit: 2, before: page[1]!.notification.lastEventAt });
    expect(rest.map((i) => i.entity.title)).toEqual(["First"]);
  });

  it("prunes read items after 30 days and unread ones after 90", async () => {
    const days = (n: number) => sql`now() - make_interval(days => ${n})`;
    const make = async (title: string) => {
      const t = await task(annScope, sharedProject, title);
      await notify(annId, t.id);
      return t.id;
    };
    const oldRead = await make("old read");
    const newRead = await make("new read");
    const oldUnread = await make("old unread");
    await make("new unread");
    await db.execute(sql`UPDATE notifications SET read_at = ${days(31)} WHERE entity_id = ${oldRead}::uuid`);
    await db.execute(sql`UPDATE notifications SET read_at = ${days(29)} WHERE entity_id = ${newRead}::uuid`);
    await db.execute(sql`UPDATE notifications SET last_event_at = ${days(91)} WHERE entity_id = ${oldUnread}::uuid`);

    expect(await pruneExpired(db)).toBe(2);
    expect((await list(annScope, db)).map((i) => i.entity.title).sort()).toEqual(["new read", "new unread"]);
  });
});

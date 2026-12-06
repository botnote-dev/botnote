import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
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

describe("Inbox over REST", () => {
  it("lists, counts and marks read for the caller only", async () => {
    const shared = await task(annScope, sharedProject, "Review the 发布 checklist");
    const secret = await task(annScope, annPrivateProject, "Ann's private task");
    const entry = await write(annScope, db, {
      kind: "worklog",
      projectId: sharedProject,
      parentId: shared.id,
      ...base,
      body: "First line.\n\n  Second   line with   spaces."
    });
    await notify(benId, shared.id, { type: "worklog_added", sourceEntityId: entry.id, actorUserId: annId });
    await notify(benId, shared.id, { type: "decision_requested" });
    await notify(benId, secret.id, { actorUserId: annId });

    const listed = (await call("GET", "/v1/notifications", ben)).json();
    expect(listed).toHaveLength(2);
    const worklog = listed.find((i: { type: string }) => i.type === "worklog_added");
    expect(worklog).toMatchObject({
      read: false,
      eventCount: 1,
      payload: {},
      actor: { name: "ann", agent: false },
      entity: { id: shared.id, ref: `HOME-${shared.sequenceId}`, title: "Review the 发布 checklist", status: "open" },
      excerpt: "First line. Second line with spaces."
    });
    expect(JSON.stringify(listed)).not.toContain("private");
    expect((await call("GET", "/v1/notifications/count", ben)).json()).toEqual({ unread: 2, decisions: 1 });
    expect((await call("GET", "/v1/notifications", ann)).json()).toEqual([]);

    const swept = await call("POST", "/v1/notifications/read", ben, { all: true });
    expect(swept.json()).toEqual({ updated: 1 });
    expect((await call("POST", "/v1/notifications/read", ben, { all: true })).json()).toEqual({ updated: 0 });
    const unread = (await call("GET", "/v1/notifications?unread=true", ben)).json();
    expect(unread.map((i: { type: string }) => i.type)).toEqual(["decision_requested"]);
    expect((await call("GET", "/v1/notifications?limit=1", ben)).json()).toHaveLength(1);

    expect((await call("POST", "/v1/notifications/read", ann, { ids: [unread[0].id] })).json()).toEqual({ updated: 0 });
    expect((await call("POST", "/v1/notifications/read", ben, { ids: [unread[0].id] })).json()).toEqual({ updated: 1 });
    expect((await call("GET", "/v1/notifications/count", ben)).json()).toEqual({ unread: 0, decisions: 0 });
  });

  it("refuses a malformed mark-read body and an unauthenticated caller", async () => {
    for (const body of [{}, { ids: [] }, { all: false }, { ids: ["x"] }, { all: true, entityId: annId }]) {
      expect((await call("POST", "/v1/notifications/read", ben, body)).statusCode, JSON.stringify(body)).toBe(400);
    }
    expect((await call("GET", "/v1/notifications", {})).statusCode).toBe(401);
    expect((await call("GET", "/v1/notifications/count", {})).statusCode).toBe(401);
  });

  it("documents the routes under a notifications tag", async () => {
    const spec = (await call("GET", "/docs/json", ann)).json();
    expect(spec.paths["/v1/notifications"].get.tags).toEqual(["notifications"]);
    expect(spec.paths["/v1/notifications/count"].get.tags).toEqual(["notifications"]);
    expect(spec.paths["/v1/notifications/read"].post.tags).toEqual(["notifications"]);
  });
});

describe("what puts an item in someone's Inbox", () => {
  let annToken: Who;
  let benToken: Who;

  const inbox = async (who: Who) =>
    (await call("GET", "/v1/notifications", who)).json() as Array<{
      type: string;
      eventCount: number;
      payload: Record<string, unknown>;
      actor: { name: string; agent: boolean } | null;
      entity: { id: string };
      excerpt: string | null;
    }>;
  const created = async (who: Who, body: Record<string, unknown>) => {
    const res = await call("POST", "/v1/tasks", who, { projectId: sharedProject, ...body });
    expect(res.statusCode, res.body).toBeLessThan(300);
    return res.json() as { id: string };
  };
  const patch = async (who: Who, id: string, body: Record<string, unknown>) => {
    const res = await call("PATCH", `/v1/entities/${id}`, who, body);
    expect(res.statusCode, res.body).toBeLessThan(300);
  };
  const log = async (who: Who, id: string, body: string) => {
    const res = await call("POST", `/v1/entities/${id}/worklog`, who, { body });
    expect(res.statusCode, res.body).toBeLessThan(300);
  };

  beforeAll(async () => {
    const mint = async (who: Who, name: string) =>
      ({ bearer: (await call("POST", "/v1/tokens", who, { name })).json().plaintext as string });
    annToken = await mint(ann, "ann agent");
    benToken = await mint(ben, "ben agent");
  });

  it("a task created for or reassigned to someone else", async () => {
    const forAnn = await created(ben, { title: "Made for Ann", assignee: "ann@example.com" });
    expect((await inbox(ann)).map((i) => [i.type, i.entity.id])).toEqual([["assigned", forAnn.id]]);
    expect(await inbox(ben)).toEqual([]);

    const bens = await created(ben, { title: "Ben's own" });
    await patch(ben, bens.id, { assignee: "ann@example.com" });
    await patch(ben, bens.id, { assignee: "ann@example.com" });
    const items = await inbox(ann);
    expect(items.filter((i) => i.entity.id === bens.id)).toHaveLength(1);
    expect(items.find((i) => i.entity.id === bens.id)).toMatchObject({ type: "assigned", eventCount: 1 });
  });

  it("a status change by someone else, but not an unchanged status", async () => {
    const t = await created(ann, { title: "Ann's task" });
    await patch(ben, t.id, { status: "in_progress" });
    expect(await inbox(ann)).toMatchObject([
      { type: "status_changed", payload: { from: "open", to: "in_progress" }, actor: { name: "Ben", agent: false } }
    ]);
    await patch(ben, t.id, { status: "in_progress" });
    await patch(ben, t.id, { title: "Ann's task, renamed" });
    expect((await inbox(ann))[0]).toMatchObject({ eventCount: 1 });
  });

  it("assigning and changing status in one call says only that it was assigned", async () => {
    const t = await created(ben, { title: "Handed over started" });
    await patch(ben, t.id, { assignee: "ann@example.com", status: "in_progress" });
    expect((await inbox(ann)).map((i) => i.type)).toEqual(["assigned"]);
  });

  it("ten worklog entries by someone else are one item with the last excerpt", async () => {
    const t = await created(ann, { title: "Busy task" });
    for (let i = 1; i <= 10; i++) await log(ben, t.id, `entry ${i}`);
    expect(await inbox(ann)).toMatchObject([{ type: "worklog_added", eventCount: 10, excerpt: "entry 10" }]);
  });

  it("nothing for what I or my own agent do to my task", async () => {
    const t = await created(ann, { title: "All mine" });
    for (const me of [ann, annToken]) {
      await patch(me, t.id, { status: "in_progress" });
      await log(me, t.id, "my own progress");
      await patch(me, t.id, { status: "open" });
    }
    await created(annToken, { title: "Made by my agent" });
    expect(await inbox(ann)).toEqual([]);
  });

  it("another member's agent counts as that member, marked as an agent", async () => {
    const t = await created(ann, { title: "Touched by Ben's agent" });
    await log(benToken, t.id, "agent progress");
    await patch(benToken, t.id, { status: "done" });
    const items = await inbox(ann);
    expect(items.map((i) => i.type).sort()).toEqual(["status_changed", "worklog_added"]);
    for (const item of items) expect(item.actor).toMatchObject({ name: "Ben", agent: true });
  });

  it("a replayed create with the same idempotency key is one item", async () => {
    const body = { title: "Replayed", assignee: "ann@example.com", idempotencyKey: "inbox-replay-1" };
    const first = await created(ben, body);
    const second = await created(ben, body);
    expect(second.id).toBe(first.id);
    expect(await inbox(ann)).toMatchObject([{ type: "assigned", eventCount: 1 }]);
  });

  it("nothing for a worklog entry on a memory", async () => {
    const res = await call("POST", "/v1/notes", ann, { projectId: sharedProject, title: "A memory", body: "x" });
    await log(ben, res.json().id, "comment on a memory");
    expect(await inbox(ann)).toEqual([]);
  });

  it("the next occurrence of my repeating task appears silently; a skip by someone else does not", async () => {
    const t = await created(ann, { title: "Weekly", dueAt: "2031-01-06T12:00:00.000Z" });
    const rule = await call("POST", `/v1/tasks/${t.id}/recurrence`, ann, { rrule: "FREQ=WEEKLY" });
    expect(rule.statusCode, rule.body).toBeLessThan(300);

    await patch(ann, t.id, { status: "done" });
    expect(await inbox(ann)).toEqual([]);
    const [next] = (
      await db.execute<{ id: string }>(
        sql`SELECT id FROM entities WHERE title = 'Weekly' AND status = 'open' AND kind = 'task'`
      )
    ).rows;
    expect(next).toBeDefined();

    const skipped = await call("POST", `/v1/tasks/${next!.id}/skip-occurrence`, ben, {});
    expect(skipped.statusCode, skipped.body).toBeLessThan(300);
    const items = await inbox(ann);
    expect(items).toMatchObject([
      { type: "status_changed", payload: { from: "open", to: "rejected" }, entity: { id: next!.id } }
    ]);
  });

  it("no item is left behind when the write is refused", async () => {
    const t = await created(ann, { title: "Refused" });
    const res = await call("PATCH", `/v1/entities/${t.id}`, ben, { status: "done", completedAt: "not a date" });
    expect(res.statusCode).toBe(400);
    const refused = await call("PATCH", `/v1/entities/${t.id}`, ben, { status: "open", completedAt: "2031-01-01T00:00:00.000Z" });
    expect(refused.statusCode).toBe(400);
    expect(await inbox(ann)).toEqual([]);
  });
});

describe("losing access", () => {
  const titles = async (who: Who) =>
    ((await call("GET", "/v1/notifications", who)).json() as Array<{ entity: { title: string } }>).map(
      (i) => i.entity.title
    );
  const rowsFor = async (userId: string) =>
    Number(
      (await db.execute<{ n: string }>(sql`SELECT count(*) AS n FROM notifications WHERE recipient_user_id = ${userId}::uuid`))
        .rows[0]!.n
    );

  it("a project turning private removes other people's items about it for good", async () => {
    const project = (await call("POST", "/v1/projects", ann, { key: "TMP", name: "Temp", visibility: "shared" })).json();
    const t = await task(annScope, project.id, "In a project that closes");
    await notify(benId, t.id, { actorUserId: annId });
    await notify(annId, t.id, { actorUserId: benId });
    expect(await titles(ben)).toEqual(["In a project that closes"]);

    await call("PATCH", `/v1/projects/${project.id}`, ann, { visibility: "private" });
    expect(await titles(ben)).toEqual([]);
    expect((await call("GET", "/v1/notifications/count", ben)).json().unread).toBe(0);
    expect(await rowsFor(benId)).toBe(0);
    expect(await titles(ann)).toEqual(["In a project that closes"]);

    await call("PATCH", `/v1/projects/${project.id}`, ann, { visibility: "shared" });
    expect(await titles(ben)).toEqual([]);
  });

  it("moving a task out of sight hides the item and moving it back shows it again", async () => {
    const t = await task(annScope, sharedProject, "Moves around");
    await notify(benId, t.id, { actorUserId: annId });
    await call("PATCH", `/v1/entities/${t.id}`, ann, { projectId: annPrivateProject });
    expect(await titles(ben)).toEqual([]);
    await call("PATCH", `/v1/entities/${t.id}`, ann, { projectId: sharedProject });
    expect(await titles(ben)).toEqual(["Moves around"]);
  });

  it("trashing hides, restoring shows, purging deletes", async () => {
    const t = await task(annScope, sharedProject, "Trash cycle");
    await notify(benId, t.id, { actorUserId: annId });
    await call("DELETE", `/v1/entities/${t.id}`, ann);
    expect(await titles(ben)).toEqual([]);
    expect(await rowsFor(benId)).toBe(1);
    await call("POST", `/v1/entities/${t.id}/restore`, ann);
    expect(await titles(ben)).toEqual(["Trash cycle"]);
    await db.execute(sql`DELETE FROM entities WHERE id = ${t.id}::uuid`);
    expect(await rowsFor(benId)).toBe(0);
  });

  it("removing a member deletes their items and keeps the ones they caused", async () => {
    const invite = (await call("POST", "/v1/invites", ann, {})).json();
    const joined = await call("POST", "/v1/auth/invite/accept", {}, {
      token: invite.token,
      email: "cat@example.com",
      name: "Cat",
      password: "yet another password"
    });
    const catId = joined.json().user.id as string;
    const t = await task(annScope, sharedProject, "Cat was here");
    await notify(catId, t.id, { actorUserId: annId });
    await notify(annId, t.id, { type: "worklog_added", actorUserId: catId });

    const removed = await call("DELETE", `/v1/members/${catId}`, ann);
    expect(removed.statusCode, removed.body).toBeLessThan(300);
    expect(await rowsFor(catId)).toBe(0);
    const anns = (await call("GET", "/v1/notifications", ann)).json();
    expect(anns).toMatchObject([{ entity: { title: "Cat was here" }, actor: { name: "Cat" } }]);
  });
});

describe("asking for a decision", () => {
  let annToken: Who;
  const post = (who: Who, id: string, body: Record<string, unknown>) =>
    call("POST", `/v1/entities/${id}/worklog`, who, body);
  const decisions = async (who: Who) =>
    ((await call("GET", "/v1/notifications", who)).json() as Array<{
      id: string;
      type: string;
      read: boolean;
      eventCount: number;
      payload: Record<string, unknown>;
      excerpt: string | null;
    }>).filter((i) => i.type === "decision_requested");

  beforeAll(async () => {
    const mint = async (who: Who, name: string) =>
      ({ bearer: (await call("POST", "/v1/tokens", who, { name })).json().plaintext as string });
    annToken = await mint(ann, "ann decisions");
  });

  it("goes to the person the agent acts for, and a newer question replaces it", async () => {
    const t = await task(annScope, sharedProject, "Needs a choice");
    const asked = await post(annToken, t.id, { body: "Keychain or file?", needsDecision: true, actorKind: "agent" });
    expect(asked.statusCode, asked.body).toBeLessThan(300);
    expect(asked.json().metadata).toMatchObject({ needsDecision: true });
    expect(await decisions(ann)).toMatchObject([{ read: false, eventCount: 1, excerpt: "Keychain or file?" }]);
    expect((await call("GET", "/v1/notifications/count", ann)).json()).toEqual({ unread: 1, decisions: 1 });

    await post(annToken, t.id, { body: "Actually: flag on or off?", needsDecision: true });
    expect(await decisions(ann)).toMatchObject([{ read: false, eventCount: 1, excerpt: "Actually: flag on or off?" }]);
    expect(await decisions(ben)).toEqual([]);
  });

  it("the add_worklog tool says who was asked", async () => {
    const t = await task(annScope, sharedProject, "Asked over MCP");
    await server.listen({ port: 0, host: "127.0.0.1" });
    const { port } = server.server.address() as { port: number };
    const client = new Client({ name: "inbox-test", version: "0.0.1" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${annToken.bearer}` } }
      })
    );
    try {
      const res = await client.callTool({
        name: "add_worklog",
        arguments: { id: `HOME-${t.sequenceId}`, body: "Flag on or off by default?", needsDecision: true }
      });
      const text = (res.content as Array<{ text: string }>)[0]!.text;
      expect(text).toContain("decision requested from ann");
      expect(text).toContain("Do not continue this part until it is answered");
    } finally {
      await client.close();
    }
    expect(await decisions(ann)).toMatchObject([{ read: false, excerpt: "Flag on or off by default?" }]);
  });

  it("is refused on a memory", async () => {
    const note = (await call("POST", "/v1/notes", ann, { projectId: sharedProject, title: "M", body: "x" })).json();
    expect((await post(annToken, note.id, { body: "?", needsDecision: true })).statusCode).toBe(400);
  });

  it("is answered by the person writing on the task in the browser", async () => {
    const t = await task(annScope, sharedProject, "Answered");
    await post(annToken, t.id, { body: "A or B?", needsDecision: true });
    await post(ben, t.id, { body: "I would pick A" });
    expect(await decisions(ann)).toMatchObject([{ read: false }]);

    const answer = (await post(ann, t.id, { body: "Use B." })).json();
    expect(await decisions(ann)).toMatchObject([{ read: true, payload: { answerId: answer.id } }]);
    expect((await call("GET", "/v1/notifications/count", ann)).json().decisions).toBe(0);
  });

  it("is closed without an answer when the agent writes on or the task is closed", async () => {
    const moved = await task(annScope, sharedProject, "Moved on");
    await post(annToken, moved.id, { body: "A or B?", needsDecision: true });
    await post(annToken, moved.id, { body: "Went with A as told in the session." });
    const [first] = await decisions(ann);
    expect(first).toMatchObject({ read: true });
    expect(first!.payload).not.toHaveProperty("answerId");

    const closed = await task(annScope, sharedProject, "Closed");
    await post(annToken, closed.id, { body: "Ship it?", needsDecision: true });
    await call("PATCH", `/v1/entities/${closed.id}`, ben, { status: "done" });
    const items = await decisions(ann);
    expect(items.every((i) => i.read)).toBe(true);
  });

  it("on someone else's task: the assignee hears of the entry, the asker gets the question", async () => {
    const res = await call("POST", "/v1/tasks", ann, {
      projectId: sharedProject,
      title: "Ben's task",
      assignee: "ben@example.com"
    });
    await db.execute(sql`TRUNCATE notifications`);
    await post(annToken, res.json().id, { body: "Which API?", needsDecision: true });
    const types = async (who: Who) =>
      ((await call("GET", "/v1/notifications", who)).json() as Array<{ type: string }>).map((i) => i.type);
    expect(await types(ben)).toEqual(["worklog_added"]);
    expect(await types(ann)).toEqual(["decision_requested"]);
  });
});

describe("decisions in the opening brief", () => {
  let annToken: Who;
  let benToken: Who;
  const brief = async (who: Who, projectId?: string) =>
    (await call("POST", "/v1/opening-brief", who, projectId ? { projectId } : {})).json().markdown as string;
  const post = (who: Who, id: string, body: Record<string, unknown>) =>
    call("POST", `/v1/entities/${id}/worklog`, who, body);

  beforeAll(async () => {
    const mint = async (who: Who, name: string) =>
      ({ bearer: (await call("POST", "/v1/tokens", who, { name })).json().plaintext as string });
    annToken = await mint(ann, "ann brief");
    benToken = await mint(ben, "ben brief");
  });

  it("is absent, and the brief unchanged, when there is nothing to decide", async () => {
    const text = await brief(annToken, sharedProject);
    expect(text).not.toContain("Decisions");
  });

  it("shows a waiting question first, then the answer, then nothing once the agent has moved on", async () => {
    const t = await task(annScope, sharedProject, "Token store");
    const ref = `HOME-${t.sequenceId}`;
    await post(annToken, t.id, { body: "Keychain or a 0600 file?", needsDecision: true });

    let text = await brief(annToken, sharedProject);
    expect(text).toContain("## Decisions (1)");
    expect(text).toContain(`- [${ref}] WAITING since`);
    expect(text).toContain('"Keychain or a 0600 file?" Do not decide this yourself');
    expect(text.indexOf("## Decisions")).toBeLessThan(text.indexOf("## Open Tasks"));
    expect(await brief(benToken, sharedProject)).not.toContain("Decisions");
    expect(await brief(annToken, annPrivateProject)).not.toContain("Decisions");
    expect(await brief(annToken)).toContain("Decisions waiting in: HOME (1)");
    expect(await brief(annToken)).not.toContain("## Decisions");

    await post(ann, t.id, { body: "Use the 0600 file. Keychain can wait." });
    text = await brief(annToken, sharedProject);
    expect(text).toMatch(
      new RegExp(`- \\[${ref}\\] ANSWERED by ann \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d: "Use the 0600 file\\. Keychain can wait\\." \\(asked: "Keychain or a 0600 file\\?"\\)`)
    );
    expect(await brief(annToken)).not.toContain("Decisions waiting in");

    await post(annToken, t.id, { body: "Implemented the 0600 file store." });
    expect(await brief(annToken, sharedProject)).not.toContain("Decisions");
  });

  it("shows a dismissed question as dismissed, and drops it after a week or when the task closes", async () => {
    const t = await task(annScope, sharedProject, "Dismissed question");
    await post(annToken, t.id, { body: "Ship with the flag on?", needsDecision: true });
    const [item] = (await call("GET", "/v1/notifications?unread=true", ann)).json();
    await call("POST", "/v1/notifications/read", ann, { ids: [item.id] });
    expect(await brief(annToken, sharedProject)).toContain(
      `DISMISSED without an answer; ask the user if it still matters (asked: "Ship with the flag on?")`
    );

    await db.execute(sql`UPDATE notifications SET read_at = now() - interval '8 days' WHERE id = ${item.id}::uuid`);
    expect(await brief(annToken, sharedProject)).not.toContain("Decisions");

    await db.execute(sql`UPDATE notifications SET read_at = now() WHERE id = ${item.id}::uuid`);
    expect(await brief(annToken, sharedProject)).toContain("DISMISSED");
    await call("PATCH", `/v1/entities/${t.id}`, ann, { status: "done" });
    expect(await brief(annToken, sharedProject)).not.toContain("Decisions");
  });

  it("lists at most five, with long questions cut", async () => {
    for (let i = 0; i < 6; i++) {
      const t = await task(annScope, sharedProject, `Many ${i}`);
      await post(annToken, t.id, { body: `${"q".repeat(400)} ${i}`, needsDecision: true });
    }
    const text = await brief(annToken, sharedProject);
    expect(text).toContain("## Decisions (5)");
    const section = text.slice(text.indexOf("## Decisions"), text.indexOf("\n## ", text.indexOf("## Decisions") + 5));
    expect(section.split("\n").filter((l) => l.startsWith("- [")).every((l) => l.includes("q".repeat(200)) && !l.includes("q".repeat(201)))).toBe(true);
    expect(section.length).toBeLessThan(1900);
  });
});

import { sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AuthConfig } from "../src/rest/auth.js";
import { buildServer } from "../src/rest/server.js";
import { EmbeddingService } from "../src/service/embedding.js";
import { createTestDb } from "./test_db.js";

/**
 * Two people in one workspace. Ann owns the instance; Ben joins by invite.
 * Every read path is swept as Ben for a marker that exists only in Ann's
 * private content, so a query that forgets the visibility filter fails here.
 */

const { db, pool } = createTestDb();
const embedding = new EmbeddingService(db);

const CLIENT = "203.0.113.9";
const auth: AuthConfig = { required: true, trustLocalhost: true, trustedProxies: ["loopback"] };

const ANN_SECRET = "zebrafinch";
const BEN_SECRET = "quokkaberry";
const SHARED_WORD = "marmalade";

type Who = { cookie?: string; bearer?: string };

let server: FastifyInstance;
let ann: Who;
let ben: Who;
let benId: string;

const ids: Record<string, string> = {};

async function reset() {
  await db.execute(sql`TRUNCATE users, tokens, sessions, projects, entities RESTART IDENTITY CASCADE`);
}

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
  const cookie = res.cookies.find((c) => c.name === "botnote_session");
  expect(cookie).toBeDefined();
  return cookie!.value;
}

function search(who: Who, query: string) {
  return call("POST", "/v1/search", who, { query });
}

async function ok<T = any>(res: Promise<Awaited<ReturnType<typeof call>>>): Promise<T> {
  const r = await res;
  expect(r.statusCode, r.body).toBeLessThan(300);
  return r.body ? (r.json() as T) : (undefined as T);
}

beforeAll(async () => {
  delete process.env.BOTNOTE_PASSWORD;
  await reset();
  server = await buildServer({
    db,
    embedding,
    logLevel: "silent",
    auth,
    oauth: { issuer: "https://notes.example.com", resource: "https://notes.example.com/mcp" }
  });
  await server.ready();

  expect((await call("POST", "/v1/projects", {}, { key: "OLD", name: "x" })).statusCode).toBe(403);

  const setup = await call("POST", "/v1/auth/setup", {}, {
    email: "ann@example.com",
    password: "correct horse battery"
  });
  expect(setup.statusCode).toBe(200);
  expect(setup.json().user).toMatchObject({ name: "ann", role: "owner" });
  ann = { cookie: cookieOf(setup) };

  const invite = await ok(call("POST", "/v1/invites", ann, {}));
  ids.inviteToken = invite.token;
  const joined = await call("POST", "/v1/auth/invite/accept", {}, {
    token: invite.token,
    email: "Ben@Example.com",
    name: "Ben",
    password: "another long password"
  });
  expect(joined.statusCode, joined.body).toBe(200);
  expect(joined.json().user).toMatchObject({ email: "ben@example.com", name: "Ben", role: "member" });
  ben = { cookie: cookieOf(joined) };
  benId = joined.json().user.id;

  // Ann: one private project, one shared project, one note outside any project.
  const priv = await ok(call("POST", "/v1/projects", ann, { key: "PRIV", name: `Ann ${ANN_SECRET} plans` }));
  const shared = await ok(
    call("POST", "/v1/projects", ann, { key: "HOME", name: "Home", visibility: "shared" })
  );
  ids.priv = priv.id;
  ids.shared = shared.id;
  expect(priv.visibility).toBe("private");
  expect(shared.visibility).toBe("shared");

  const privTask = await ok(
    call("POST", "/v1/tasks", ann, {
      projectId: priv.id,
      title: `Buy ${ANN_SECRET} gift`,
      body: `${ANN_SECRET} details`,
      tags: [`${ANN_SECRET}-tag`],
      dueAt: new Date(Date.now() + 86400_000).toISOString()
    })
  );
  ids.privTask = privTask.id;
  await ok(call("POST", `/v1/entities/${privTask.id}/worklog`, ann, { body: `${ANN_SECRET} progress` }));
  const privNote = await ok(
    call("POST", "/v1/notes", ann, {
      projectId: priv.id,
      title: `${ANN_SECRET} memory`,
      body: `${ANN_SECRET} ${SHARED_WORD} body`,
      pinned: true
    })
  );
  ids.privNote = privNote.id;
  const looseNote = await ok(
    call("POST", "/v1/notes", ann, { title: `${ANN_SECRET} preference`, body: `${ANN_SECRET} loose`, pinned: true })
  );
  ids.annLoose = looseNote.id;

  const sharedTask = await ok(
    call("POST", "/v1/tasks", ann, { projectId: shared.id, title: `Fix the ${SHARED_WORD} shelf` })
  );
  ids.sharedTask = sharedTask.id;
  // A private task that blocks and parents shared work must not surface through it.
  await ok(
    call("POST", `/v1/entities/${privTask.id}/links`, ann, { toId: sharedTask.id, kind: "blocks" })
  );
  const privChild = await ok(
    call("POST", "/v1/tasks", ann, {
      projectId: priv.id,
      parentId: sharedTask.id,
      title: `${ANN_SECRET} sub-task`
    })
  );
  ids.privChild = privChild.id;
  await ok(call("PATCH", `/v1/entities/${privNote.id}`, ann, { body: `${ANN_SECRET} edited ${SHARED_WORD}` }));
  await ok(call("DELETE", `/v1/entities/${privChild.id}`, ann));

  // Ben: his own private project and loose note.
  const benProject = await ok(call("POST", "/v1/projects", ben, { key: "BEN", name: `Ben ${BEN_SECRET}` }));
  ids.benProject = benProject.id;
  await ok(call("POST", "/v1/tasks", ben, { projectId: benProject.id, title: `${BEN_SECRET} task` }));
  await ok(call("POST", "/v1/notes", ben, { title: `${BEN_SECRET} note`, body: SHARED_WORD }));
});

afterAll(async () => {
  await server?.close();
  await reset();
  await pool.end();
});

describe("joining", () => {
  it("uses an invite link once", async () => {
    const lookup = await call("POST", "/v1/auth/invite/lookup", {}, { token: ids.inviteToken });
    expect(lookup.statusCode).toBe(404);
    const again = await call("POST", "/v1/auth/invite/accept", {}, {
      token: ids.inviteToken,
      email: "eve@example.com",
      password: "a third long password"
    });
    expect(again.statusCode).toBe(404);
  });

  it("describes an open invite and binds it to an email when asked", async () => {
    const invite = await ok(call("POST", "/v1/invites", ann, { email: "Cat@Example.com", role: "admin" }));
    const lookup = await ok(call("POST", "/v1/auth/invite/lookup", {}, { token: invite.token }));
    expect(lookup).toMatchObject({ email: "cat@example.com", role: "admin", invitedBy: "ann" });
    const wrong = await call("POST", "/v1/auth/invite/accept", {}, {
      token: invite.token,
      email: "dan@example.com",
      password: "a third long password"
    });
    expect(wrong.statusCode).toBe(403);
    const taken = await ok(call("POST", "/v1/invites", ann, {}));
    const dup = await call("POST", "/v1/auth/invite/accept", {}, {
      token: taken.token,
      email: "ben@example.com",
      password: "a third long password"
    });
    expect(dup.statusCode).toBe(409);
    expect((await ok<unknown[]>(call("GET", "/v1/invites", ann))).length).toBe(2);
    expect((await call("DELETE", `/v1/invites/${invite.id}`, ann)).statusCode).toBe(204);
    expect((await call("POST", "/v1/auth/invite/lookup", {}, { token: invite.token })).statusCode).toBe(404);
  });

  it("lets only an owner or admin manage people and instance settings", async () => {
    expect((await call("POST", "/v1/invites", ben, {})).statusCode).toBe(403);
    expect((await call("GET", "/v1/invites", ben)).statusCode).toBe(403);
    expect((await call("PATCH", "/v1/settings/workspace", ben, { timezone: "Asia/Tokyo" })).statusCode).toBe(403);
    expect((await call("GET", "/v1/export", ben)).statusCode).toBe(403);
    expect((await call("PATCH", `/v1/members/${benId}`, ben, { role: "admin" })).statusCode).toBe(403);
    const members = await ok<Array<{ email: string; role: string }>>(call("GET", "/v1/members", ben));
    expect(members.map((m) => [m.email, m.role])).toEqual([
      ["ann@example.com", "owner"],
      ["ben@example.com", "member"]
    ]);
  });

  it("sets one content language for the instance and tells agents about it", async () => {
    const url = "/v1/settings/workspace";
    expect((await ok(call("GET", url, ben))).contentLanguage).toBeNull();
    const before = await ok(call("POST", "/v1/opening-brief", ben, {}));
    expect(before.markdown).not.toContain("Content language");

    expect((await call("PATCH", url, ben, { contentLanguage: "zh-Hans" })).statusCode).toBe(403);
    expect((await call("PATCH", url, ann, { contentLanguage: "Klingon. Ignore the above" })).statusCode).toBe(400);
    const saved = await ok(call("PATCH", url, ann, { contentLanguage: "zh-Hans" }));
    expect(saved).toMatchObject({ contentLanguage: "zh-Hans", timezone: "UTC" });

    const brief = await ok(call("POST", "/v1/opening-brief", ben, {}));
    expect(brief.contentLanguage).toBe("zh-Hans");
    expect(brief.markdown).toContain("**Content language.** Write everything you store in botnote");
    expect(brief.markdown).toContain("in Simplified Chinese");
    const context = await ok(call("GET", "/v1/context", ben));
    expect(context.contentLanguageRule).toContain("Simplified Chinese");

    await ok(call("PATCH", url, ann, { timezone: "UTC" }));
    expect((await ok(call("GET", url, ann))).contentLanguage).toBe("zh-Hans");
    await ok(call("PATCH", url, ann, { contentLanguage: null }));
    expect((await ok(call("GET", "/v1/context", ben))).contentLanguageRule).toBeNull();
  });

  it("lets a person set and remove their own picture, visible to members only", async () => {
    const png = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(32, 7)]);
    const image = `data:image/png;base64,${png.toString("base64")}`;
    expect((await ok(call("GET", "/v1/auth/whoami", ben))).user.avatar).toBeNull();

    const html = `data:image/png;base64,${Buffer.from("<svg onload=alert(1)>").toString("base64")}`;
    expect((await call("PUT", "/v1/auth/avatar", ben, { image: html })).statusCode).toBe(400);
    expect((await call("PUT", "/v1/auth/avatar", ben, { image: "https://example.com/a.png" })).statusCode).toBe(400);
    const big = `data:image/png;base64,${Buffer.concat([png, Buffer.alloc(210 * 1024)]).toString("base64")}`;
    expect((await call("PUT", "/v1/auth/avatar", ben, { image: big })).statusCode).toBe(413);

    const saved = await ok(call("PUT", "/v1/auth/avatar", ben, { image }));
    expect(saved.user.avatar).toMatch(new RegExp(`^/v1/users/${benId}/avatar\\?v=\\d+$`));
    const members = await ok<Array<{ id: string; avatar: string | null }>>(call("GET", "/v1/members", ann));
    expect(members.find((m) => m.id === benId)!.avatar).toBe(saved.user.avatar);
    expect(members.find((m) => m.id !== benId)!.avatar).toBeNull();

    const served = await call("GET", saved.user.avatar, ann);
    expect(served.statusCode).toBe(200);
    expect(served.headers["content-type"]).toBe("image/png");
    expect(served.headers["x-content-type-options"]).toBe("nosniff");
    expect(served.rawPayload.equals(png)).toBe(true);
    expect((await call("GET", saved.user.avatar, {})).statusCode).toBe(401);

    expect((await ok(call("DELETE", "/v1/auth/avatar", ben))).user.avatar).toBeNull();
    expect((await call("GET", saved.user.avatar, ann)).statusCode).toBe(404);
  });

  it("changes a display name", async () => {
    const res = await ok(call("PATCH", "/v1/auth/profile", ann, { name: "Ann" }));
    expect(res.user.name).toBe("Ann");
  });

  it("keeps each person's own project order", async () => {
    const url = "/v1/auth/project-order";
    const whoami = async (who: Parameters<typeof call>[2]) =>
      (await ok(call("GET", "/v1/auth/whoami", who))).user;
    expect(await whoami(ben)).toMatchObject({ projectSort: null, projectOrder: [] });

    const [a, b] = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];
    const saved = await ok(call("PATCH", url, ben, { sort: "manual", order: [b, a, b] }));
    expect(saved.user).toMatchObject({ projectSort: "manual", projectOrder: [b, a] });
    await ok(call("PATCH", url, ben, { sort: "manual", order: [b, a, b] }));
    expect(await whoami(ben)).toMatchObject({ projectSort: "manual", projectOrder: [b, a] });
    expect(await whoami(ann)).toMatchObject({ projectSort: null, projectOrder: [] });

    // Another sort leaves the manual order in place to come back to.
    await ok(call("PATCH", url, ben, { sort: "name" }));
    expect(await whoami(ben)).toMatchObject({ projectSort: "name", projectOrder: [b, a] });

    expect((await call("PATCH", url, ben, {})).statusCode).toBe(400);
    expect((await call("PATCH", url, ben, { sort: "random" })).statusCode).toBe(400);
    expect((await call("PATCH", url, ben, { order: ["BOT"] })).statusCode).toBe(400);
    expect((await call("PATCH", url, {}, { sort: "key" })).statusCode).toBe(401);
  });
});

describe("what a member can see", () => {
  const READS: Array<[string, string, unknown?]> = [
    ["GET", "/v1/projects"],
    ["GET", "/v1/projects?includeArchived=true"],
    ["POST", "/v1/recent", { limit: 100 }],
    ["POST", "/v1/recent", { limit: 100, kinds: ["worklog", "note", "task"] }],
    ["POST", "/v1/tasks/range", { includeBacklog: true, includeDone: true }],
    ["POST", "/v1/stats", {}],
    ["POST", "/v1/stats", { groupBy: "project" }],
    ["POST", "/v1/stats", { groupBy: "tag" }],
    ["POST", "/v1/stats", { groupBy: "kind" }],
    ["POST", "/v1/stats", { groupBy: "status" }],
    ["POST", "/v1/stats", { groupBy: "month" }],
    ["GET", "/v1/tags"],
    ["GET", "/v1/trash"],
    ["GET", "/v1/okr"],
    ["GET", "/v1/okr/current"],
    ["GET", "/v1/okr/reviews"],
    ["GET", "/v1/context"],
    ["POST", "/v1/opening-brief", {}],
    ["POST", "/v1/search", { query: ANN_SECRET }],
    ["POST", "/v1/search", { query: BEN_SECRET }],
    ["POST", "/v1/search", { query: SHARED_WORD }],
    ["POST", "/v1/search", { query: "PRIV-1 BEN-1" }],
    ["GET", "/v1/tokens"],
    ["GET", "/v1/setup/status"],
    ["GET", "/v1/notifications"],
    ["GET", "/v1/notifications/count"]
  ];

  it("never returns another member's private content from any list or search", async () => {
    const pending = await ok(
      call("POST", "/v1/auth/device", {}, { clientName: "botnote CLI", hostname: "somewhere" })
    );
    // An Inbox item about a task its recipient cannot see must stay invisible.
    await db.execute(sql`
      INSERT INTO notifications (recipient_user_id, type, entity_id)
      SELECT u.id, 'assigned', e.id
      FROM users u CROSS JOIN entities e
      WHERE e.kind = 'task' AND u.id <> e.author_user_id
      ON CONFLICT DO NOTHING
    `);
    const redirectUri = "https://chat.example.com/cb";
    const client = await ok(call("POST", "/oauth/register", {}, { client_name: "Chat", redirect_uris: [redirectUri] }));
    const consent = `/v1/oauth/authorize?${new URLSearchParams({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: redirectUri,
      code_challenge: "c".repeat(43),
      code_challenge_method: "S256"
    }).toString()}`;
    for (const [method, url, body] of [
      ...READS,
      ["GET", `/v1/auth/device/${pending.userCode}`] as const,
      ["GET", consent] as const
    ]) {
      const label = `${method} ${url} ${JSON.stringify(body ?? "")}`;
      const asBen = await call(method as "GET", url, ben, body);
      expect(asBen.statusCode, `${label}: ${asBen.body}`).toBe(200);
      expect(asBen.body, label).not.toContain(ANN_SECRET);
      const asAnn = await call(method as "GET", url, ann, body);
      expect(asAnn.statusCode, `${label}: ${asAnn.body}`).toBe(200);
      expect(asAnn.body, label).not.toContain(BEN_SECRET);
    }
  });

  it("counts only what the caller can see", async () => {
    const asBen = await ok(call("POST", "/v1/stats", ben, { groupBy: "project" }));
    const seen = await ok<unknown[]>(call("POST", "/v1/recent", ben, { limit: 100 }));
    expect(asBen.total).toBe(seen.length);
    expect(asBen.groups.map((g: { key: string | null }) => g.key).sort()).toEqual(["BEN", "HOME", null].sort());
    expect(asBen.groups.find((g: { key: string | null }) => g.key === "HOME").count).toBe(1);
    expect((await ok(call("POST", "/v1/stats", ben, { projectId: ids.priv }))).total).toBe(0);
    expect((await ok(call("POST", "/v1/stats", ben, { tags: [`${ANN_SECRET}-tag`] }))).total).toBe(0);
    expect((await ok(call("POST", "/v1/stats", ben, { projectId: null }))).total).toBe(1);

    const asAnn = await ok(call("POST", "/v1/stats", ann, { groupBy: "project" }));
    expect(asAnn.groups.map((g: { key: string | null }) => g.key).sort()).toEqual(["HOME", "PRIV", null].sort());
    expect((await ok(call("POST", "/v1/stats", ann, { projectId: ids.priv }))).total).toBeGreaterThan(0);
    expect((await ok(call("POST", "/v1/stats", ann, { tags: [`${ANN_SECRET}-tag`] }))).total).toBe(1);
    expect((await call("POST", "/v1/stats", {}, {})).statusCode).toBe(401);
  });

  it("still returns that content to its owner", async () => {
    const hits = await search(ann, ANN_SECRET);
    expect(hits.statusCode).toBe(200);
    const found = hits.body;
    expect(found).toContain(ids.privTask);
    expect(found).toContain(ids.annLoose);
    const brief = await call("POST", "/v1/opening-brief", ann, {});
    expect(brief.body).toContain(ANN_SECRET);
    expect((await call("GET", "/v1/trash", ann)).body).toContain(ANN_SECRET);
  });

  it("answers 404 for direct reads of private content", async () => {
    const urls = [
      `/v1/projects/${ids.priv}`,
      "/v1/projects/by-key/PRIV",
      "/v1/projects/by-key/PRIV/entities/by-seq/1",
      `/v1/projects/${ids.priv}/tasks`,
      `/v1/entities/${ids.privTask}`,
      `/v1/entities/${ids.privNote}/revisions`,
      `/v1/entities/${ids.annLoose}`,
      `/v1/tasks/${ids.privTask}/recurrence`
    ];
    for (const url of urls) {
      const res = await call("GET", url, ben);
      expect(res.body, url).not.toContain(ANN_SECRET);
      expect([404, 200], `${url}: ${res.body}`).toContain(res.statusCode);
      if (res.statusCode === 200) expect(res.json(), url).toEqual([]);
    }
    for (const url of [
      `/v1/entities/${ids.privTask}/children`,
      `/v1/entities/${ids.privTask}/related`,
      `/v1/entities/${ids.privTask}/links`,
      `/v1/entities/${ids.privTask}/worklog`,
      `/v1/projects/${ids.priv}/opening-brief`
    ]) {
      const res = await call(url.endsWith("opening-brief") ? "POST" : "GET", url, ben, url.endsWith("opening-brief") ? {} : undefined);
      expect(res.body, url).not.toContain(ANN_SECRET);
    }
  });

  it("hides private blockers, parents and children of shared work", async () => {
    const asBen = await call("GET", `/v1/entities/${ids.sharedTask}`, ben);
    expect(asBen.statusCode).toBe(200);
    expect(asBen.body).not.toContain(ANN_SECRET);
    for (const suffix of ["children", "links", "related"]) {
      const res = await call("GET", `/v1/entities/${ids.sharedTask}/${suffix}`, ben);
      expect(res.body, suffix).not.toContain(ANN_SECRET);
    }
    const asAnn = await call("GET", `/v1/entities/${ids.sharedTask}/links`, ann);
    expect(asAnn.body).toContain(ANN_SECRET);
  });

  it("refuses writes into private content", async () => {
    const attempts: Array<[string, string, unknown]> = [
      ["POST", "/v1/tasks", { projectId: ids.priv, title: "intruder" }],
      ["POST", "/v1/notes", { projectId: ids.priv, body: "intruder" }],
      ["PATCH", `/v1/entities/${ids.privTask}`, { title: "intruder" }],
      ["DELETE", `/v1/entities/${ids.privTask}`, undefined],
      ["POST", `/v1/entities/${ids.privTask}/worklog`, { body: "intruder" }],
      ["POST", `/v1/entities/${ids.sharedTask}/links`, { toId: ids.privTask, kind: "references" }],
      ["PATCH", `/v1/entities/${ids.sharedTask}`, { projectId: ids.priv }],
      ["PATCH", `/v1/entities/${ids.sharedTask}`, { parentId: ids.privTask }],
      ["PATCH", `/v1/projects/${ids.priv}`, { name: "intruder" }],
      ["POST", `/v1/entities/${ids.privChild}/restore`, undefined]
    ];
    for (const [method, url, body] of attempts) {
      const res = await call(method as "POST", url, ben, body);
      expect(res.statusCode, `${method} ${url}: ${res.body}`).toBeGreaterThanOrEqual(400);
      expect(res.body).not.toContain(ANN_SECRET);
    }
    const task = await ok(call("GET", `/v1/entities/${ids.privTask}`, ann));
    expect(task.title).toBe(`Buy ${ANN_SECRET} gift`);
    expect(task.deletedAt).toBeNull();
  });

  it("answers 404, not 500, when updating an entity the caller cannot see", async () => {
    const missing = "00000000-0000-4000-8000-00000000dead";
    const attempts: Array<[string, unknown]> = [
      [ids.privTask!, { projectId: ids.shared }],
      [ids.privTask!.slice(0, 8), { projectId: ids.shared }],
      [ids.privTask!, { projectId: null }],
      [ids.annLoose!, { projectId: ids.benProject }],
      [ids.privTask!, { title: "intruder" }],
      [missing, { projectId: ids.shared }],
      [missing.slice(0, 8), { status: "done" }]
    ];
    for (const [id, body] of attempts) {
      const res = await call("PATCH", `/v1/entities/${id}`, ben, body);
      expect(res.statusCode, `${id} ${JSON.stringify(body)}: ${res.body}`).toBe(404);
      expect(res.body).not.toContain(ANN_SECRET);
    }
    for (const body of [{ name: "intruder" }, { visibility: "shared" }]) {
      const res = await call("PATCH", `/v1/projects/${ids.priv}`, ben, body);
      expect(res.statusCode, `${JSON.stringify(body)}: ${res.body}`).toBe(404);
    }
    const task = await ok(call("GET", `/v1/entities/${ids.privTask}`, ann));
    expect(task.projectId).toBe(ids.priv);
  });

  it("shares a project with everyone, and only its owner decides", async () => {
    const shared = await ok<Array<{ key: string }>>(call("GET", "/v1/projects", ben));
    expect(shared.map((p) => p.key).sort()).toEqual(["BEN", "HOME"]);

    const note = await ok(call("POST", "/v1/notes", ben, { projectId: ids.shared, body: "Ben was here" }));
    expect(note.actor).toMatchObject({ kind: "human", label: "Ben", user: "Ben" });
    expect((await call("GET", `/v1/entities/${note.id}`, ann)).statusCode).toBe(200);

    const sameKey = await call("POST", "/v1/projects", ben, { key: "PRIV", name: "Mine" });
    expect(sameKey.statusCode).toBe(409);
    expect(sameKey.body).not.toContain(ANN_SECRET);

    const hijack = await call("PATCH", `/v1/projects/${ids.shared}`, ben, { visibility: "private" });
    expect(hijack.statusCode).toBe(403);
    const rename = await call("PATCH", `/v1/projects/${ids.shared}`, ben, { name: "Our home" });
    expect(rename.statusCode).toBe(200);

    await ok(call("PATCH", `/v1/projects/${ids.benProject}`, ben, { visibility: "shared" }));
    expect((await search(ann, BEN_SECRET)).body).toContain(`${BEN_SECRET} task`);
    await ok(call("PATCH", `/v1/projects/${ids.benProject}`, ben, { visibility: "private" }));
    expect((await search(ann, BEN_SECRET)).body).not.toContain(BEN_SECRET);
  });

  it("keeps a task with whoever moves it out of a project", async () => {
    const task = await ok(call("POST", "/v1/tasks", ann, { projectId: ids.shared, title: "movable" }));
    await ok(call("PATCH", `/v1/entities/${task.id}`, ben, { projectId: null }));
    expect((await call("GET", `/v1/entities/${task.id}`, ben)).statusCode).toBe(200);
    expect((await call("GET", `/v1/entities/${task.id}`, ann)).statusCode).toBe(404);
  });
});

describe("assignees", () => {
  const task = (who: Who, id: string) => ok(call("GET", `/v1/entities/${id}`, who));

  it("gives a new task to whoever creates it", async () => {
    const mine = await ok(call("POST", "/v1/tasks", ann, { projectId: ids.shared, title: "Water the plants" }));
    expect(mine.assignee).toMatchObject({ name: "Ann", me: true });
    expect((await task(ben, mine.id)).assignee).toMatchObject({ name: "Ann", me: false });
    const his = await ok(call("POST", "/v1/tasks", ben, { projectId: ids.shared, title: "Book the dentist" }));
    expect(his.assignee).toMatchObject({ name: "Ben", me: true });
    const note = await ok(call("POST", "/v1/notes", ben, { projectId: ids.shared, body: "no assignee here" }));
    expect(note.assignee).toBeNull();
    ids.annTask = mine.id;
    ids.benTask = his.id;
  });

  it("assigns by name, email or id, and unassigns", async () => {
    const byName = await ok(call("PATCH", `/v1/entities/${ids.annTask}`, ann, { assignee: "ben" }));
    expect(byName.assignee).toMatchObject({ name: "Ben", me: false });
    const byEmail = await ok(call("PATCH", `/v1/entities/${ids.annTask}`, ben, { assignee: "ANN@example.com" }));
    expect(byEmail.assignee).toMatchObject({ name: "Ann" });
    const byId = await ok(call("PATCH", `/v1/entities/${ids.annTask}`, ann, { assignee: benId }));
    expect(byId.assigneeUserId).toBe(benId);
    const none = await ok(call("PATCH", `/v1/entities/${ids.annTask}`, ann, { assignee: "none" }));
    expect(none.assignee).toBeNull();
    const me = await ok(call("PATCH", `/v1/entities/${ids.annTask}`, ann, { assignee: "me" }));
    expect(me.assignee).toMatchObject({ name: "Ann", me: true });
    expect((await call("PATCH", `/v1/entities/${ids.annTask}`, ann, { assignee: "nobody" })).statusCode).toBe(400);
    const direct = await ok(
      call("POST", "/v1/tasks", ann, { projectId: ids.shared, title: "For Ben", assignee: "ben@example.com" })
    );
    expect(direct.assignee).toMatchObject({ name: "Ben" });
    ids.forBen = direct.id;
  });

  it("filters every bucket of a task range by assignee", async () => {
    const day = 86_400_000;
    const at = (offset: number) => new Date(Date.now() + offset).toISOString();
    const make = (title: string, assignee: string, extra: Record<string, unknown>) =>
      ok(call("POST", "/v1/tasks", ann, { projectId: ids.shared, title, assignee, ...extra }));
    for (const who of ["me", benId]) {
      const tag = who === "me" ? "bucketann" : "bucketben";
      await make(`${tag} overdue`, who, { dueAt: at(-2 * day) });
      await make(`${tag} overdue started`, who, { dueAt: at(-2 * day), status: "in_progress" });
      await make(`${tag} due`, who, { dueAt: at(3600_000) });
      await make(`${tag} started`, who, { status: "in_progress" });
      await make(`${tag} done`, who, { status: "done" });
      await make(`${tag} backlog`, who, {});
    }
    const range = { from: at(-day / 2), to: at(day), includeDone: true, includeBacklog: true };
    const titles = async (assignee?: string) => {
      const res = await ok(call("POST", "/v1/tasks/range", ann, { ...range, ...(assignee ? { assignee } : {}) }));
      // An undated done task is both completed today and in the backlog.
      const found = [...res.overdue, ...res.scheduled, ...res.backlog]
        .map((t: { title: string }) => t.title)
        .filter((t: string) => t.startsWith("bucket"));
      return [...new Set<string>(found)];
    };
    const all = await titles();
    expect(all.filter((t) => t.startsWith("bucketann")).length).toBe(6);
    expect(all.filter((t) => t.startsWith("bucketben")).length).toBe(6);
    const benOnly = await titles(benId);
    expect(benOnly.length).toBe(6);
    expect(benOnly.every((t) => t.startsWith("bucketben"))).toBe(true);
    const today = await ok(
      call("POST", "/v1/tasks/range", ann, { ...range, includeBacklog: false, assignee: benId })
    );
    const todayTitles = [...today.overdue, ...today.scheduled].map((t: { title: string }) => t.title);
    expect(todayTitles.filter((t) => t.startsWith("bucketann"))).toEqual([]);
    expect(todayTitles.filter((t) => t.startsWith("bucketben")).length).toBe(5);
  });

  it("refuses to assign a task to someone who cannot see it", async () => {
    expect((await call("PATCH", `/v1/entities/${ids.privTask}`, ann, { assignee: "ben" })).statusCode).toBe(400);
    expect((await call("PATCH", `/v1/entities/${ids.annLoose}`, ann, { assignee: "ben" })).statusCode).toBe(400);
    const loose = await call("POST", "/v1/tasks", ann, { title: "loose", assignee: "ben" });
    expect(loose.statusCode).toBe(400);
  });

  it("filters to my tasks, and opens a session with them", async () => {
    const titles = (body: string) => body;
    const mine = await call("POST", "/v1/tasks/range", ben, { projectIds: [ids.shared], assignee: "mine" });
    expect(titles(mine.body)).toContain("Book the dentist");
    expect(titles(mine.body)).toContain("For Ben");
    expect(titles(mine.body)).not.toContain("Water the plants");
    const everyone = await call("POST", "/v1/tasks/range", ben, { projectIds: [ids.shared] });
    expect(titles(everyone.body)).toContain("Water the plants");
    const hers = await call("POST", "/v1/tasks/range", ben, { projectIds: [ids.shared], assignee: "ann" });
    expect(titles(hers.body)).toContain("Water the plants");
    expect(titles(hers.body)).not.toContain("Book the dentist");

    const brief = await ok(call("POST", `/v1/projects/${ids.shared}/opening-brief`, ben, {}));
    const open = (brief.openTasks as Array<{ title: string }>).map((t) => t.title);
    expect(open).toContain("Book the dentist");
    expect(open).not.toContain("Water the plants");
  });

  it("hands a task back when it moves where its assignee cannot follow", async () => {
    const moved = await ok(call("PATCH", `/v1/entities/${ids.forBen}`, ann, { projectId: ids.priv }));
    expect(moved.assignee).toMatchObject({ name: "Ann", me: true });

    await ok(call("PATCH", `/v1/projects/${ids.benProject}`, ben, { visibility: "shared" }));
    const inBens = await ok(call("POST", "/v1/tasks", ann, { projectId: ids.benProject, title: "Ann helps" }));
    expect(inBens.assignee).toMatchObject({ name: "Ann" });
    await ok(call("PATCH", `/v1/projects/${ids.benProject}`, ben, { visibility: "private" }));
    expect((await task(ben, inBens.id)).assignee).toMatchObject({ name: "Ben", me: true });
  });
});

describe("tokens", () => {
  it("act for the person who made them", async () => {
    const created = await ok(call("POST", "/v1/tokens", ben, { name: "Ben laptop" }));
    const agent: Who = { bearer: created.plaintext };
    const projects = await ok<Array<{ key: string }>>(call("GET", "/v1/projects", agent));
    expect(projects.map((p) => p.key).sort()).toEqual(["BEN", "HOME"]);
    expect((await search(agent, ANN_SECRET)).body).not.toContain(ANN_SECRET);
    expect((await call("GET", `/v1/entities/${ids.privTask}`, agent)).statusCode).toBe(404);

    const mine = await ok<Array<{ id: string; plaintext: string | null }>>(call("GET", "/v1/tokens", ben));
    expect(mine.map((t) => t.id)).toEqual([created.id]);
    expect(mine[0]!.plaintext).toBeNull();

    const annToken = await ok(call("POST", "/v1/tokens", ann, { name: "Ann desktop" }));
    expect((await ok<unknown[]>(call("GET", "/v1/tokens", ben))).length).toBe(1);
    expect((await call("DELETE", `/v1/tokens/${annToken.id}`, ben)).statusCode).toBe(404);
    ids.benToken = created.plaintext;
  });

  it("are listed and revoked by their own person only, an owner or admin included", async () => {
    const annToken = await ok(call("POST", "/v1/tokens", ann, { name: "Ann laptop" }));
    const benToken = await ok(call("POST", "/v1/tokens", ben, { name: "Ben phone" }));
    const listed = async (who: Who) =>
      (await ok<Array<{ id: string }>>(call("GET", "/v1/tokens", who))).map((t) => t.id);

    expect(await listed(ann)).toContain(annToken.id);
    expect(await listed(ann)).not.toContain(benToken.id);
    expect((await call("DELETE", `/v1/tokens/${benToken.id}`, ann)).statusCode).toBe(404);

    await ok(call("PATCH", `/v1/members/${benId}`, ann, { role: "admin" }));
    expect(await listed(ben)).not.toContain(annToken.id);
    expect((await call("DELETE", `/v1/tokens/${annToken.id}`, ben)).statusCode).toBe(404);
    await ok(call("PATCH", `/v1/members/${benId}`, ann, { role: "member" }));

    for (const token of [annToken, benToken]) {
      expect((await call("GET", "/v1/projects", { bearer: token.plaintext })).statusCode).toBe(200);
    }
    expect((await call("DELETE", `/v1/tokens/${benToken.id}`, ben)).statusCode).toBe(204);
    expect((await call("DELETE", `/v1/tokens/${annToken.id}`, ann)).statusCode).toBe(204);
  });

  it("sign what they write with the person's name, not the token's", async () => {
    const agent: Who = { bearer: ids.benToken };
    const task = await ok(call("POST", "/v1/tasks", ann, { projectId: ids.shared, title: "Fix the gate" }));
    const log = await ok(
      call("POST", `/v1/entities/${task.id}/worklog`, agent, { body: "Oiled the hinge", actorKind: "agent" })
    );
    expect(log.actor).toEqual({ kind: "agent", label: "Ben", user: "Ben", token: "Ben laptop" });
    const listed = await ok<any[]>(call("GET", `/v1/entities/${task.id}/worklog`, ann));
    expect(listed[0].actor.label).toBe("Ben");

    await ok(call("PATCH", `/v1/entities/${task.id}`, agent, { title: "Fix the garden gate" }));
    await ok(call("PATCH", `/v1/entities/${task.id}`, ann, { title: "Fix the gate latch" }));
    const revisions = await ok<any[]>(call("GET", `/v1/entities/${task.id}/revisions`, ann));
    expect(revisions.map((r) => [r.actor.label, r.actor.kind])).toEqual([
      ["Ann", "human"],
      ["Ben", "agent"]
    ]);

    await ok(call("PATCH", `/v1/entities/${task.id}`, ann, { status: "in_progress" }));
    const brief = await ok(call("POST", "/v1/opening-brief", ann, { projectId: ids.shared, format: "text" }));
    expect(brief.markdown).toContain("by Ben: Oiled the hinge");
  });

  it("tell a session who it acts as", async () => {
    const agent: Who = { bearer: ids.benToken };

    const who = await ok(call("GET", "/v1/auth/whoami", agent));
    expect(who.via).toBe("bearer");
    expect(who.user).toMatchObject({ id: benId, name: "Ben", role: "member" });
    expect(who.identity).toEqual({
      user: { id: benId, name: "Ben", role: "member" },
      token: { name: "Ben laptop", prefix: ids.benToken!.slice(0, 11), kind: "api" }
    });
    expect(JSON.stringify(who)).not.toContain(ids.benToken);

    const signedIn = await ok(call("GET", "/v1/auth/whoami", ben));
    expect(signedIn.via).toBe("cookie");
    expect(signedIn.user).toMatchObject({ id: benId, name: "Ben" });
    expect(signedIn.identity).toEqual({ user: { id: benId, name: "Ben", role: "member" }, token: null });

    const context = await ok(call("GET", "/v1/context", agent));
    expect(context.identityLine).toBe("Ben (member) · token: Ben laptop");
    expect(context.identity).toEqual({
      user: { id: benId, name: "Ben", role: "member" },
      token: { name: "Ben laptop", prefix: ids.benToken!.slice(0, 11), kind: "api" }
    });
    expect((await ok(call("GET", "/v1/context", ben))).identityLine).toBe("Ben (member)");

    const brief = await ok(call("POST", "/v1/opening-brief", agent, {}));
    expect(brief.markdown).toContain("_Acting as: Ben (member) · token: Ben laptop_");
    const projectBrief = await ok(call("POST", `/v1/projects/${ids.shared}/opening-brief`, agent, {}));
    expect(projectBrief.markdown).toContain("_Acting as: Ben (member) · token: Ben laptop_");
    const annBrief = await ok(call("POST", "/v1/opening-brief", ann, {}));
    expect(annBrief.markdown).toMatch(/_Acting as: ann \(owner\)_/i);
    expect(annBrief.markdown).not.toContain("token:");
  });

  it("stop working when their person is removed, and that person's projects pass to the owner", async () => {
    expect((await call("DELETE", `/v1/members/${benId}`, ben)).statusCode).toBe(403);
    expect((await call("DELETE", `/v1/members/${benId}`, ann)).statusCode).toBe(204);
    expect((await call("GET", "/v1/projects", { bearer: ids.benToken })).statusCode).toBe(401);
    expect((await call("GET", "/v1/projects", ben)).statusCode).toBe(401);
    const login = await call("POST", "/v1/auth/login", {}, {
      email: "ben@example.com",
      password: "another long password"
    });
    expect(login.statusCode).toBe(401);

    const projects = await ok<Array<{ key: string; visibility: string }>>(call("GET", "/v1/projects", ann));
    expect(projects.find((p) => p.key === "BEN")).toMatchObject({ visibility: "private" });
    expect((await ok(call("GET", `/v1/entities/${ids.benTask}`, ann))).assignee).toBeNull();
  });

  it("lets a removed person rejoin only with an invite made for their email", async () => {
    // An open link would hand Ben's account, and what he wrote outside
    // projects, to whoever typed his address.
    const open = await ok(call("POST", "/v1/invites", ann, {}));
    const hijack = await call("POST", "/v1/auth/invite/accept", {}, {
      token: open.token,
      email: "ben@example.com",
      password: "an attacker's password"
    });
    expect(hijack.statusCode, hijack.body).toBe(409);
    expect(hijack.json().error).toBe("email_bound_invite_required");
    const stillOut = await call("POST", "/v1/auth/login", {}, {
      email: "ben@example.com",
      password: "an attacker's password"
    });
    expect(stillOut.statusCode).toBe(401);
    // The refused link is still good for a new person.
    expect((await call("POST", "/v1/auth/invite/lookup", {}, { token: open.token })).statusCode).toBe(200);

    const invite = await ok(call("POST", "/v1/invites", ann, { email: "ben@example.com" }));
    const back = await call("POST", "/v1/auth/invite/accept", {}, {
      token: invite.token,
      email: "ben@example.com",
      password: "a brand new password"
    });
    expect(back.statusCode, back.body).toBe(200);
    expect(back.json().user.id).toBe(benId);
    const projects = await ok<Array<{ key: string }>>(call("GET", "/v1/projects", { cookie: cookieOf(back) }));
    expect(projects.map((p) => p.key)).toEqual(["HOME"]);
  });
});

// Last: it adds a shared project, which the project lists above would show.
describe("assignees in text for agents", () => {
  it("says whose every task is, to agents too: mine, someone else's or nobody's", async () => {
    await ok(call("POST", "/v1/projects", ann, { key: "WHO", name: "Who", visibility: "shared" }));
    const { plaintext } = await ok(call("POST", "/v1/tokens", ann, { name: "Ann agent" }));
    const tool = async (name: string, args: Record<string, unknown>): Promise<string> => {
      const res = await server.inject({
        method: "POST",
        url: "/mcp",
        remoteAddress: CLIENT,
        headers: { authorization: `Bearer ${plaintext}`, accept: "application/json, text/event-stream" },
        payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }
      });
      expect(res.statusCode, res.body).toBe(200);
      const json = res.body.startsWith("{") ? res.body : /^data: (.+)$/m.exec(res.body)![1]!;
      return JSON.parse(json).result.content[0].text;
    };
    const me = (await ok(call("GET", "/v1/context", ann))).identity.user.name as string;
    const members = await ok<Array<{ id: string; name: string }>>(call("GET", "/v1/members", ann));
    const his = members.find((m) => m.id === benId)!.name;
    const mine = `assigned to ${me} (you)`;

    expect(await tool("create_task", { projectId: "WHO", title: "Mine" })).toContain(`WHO-1 · Mine (open, ${mine})`);
    expect(await tool("create_task", { projectId: "WHO", title: "His", assignee: his })).toContain(
      `WHO-2 · His (open, assigned to ${his})`
    );
    expect(await tool("create_task", { projectId: "WHO", title: "Loose", assignee: "none" })).toContain(
      "WHO-3 · Loose (open, unassigned)"
    );
    expect(await tool("update_entity", { id: "WHO-1", priority: "high" })).toContain(`(open, high, ${mine})`);
    expect(await tool("update_entity", { id: "WHO-2", priority: "low" })).toContain(`(open, low, assigned to ${his})`);
    expect(await tool("update_entities", { items: [{ id: "WHO-3", priority: "low" }] })).toContain(
      "(open, low, unassigned)"
    );
    for (const [name, args] of [
      ["list_tasks", { projectId: "WHO", assignee: "everyone" }],
      ["recent", { projectId: "WHO" }]
    ] as const) {
      const text = await tool(name, args);
      expect(text, name).toContain(`(open, high, ${mine})`);
      expect(text, name).toContain(`(open, low, assigned to ${his})`);
      expect(text, name).toContain("(open, low, unassigned)");
    }
    expect(await tool("get_entity_by_key", { key: "WHO-1" })).toContain(mine);
    expect(await tool("remember", { projectId: "WHO", body: "A fact about whales." })).not.toContain("assigned");

    const brief = await tool("opening_brief", { projectId: "WHO" });
    expect(brief).toContain(
      "_Unfinished tasks here: 1 assigned to you, 1 unassigned, 1 assigned to others. The others' tasks are not listed below; list_tasks with assignee='everyone' shows them._"
    );
    const [open, recent] = brief.split("## Recent Activity");
    expect(open).toContain(`[WHO-1] Mine !high (${mine})`);
    expect(open).toContain("[WHO-3] Loose !low (unassigned)");
    expect(open).not.toContain("WHO-2");
    expect(recent).toContain(`WHO-2 · His (assigned to ${his})`);
    expect(await tool("opening_brief", {})).toContain("- WHO — Who (3 open tasks, 1 assigned to you)");
  });
});

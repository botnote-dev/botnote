import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { entities, workspaces } from "../src/db/schema.js";
import { buildServer } from "../src/rest/server.js";
import { EmbeddingService } from "../src/service/embedding.js";
import { addWorklogEntry, link, remove, update, write } from "../src/service/entities.js";
import { createProject } from "../src/service/projects.js";
import { createRecurrenceRule, skipOccurrence } from "../src/service/recurrence.js";
import { DEFAULT_SCOPE as S } from "../src/service/scope.js";
import { createToken } from "../src/service/tokens.js";
import {
  exportWorkspace,
  FORMAT_VERSION,
  importWorkspace,
  RECORD_TYPES,
  type RecordType
} from "../src/service/transfer.js";
import { updateWorkspaceSettings } from "../src/service/workspace_settings.js";
import { createTestDb, ensureOwner } from "./test_db.js";

const { db, pool } = createTestDb();
const embedding = new EmbeddingService(db);
let server: FastifyInstance;

interface Record {
  type: RecordType;
  [key: string]: unknown;
}

async function collect(gen: AsyncIterable<string>): Promise<string[]> {
  const out: string[] = [];
  for await (const l of gen) out.push(l.trimEnd());
  return out;
}

function records(lines: string[]): Record[] {
  return lines.slice(1).map((l) => JSON.parse(l) as Record);
}

function expectSameRecords(actual: Record[], expected: Record[]): void {
  const changed = expected
    .map((before, i) => ({ i, before, after: actual[i] }))
    .filter(({ before, after }) => JSON.stringify(before) !== JSON.stringify(after));
  expect(changed).toEqual([]);
  expect(actual).toHaveLength(expected.length);
}

function countBy(rows: Record[]): Map<RecordType, number> {
  const m = new Map<RecordType, number>();
  for (const r of rows) m.set(r.type, (m.get(r.type) ?? 0) + 1);
  return m;
}

function syntheticHeader(): string {
  return JSON.stringify({
    type: "header",
    formatVersion: FORMAT_VERSION,
    botnoteVersion: "test",
    exportedAt: "",
    workspace: { id: "elsewhere" }
  });
}

async function wipe(opts: { tokens?: boolean } = {}): Promise<void> {
  await db.execute(
    sql`TRUNCATE projects, entities, edges, recurrence_rules, recurrence_exceptions, entity_revisions, workspace_settings RESTART IDENTITY CASCADE`
  );
  if (opts.tokens) await db.execute(sql`TRUNCATE tokens, sessions RESTART IDENTITY CASCADE`);
  await db.execute(sql`DELETE FROM workspaces WHERE id <> ${S.workspaceId}::uuid`);
}

async function seed() {
  const { token } = await createToken(S, db, { name: "Exporter" });
  const ops = await createProject(S, db, { key: "OPS", name: "Ops" });
  const lab = await createProject(S, db, { key: "LAB", name: "Lab" });
  const task = await write(S, db, {
    kind: "task",
    projectId: ops.id,
    title: "Rotate certs",
    body: "step 1\nstep 2",
    tags: ["certs", "infra"],
    status: "in_progress",
    priority: "high",
    dueAt: new Date("2030-03-01T12:00:00Z"),
    pinned: true,
    idempotencyKey: "seed-task-1",
    actorKind: "agent",
    actorTokenId: token.id,
    metadata: { source: "seed", nested: { n: 1 } }
  });
  const blocker = await write(S, db, {
    kind: "task",
    projectId: ops.id,
    title: "Order HSM",
    body: "",
    tags: [],
    status: "open",
    actorKind: "human",
    metadata: {}
  });
  const note = await write(S, db, {
    kind: "note",
    projectId: lab.id,
    title: null,
    body: "Certs expire yearly",
    tags: ["certs"],
    status: "open",
    actorKind: "human",
    metadata: {},
    pinned: true
  });
  await addWorklogEntry(
    S,
    db,
    task.id,
    { body: "renewed staging", actorKind: "agent", metadata: {} },
    { actorTokenId: token.id }
  );
  await write(S, db, {
    kind: "feedback",
    title: "export is slow",
    body: "",
    tags: ["friction"],
    status: "open",
    actorKind: "agent",
    projectId: ops.id,
    metadata: { category: "friction" }
  });
  const trashed = await write(S, db, {
    kind: "note",
    projectId: null,
    title: "Old",
    body: "gone",
    tags: [],
    status: "open",
    actorKind: "human",
    metadata: {}
  });
  await remove(S, db, trashed.id);
  await link(S, db, { fromId: blocker.id, toId: task.id, kind: "blocks" });
  await link(S, db, { fromId: note.id, toId: task.id, kind: "references" });
  await update(S, db, task.id, { title: "Rotate the certs", bodyAppend: "step 3" }, { actorTokenId: token.id });
  await update(S, db, task.id, { priority: "urgent" });
  const recurring = await write(S, db, {
    kind: "task",
    projectId: ops.id,
    title: "Weekly backup check",
    body: "",
    tags: [],
    status: "open",
    dueAt: new Date("2030-01-07T12:00:00Z"),
    actorKind: "human",
    metadata: {}
  });
  await createRecurrenceRule(S, db, recurring.id, {
    preset: "weekly",
    interval: 1,
    timezone: "UTC",
    allDay: true,
    anchor: "scheduled"
  });
  await skipOccurrence(S, db, recurring.id, { reason: "holiday" });
  await updateWorkspaceSettings(S, db, { timezone: "Asia/Shanghai" });
  return { token, ops, lab, task };
}

beforeAll(async () => {
  await ensureOwner(db);
  server = await buildServer({
    db,
    embedding,
    logLevel: "silent",
    auth: { required: false, trustLocalhost: true, trustedProxies: ["loopback"] }
  });
  await server.ready();
});

beforeEach(async () => {
  await wipe({ tokens: true });
});

afterAll(async () => {
  await server?.close();
  await pool.end();
});

describe("workspace export/import", () => {
  it("round-trips every table losslessly and keeps KEY-SEQ counters ahead of imported rows", async () => {
    const { ops } = await seed();
    const first = await collect(exportWorkspace(S, db));

    const header = JSON.parse(first[0]!) as { type: string; formatVersion: number; includesVectors: boolean; workspace: { id: string } };
    expect(header).toMatchObject({
      type: "header",
      formatVersion: FORMAT_VERSION,
      includesVectors: false,
      workspace: { id: S.workspaceId }
    });

    const rows = records(first);
    const types = rows.map((r) => r.type);
    expect(new Set(types)).toEqual(new Set(RECORD_TYPES));
    expect(types.lastIndexOf("project")).toBeLessThan(types.indexOf("entity"));
    expect(types.lastIndexOf("entity")).toBeLessThan(types.indexOf("edge"));
    expect(types.lastIndexOf("recurrence_rule")).toBeLessThan(types.indexOf("recurrence_exception"));
    expect(rows.every((r) => !("bodyVec" in r) && !("bodyTsv" in r) && !("workspaceId" in r))).toBe(true);
    const trashed = rows.find((r) => r.type === "entity" && r.title === "Old");
    expect(trashed?.deletedAt).toBeTruthy();

    await wipe();
    const report = await importWorkspace(S, db, first);
    expect(report.conflictsTotal).toBe(0);
    expect(report.conflicts).toEqual([]);
    const expected = countBy(rows);
    for (const type of RECORD_TYPES) {
      expect(report.counts[type], type).toEqual({ imported: expected.get(type) ?? 0, skipped: 0, conflicts: 0 });
    }
    expect(report.entitiesWithoutVector).toBe(expected.get("entity"));

    const second = await collect(exportWorkspace(S, db));
    expectSameRecords(records(second), rows);

    const maxSeq = Math.max(
      ...rows
        .filter((r) => r.type === "entity" && r.projectId === ops.id && typeof r.sequenceId === "number")
        .map((r) => r.sequenceId as number)
    );
    const fresh = await write(S, db, {
      kind: "task",
      projectId: ops.id,
      title: "After import",
      body: "",
      tags: [],
      status: "open",
      actorKind: "human",
      metadata: {}
    });
    expect(fresh.sequenceId).toBe(maxSeq + 1);
  });

  it("is idempotent: re-importing the same dump changes nothing", async () => {
    await seed();
    const dump = await collect(exportWorkspace(S, db));
    const rows = records(dump);

    const report = await importWorkspace(S, db, dump);
    expect(report.conflictsTotal).toBe(0);
    const expected = countBy(rows);
    for (const type of RECORD_TYPES) {
      if (type === "settings") continue;
      expect(report.counts[type], type).toEqual({ imported: 0, skipped: expected.get(type) ?? 0, conflicts: 0 });
    }
    expectSameRecords(records(await collect(exportWorkspace(S, db))), rows);
  });

  it("imports pre-0.2.16 dumps whose worklog entries carry kind comment", async () => {
    await seed();
    const dump = await collect(exportWorkspace(S, db));
    const legacy = dump.map((line) => line.replace('"kind":"worklog"', '"kind":"comment"'));
    expect(legacy.some((line) => line.includes('"kind":"comment"'))).toBe(true);
    await wipe();

    const report = await importWorkspace(S, db, legacy);
    expect(report.conflictsTotal).toBe(0);
    const kinds = await db
      .execute<{ kind: string }>(sql`SELECT DISTINCT kind FROM entities ORDER BY kind`)
      .then((r) => r.rows.map((row) => row.kind));
    expect(kinds).toContain("worklog");
    expect(kinds).not.toContain("comment");
  });

  it("round-trips vectors when asked and re-embeds nothing that arrived with one", async () => {
    const { task } = await seed();
    const vec = Array.from({ length: 384 }, (_, i) => (i % 7) / 10);
    await db.execute(sql`UPDATE entities SET body_vec = ${`[${vec.join(",")}]`}::vector WHERE id = ${task.id}::uuid`);

    const withVectors = await collect(exportWorkspace(S, db, { includeVectors: true }));
    const exported = records(withVectors).find((r) => r.id === task.id);
    expect((exported?.bodyVec as number[]).length).toBe(384);

    await wipe();
    const report = await importWorkspace(S, db, withVectors);
    const entityCount = countBy(records(withVectors)).get("entity")!;
    expect(report.counts.entity.imported).toBe(entityCount);
    expect(report.entitiesWithoutVector).toBe(entityCount - 1);
    const [row] = await db.execute<{ has_vec: boolean }>(
      sql`SELECT body_vec IS NOT NULL AS has_vec FROM entities WHERE id = ${task.id}::uuid`
    ).then((r) => r.rows);
    expect(row?.has_vec).toBe(true);
  });

  it("reports cross-workspace id collisions and taken project keys instead of aborting", async () => {
    const { ops, task } = await seed();
    const dump = await collect(exportWorkspace(S, db));
    const rows = records(dump);
    await wipe();

    const [other] = await db.insert(workspaces).values({ slug: "other", name: "Other" }).returning();
    await db.insert(entities).values({
      id: task.id,
      workspaceId: other!.id,
      kind: "note",
      body: "lives elsewhere",
      actorKind: "human"
    });
    const squatter = await createProject(S, db, { key: "OPS", name: "Someone else's OPS" });

    const report = await importWorkspace(S, db, dump);
    expect(report.counts.project).toEqual({ imported: 1, skipped: 0, conflicts: 1 });
    expect(report.conflicts).toContainEqual({
      type: "project",
      id: ops.id,
      reason: `key OPS already belongs to project ${squatter.id}`
    });
    expect(report.conflicts).toContainEqual({
      type: "entity",
      id: task.id,
      reason: "id already exists in another workspace"
    });
    const opsEntities = rows.filter((r) => r.type === "entity" && r.projectId === ops.id && r.id !== task.id);
    for (const e of opsEntities) {
      expect(report.conflicts).toContainEqual({
        type: "entity",
        id: e.id,
        reason: `project ${ops.id} is not in the target workspace`
      });
    }
    expect(report.counts.entity.conflicts).toBe(opsEntities.length + 1);
    expect(report.counts.edge.conflicts).toBeGreaterThan(0);
    expect(report.counts.recurrence_rule.conflicts).toBe(1);
    expect(report.counts.recurrence_exception.conflicts).toBe(1);
    expect(report.counts.entity_revision.conflicts).toBe(2);
    const labEntities = rows.filter((r) => r.type === "entity" && r.projectId !== ops.id && r.id !== task.id);
    expect(report.counts.entity.imported).toBe(labEntities.length);
  });

  it("rejects dumps it cannot read with a 400-class error", async () => {
    const header = (formatVersion: number) =>
      JSON.stringify({ type: "header", formatVersion, botnoteVersion: "x", exportedAt: "", workspace: { id: "w" } });
    await expect(importWorkspace(S, db, [header(FORMAT_VERSION + 1)])).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining("formatVersion")
    });
    await expect(importWorkspace(S, db, ['{"type":"entity"}'])).rejects.toMatchObject({
      statusCode: 400,
      message: "line 1 must be the export header"
    });
    await expect(importWorkspace(S, db, [header(1), '{"type":"spreadsheet"}'])).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining("unknown record type")
    });
    await expect(importWorkspace(S, db, [header(1), '{"type":"project","id":"nope"}'])).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining("invalid project record")
    });
    await expect(importWorkspace(S, db, [])).rejects.toMatchObject({ statusCode: 400 });
  });

  it("imports children that come before their parent, across batches, and keeps their timestamps", async () => {
    const projectId = randomUUID();
    const at = "2031-02-03T04:05:06.789Z";
    const parents = Array.from({ length: 600 }, () => randomUUID());
    const entity = (id: string, parentId: string | null, n: number) =>
      JSON.stringify({
        type: "entity",
        id,
        projectId,
        kind: "task",
        title: `task ${n}`,
        parentId,
        sequenceId: n,
        createdAt: at,
        updatedAt: at
      });
    const children = parents.map((parentId, i) => ({ id: randomUUID(), parentId, n: i + 1 }));
    const grandchild = { id: randomUUID(), parentId: children[0]!.id, n: 2000 };
    const dump = [
      syntheticHeader(),
      JSON.stringify({ type: "project", id: projectId, key: "DEEP", createdAt: at, updatedAt: at }),
      entity(grandchild.id, grandchild.parentId, grandchild.n),
      ...children.map((c) => entity(c.id, c.parentId, c.n)),
      ...parents.map((id, i) => entity(id, null, 1000 + i))
    ];

    const report = await importWorkspace(S, db, dump);
    expect(report.conflicts).toEqual([]);
    expect(report.counts.entity).toEqual({ imported: 1201, skipped: 0, conflicts: 0 });

    const rows = await db
      .execute<{ id: string; parent_id: string | null; touched: boolean }>(
        sql`SELECT id::text, parent_id::text, updated_at <> ${at}::timestamptz AS touched FROM entities`
      )
      .then((r) => new Map(r.rows.map((row) => [row.id, row])));
    for (const c of [grandchild, ...children]) expect(rows.get(c.id)?.parent_id, `task ${c.n}`).toBe(c.parentId);
    expect([...rows.values()].filter((r) => r.touched)).toEqual([]);
    const [project] = (
      await db.execute<{ touched: boolean }>(sql`SELECT updated_at <> ${at}::timestamptz AS touched FROM projects`)
    ).rows;
    expect(project?.touched).toBe(false);

    const again = await importWorkspace(S, db, dump);
    expect(again.counts.entity).toEqual({ imported: 0, skipped: 1201, conflicts: 0 });
  });

  it("imports an entity whose parent is missing without the link and reports it", async () => {
    const at = "2031-02-03T04:05:06.789Z";
    const existing = await write(S, db, {
      kind: "task",
      projectId: null,
      title: "Already here",
      body: "",
      tags: [],
      status: "open",
      actorKind: "human",
      metadata: {}
    });
    const orphan = randomUUID();
    const adopted = randomUUID();
    const missingParent = randomUUID();
    const dump = [
      syntheticHeader(),
      JSON.stringify({ type: "entity", id: orphan, kind: "note", body: "orphan", parentId: missingParent, createdAt: at, updatedAt: at }),
      JSON.stringify({ type: "entity", id: adopted, kind: "note", body: "adopted", parentId: existing.id, createdAt: at, updatedAt: at })
    ];

    const report = await importWorkspace(S, db, dump);
    expect(report.counts.entity).toEqual({ imported: 2, skipped: 0, conflicts: 1 });
    expect(report.conflicts).toEqual([
      {
        type: "entity",
        id: orphan,
        reason: `parent ${missingParent} is neither in the dump nor in the target workspace; imported without a parent`
      }
    ]);
    const rows = (
      await db.execute<{ id: string; parent_id: string | null }>(
        sql`SELECT id::text, parent_id::text FROM entities WHERE id IN (${orphan}::uuid, ${adopted}::uuid)`
      )
    ).rows;
    expect(new Map(rows.map((r) => [r.id, r.parent_id]))).toEqual(
      new Map([
        [orphan, null],
        [adopted, existing.id]
      ])
    );
  });

  it("imports a dump with parent cycles without the cyclic links and reports each one", async () => {
    const at = "2031-02-03T04:05:06.789Z";
    const id = () => randomUUID();
    const [a, b, c, d, e, self, child, top, low] = [id(), id(), id(), id(), id(), id(), id(), id(), id()];
    const note = (noteId: string, parentId: string | null) =>
      JSON.stringify({ type: "entity", id: noteId, kind: "note", body: "n", parentId, createdAt: at, updatedAt: at });
    const edge = (fromId: string, toId: string, kind = "parent_of") =>
      JSON.stringify({ type: "edge", fromId, toId, kind, createdAt: at });
    const dump = [
      syntheticHeader(),
      note(a, b),
      note(b, a),
      note(c, d),
      note(d, e),
      note(e, c),
      note(self, self),
      note(child, a),
      note(top, null),
      note(low, top),
      edge(a, b),
      edge(b, a),
      edge(a, b, "references"),
      edge(b, a, "references"),
      edge(self, self),
      edge(a, child),
      edge(top, low),
      edge(low, top)
    ];

    const report = await importWorkspace(S, db, dump);
    expect(report.counts.entity).toEqual({ imported: 9, skipped: 0, conflicts: 6 });
    expect(report.counts.edge).toEqual({ imported: 3, skipped: 0, conflicts: 5 });
    const conflicted = (type: string) =>
      report.conflicts.filter((x) => x.type === type).map((x) => x.id).sort();
    expect(conflicted("entity")).toEqual([a, b, c, d, e, self].sort());
    expect(report.conflicts.find((x) => x.id === a)?.reason).toBe(
      `parent ${b} is also a descendant of this entity (parent cycle); imported without a parent`
    );
    expect(conflicted("edge")).toEqual(
      [`${a}->${b}:parent_of`, `${b}->${a}:parent_of`, `${self}->${self}:parent_of`, `${top}->${low}:parent_of`, `${low}->${top}:parent_of`].sort()
    );
    expect(report.conflicts.find((x) => x.id === `${a}->${b}:parent_of`)?.reason).toBe("would create a parent cycle");

    const parents = new Map(
      (await db.execute<{ id: string; parent_id: string | null }>(sql`SELECT id::text, parent_id::text FROM entities`)).rows.map(
        (r) => [r.id, r.parent_id]
      )
    );
    for (const cyclic of [a, b, c, d, e, self]) expect(parents.get(cyclic)).toBeNull();
    expect(parents.get(child)).toBe(a);
    expect(parents.get(low)).toBe(top);
    const stored = (
      await db.execute<{ label: string }>(sql`SELECT from_id::text || '->' || to_id::text || ':' || kind AS label FROM edges`)
    ).rows.map((r) => r.label);
    expect(stored.sort()).toEqual([`${a}->${b}:references`, `${b}->${a}:references`, `${a}->${child}:parent_of`].sort());
  });

  it("drops an imported parent_of edge that contradicts a parent link, also across batches", async () => {
    const at = "2031-02-03T04:05:06.789Z";
    const pairs = Array.from({ length: 520 }, () => ({ parent: randomUUID(), child: randomUUID() }));
    const [x, y, z] = [randomUUID(), randomUUID(), randomUUID()];
    const note = (noteId: string, parentId: string | null) =>
      JSON.stringify({ type: "entity", id: noteId, kind: "note", body: "n", parentId, createdAt: at, updatedAt: at });
    const edge = (fromId: string, toId: string) =>
      JSON.stringify({ type: "edge", fromId, toId, kind: "parent_of", createdAt: at });
    const dump = [
      syntheticHeader(),
      ...pairs.flatMap((p) => [note(p.child, p.parent), note(p.parent, null)]),
      note(x, null),
      note(y, x),
      note(z, null),
      edge(x, z),
      ...pairs.map((p) => edge(p.parent, p.child)),
      edge(y, x),
      edge(z, y)
    ];

    const report = await importWorkspace(S, db, dump);
    expect(report.counts.entity).toEqual({ imported: 1043, skipped: 0, conflicts: 0 });
    expect(report.conflicts).toEqual([
      { type: "edge", id: `${y}->${x}:parent_of`, reason: "would create a parent cycle" }
    ]);
    expect(report.counts.edge).toEqual({ imported: 522, skipped: 0, conflicts: 1 });

    const again = await importWorkspace(S, db, dump);
    expect(again.counts.entity).toEqual({ imported: 0, skipped: 1043, conflicts: 0 });
    expect(again.counts.edge).toEqual({ imported: 0, skipped: 522, conflicts: 1 });
  });

  it("answers 400 with the line number for a truncated or rejected dump and writes nothing", async () => {
    await seed();
    const dump = await collect(exportWorkspace(S, db));
    await wipe();
    const count = async () =>
      (
        await db.execute<{ n: number }>(
          sql`SELECT (SELECT count(*) FROM projects)::int + (SELECT count(*) FROM entities)::int AS n`
        )
      ).rows[0]!.n;

    const last = dump[dump.length - 1]!;
    const truncated = [...dump.slice(0, -1), last.slice(0, Math.floor(last.length / 2))];
    await expect(importWorkspace(S, db, truncated)).rejects.toMatchObject({
      statusCode: 400,
      message: `line ${dump.length}: not valid JSON (the dump may be truncated or damaged)`
    });
    expect(await count()).toBe(0);

    const overRest = await server.inject({
      method: "POST",
      url: "/v1/import",
      remoteAddress: "127.0.0.1",
      headers: { "content-type": "application/x-ndjson" },
      payload: truncated.join("\n")
    });
    expect(overRest.statusCode).toBe(400);
    expect(overRest.json().message).toContain(`line ${dump.length}: not valid JSON`);
    expect(await count()).toBe(0);

    const at = "2031-02-03T04:05:06.789Z";
    const rejected = [
      ...dump,
      JSON.stringify({ type: "project", id: randomUUID(), key: "BAD", status: "no-such-status", createdAt: at, updatedAt: at })
    ];
    await expect(importWorkspace(S, db, rejected)).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringMatching(new RegExp(`^line ${rejected.length}: the database rejected a project record \\(.*projects_status_check`))
    });
    expect(await count()).toBe(0);

    const report = await importWorkspace(S, db, dump);
    expect(report.conflictsTotal).toBe(0);
    expect(await count()).toBeGreaterThan(5);
  });

  it("streams over REST as application/x-ndjson in both directions", async () => {
    await seed();
    // An import makes the caller the author, here the owner over loopback.
    const { userId } = await ensureOwner(db);
    await db.execute(sql`UPDATE entities SET author_user_id = ${userId}::uuid`);
    await db.execute(sql`UPDATE entity_revisions SET author_user_id = ${userId}::uuid`);
    await db.execute(sql`UPDATE projects SET owner_user_id = ${userId}::uuid`);
    const exported = await server.inject({ method: "GET", url: "/v1/export", remoteAddress: "127.0.0.1" });
    expect(exported.statusCode).toBe(200);
    expect(exported.headers["content-type"]).toContain("application/x-ndjson");
    expect(exported.headers["content-disposition"]).toContain("botnote-export-");
    const lines = exported.body.trimEnd().split("\n");
    expect(JSON.parse(lines[0]!)).toMatchObject({ type: "header", formatVersion: FORMAT_VERSION });
    const rows = records(lines);
    expect(rows.length).toBeGreaterThan(5);

    await wipe();
    const imported = await server.inject({
      method: "POST",
      url: "/v1/import",
      remoteAddress: "127.0.0.1",
      headers: { "content-type": "application/x-ndjson" },
      payload: exported.body
    });
    expect(imported.statusCode).toBe(200);
    expect(imported.json()).toMatchObject({
      formatVersion: FORMAT_VERSION,
      conflictsTotal: 0,
      counts: { entity: { imported: countBy(rows).get("entity"), skipped: 0, conflicts: 0 } }
    });

    const again = await server.inject({ method: "GET", url: "/v1/export", remoteAddress: "127.0.0.1" });
    expectSameRecords(records(again.body.trimEnd().split("\n")), rows);

    const wrongType = await server.inject({
      method: "POST",
      url: "/v1/import",
      remoteAddress: "127.0.0.1",
      headers: { "content-type": "text/plain" },
      payload: exported.body
    });
    expect(wrongType.statusCode).not.toBe(200);
  });
});

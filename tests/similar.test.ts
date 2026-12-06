import { sql } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { markSuperseded, remove, setBodyVec, write } from "../src/service/entities.js";
import { createProject } from "../src/service/projects.js";
import { DEFAULT_SCOPE as S } from "../src/service/scope.js";
import { findSimilar, labelOverlap } from "../src/service/search.js";
import { createTestDb } from "./test_db.js";

const { db, pool } = createTestDb();
const DIM = 384;

beforeEach(async () => {
  await db.execute(sql`
    TRUNCATE recurrence_exceptions, recurrence_rules, entities, edges, projects, tokens, sessions
    RESTART IDENTITY CASCADE
  `);
});

afterAll(async () => {
  await pool.end();
});

/** Unit vector at `degrees` from the first axis, in the plane of the first two. */
function at(degrees: number): number[] {
  const v = new Array<number>(DIM).fill(0);
  v[0] = Math.cos((degrees * Math.PI) / 180);
  v[1] = Math.sin((degrees * Math.PI) / 180);
  return v;
}

async function note(projectId: string | null, title: string | null, body: string, vec?: number[]) {
  const e = await write(S, db, {
    kind: "note",
    projectId,
    title,
    body,
    tags: [],
    status: "open",
    actorKind: "human",
    metadata: {}
  });
  if (vec) await setBodyVec(db, e.id, vec);
  return e;
}

const idsOf = (hits: Array<{ entity: { id: string } }>) => hits.map((h) => h.entity.id);

describe("findSimilar", () => {
  it("with an embedding, suggests only notes whose cosine similarity clears the threshold", async () => {
    const p = await createProject(S, db, { key: "SIMV", name: "Similar by vector" });
    const twin = await note(p.id, "Where the staging password lives", "1Password, vault infra", at(10));
    const close = await note(p.id, "Staging credentials", "Rotate them every quarter", at(40));
    await note(p.id, "Coffee order", "Latte oat milk", at(70));
    await note(p.id, "Release checklist", "Tag, wait for CI", at(90));

    const hits = await findSimilar(S, db, {
      title: "Staging DB password is in 1Password",
      body: "",
      projectId: p.id,
      queryEmbedding: at(0)
    });
    expect(idsOf(hits)).toEqual([twin.id, close.id]);
    expect(hits.map((h) => h.basis)).toEqual(["embedding", "embedding"]);
    expect(hits[0]!.similarity).toBeCloseTo(Math.cos((10 * Math.PI) / 180), 4);
  });

  it("suggests nothing when the nearest notes are unrelated, however they rank", async () => {
    const p = await createProject(S, db, { key: "SIMN", name: "Similar none" });
    await note(p.id, "Deploy window moved to Tuesday", "Ops asked for it", at(75));
    await note(p.id, "Deploy script needs node 20", "It uses import.meta.dirname", at(85));

    const hits = await findSimilar(S, db, {
      title: "Deploy",
      body: "",
      projectId: p.id,
      queryEmbedding: at(0)
    });
    expect(hits).toEqual([]);
  });

  it("without embeddings, needs nearly the same label and not just shared words", async () => {
    const p = await createProject(S, db, { key: "SIML", name: "Similar lexical" });
    const same = await note(p.id, "Staging DB password lives in 1Password", "Vault: infra");
    const reworded = await note(p.id, "The staging DB password lives in 1Password now", "Moved last week");
    await note(p.id, "Deploy notes", "The staging DB password lives in 1Password, the deploy key in the vault");
    await note(p.id, "Staging", "DB password lives in 1Password");

    const hits = await findSimilar(S, db, {
      title: "Staging DB password lives in 1Password",
      body: "Captured again",
      projectId: p.id
    });
    expect(idsOf(hits)).toEqual([same.id, reworded.id]);
    expect(hits.map((h) => h.basis)).toEqual(["lexical", "lexical"]);

    expect(await findSimilar(S, db, { title: "Staging password", body: "", projectId: p.id })).toEqual([]);
  });

  it("judges a note that has no embedding yet by its label, also when the query has one", async () => {
    const p = await createProject(S, db, { key: "SIMM", name: "Similar mixed" });
    const pending = await note(p.id, "Rotate the deploy key every quarter", "Not embedded yet");
    await note(p.id, "Rotate the deploy key every quarter", "Embedded, and far from the query", at(80));

    const hits = await findSimilar(S, db, {
      title: "Rotate the deploy key every quarter",
      body: "",
      projectId: p.id,
      queryEmbedding: at(0)
    });
    expect(idsOf(hits)).toEqual([pending.id]);
  });

  it("compares a project note with its own project and a workspace note with workspace notes", async () => {
    const here = await createProject(S, db, { key: "SIMH", name: "Here" });
    const there = await createProject(S, db, { key: "SIMT", name: "There" });
    const inHere = await note(here.id, "Use pnpm, never npm", "", at(5));
    await note(there.id, "Use pnpm, never npm", "", at(5));
    const atWorkspace = await note(null, "Use pnpm, never npm", "", at(5));

    const lookUp = async (queryEmbedding?: number[]) => ({
      inProject: idsOf(
        await findSimilar(S, db, { title: "Use pnpm, never npm", body: "", projectId: here.id, queryEmbedding })
      ),
      outside: idsOf(await findSimilar(S, db, { title: "Use pnpm, never npm", body: "", queryEmbedding }))
    });
    expect(await lookUp(at(0))).toEqual({ inProject: [inHere.id], outside: [atWorkspace.id] });
    await db.execute(sql`UPDATE entities SET body_vec = NULL`);
    expect(await lookUp()).toEqual({ inProject: [inHere.id], outside: [atWorkspace.id] });
  });

  it("leaves out the note itself, superseded notes and trashed notes", async () => {
    const p = await createProject(S, db, { key: "SIMX", name: "Similar exclusions" });
    const old = await note(p.id, "API base URL is api.example.com", "", at(3));
    const current = await note(p.id, "API base URL is api.example.org", "", at(4));
    await markSuperseded(S, db, current.id, old.id);
    const trashed = await note(p.id, "API base URL is api.example.net", "", at(5));
    await remove(S, db, trashed.id);
    const fresh = await note(p.id, "API base URL is api.example.org", "again", at(1));

    const hits = await findSimilar(S, db, {
      title: fresh.title,
      body: fresh.body,
      projectId: p.id,
      excludeId: fresh.id,
      queryEmbedding: at(0)
    });
    expect(idsOf(hits)).toEqual([current.id]);
  });

  it("labelOverlap counts shared words, and character pairs for text without spaces", () => {
    expect(labelOverlap("Deploy steps", "deploy STEPS")).toBe(1);
    expect(labelOverlap("Deploy steps", "Deploy window moved to Tuesday")).toBeLessThan(0.3);
    expect(labelOverlap("部署步骤说明", "部署步骤说明")).toBe(1);
    expect(labelOverlap("部署步骤说明", "部署步骤的说明")).toBeGreaterThan(0.4);
    expect(labelOverlap("部署步骤说明", "咖啡订单")).toBe(0);
    expect(labelOverlap("", "anything")).toBe(0);
  });
});

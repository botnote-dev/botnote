import { createDb, createPool } from "../src/db/client.js";
import { ownerMember } from "../src/service/members.js";
import { DEFAULT_SCOPE, scopeFor, type Scope } from "../src/service/scope.js";
import { createOwner, hasUsers } from "../src/service/users.js";

export function testDatabaseUrl(): string {
  const url = process.env.BOTNOTE_TEST_DATABASE_URL;
  if (!url) {
    throw new Error(
      "BOTNOTE_TEST_DATABASE_URL is required for tests. Refusing to run against DATABASE_URL."
    );
  }

  const parsed = new URL(url);
  const dbName = parsed.pathname.replace(/^\//, "");
  if (!dbName.toLowerCase().includes("test")) {
    throw new Error(
      `BOTNOTE_TEST_DATABASE_URL must point to a test database; got database '${dbName}'.`
    );
  }

  return url;
}

export function createTestDb() {
  return createDb(createPool(testDatabaseUrl()));
}

/** Every instance starts with its owner, so a test that talks to the REST or
 *  MCP surface needs one. Leaves an existing account alone and returns the
 *  owner's scope, for creating tokens that act as them. */
export const TEST_OWNER = { email: "owner@example.com", name: "Owner", password: "correct horse battery" };

export async function ensureOwner(db: ReturnType<typeof createTestDb>["db"]): Promise<Scope> {
  if (!(await hasUsers(db))) await createOwner(DEFAULT_SCOPE, db, TEST_OWNER);
  return scopeFor(DEFAULT_SCOPE.workspaceId, (await ownerMember(db, DEFAULT_SCOPE.workspaceId))!);
}

import { DrizzleQueryError, sql } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { serializeError } from "../src/rest/log.js";
import { createTestDb } from "./test_db.js";

const { db, pool } = createTestDb();

afterAll(async () => {
  await pool.end();
});

describe("logged errors", () => {
  it("keeps the statement of a failed query and drops its bound values", () => {
    const driver = Object.assign(new Error("duplicate key value"), { code: "23505" });
    const err = new DrizzleQueryError(
      "insert into users (email, password_hash) values ($1, $2) /* $$ $& */",
      ["someone@example.com", "scrypt$secret-hash"],
      driver
    );

    const logged = serializeError(err);
    const line = JSON.stringify(logged);

    expect(line).not.toContain("someone@example.com");
    expect(line).not.toContain("secret-hash");
    expect(logged).not.toHaveProperty("params");
    expect(logged.type).toBe("DrizzleQueryError");
    expect(logged.message).toBe(
      "Failed query: insert into users (email, password_hash) values ($1, $2) /* $$ $& */"
    );
    expect(logged.stack).toContain("values ($1, $2) /* $$ $& */\n");
    expect(logged.cause).toMatchObject({ type: "Error", message: "duplicate key value", code: "23505" });
  });

  it("drops the values when the failed query is the cause of another error", () => {
    const inner = new DrizzleQueryError("select $1", ["note body text"], new Error("connection lost"));
    const logged = serializeError(new Error("job failed", { cause: inner }));

    expect(JSON.stringify(logged)).not.toContain("note body text");
    expect(logged).toMatchObject({
      message: "job failed",
      cause: { message: "Failed query: select $1", cause: { message: "connection lost" } }
    });
  });

  it("serializes what the database driver actually throws", async () => {
    const marker = "bound-value-that-must-not-be-logged";
    const failure = await db
      .execute(sql`SELECT ${marker}::text FROM a_table_that_does_not_exist`)
      .then(() => null, (e: unknown) => e);

    const logged = serializeError(failure as Error);

    expect(JSON.stringify(logged)).not.toContain(marker);
    expect(logged.message).toBe("Failed query: SELECT $1::text FROM a_table_that_does_not_exist");
    expect(logged.cause).toMatchObject({ type: "DatabaseError", code: "42P01" });
  });

  it("leaves other errors and non-errors as they are", () => {
    const plain = Object.assign(new Error("nope"), { statusCode: 404 });
    expect(serializeError(plain)).toMatchObject({ type: "Error", message: "nope", statusCode: 404 });
    expect(serializeError("a string" as unknown as Error)).toBe("a string");
  });
});

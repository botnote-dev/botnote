import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { deviceAuthorizations, tokens } from "../src/db/schema.js";
import type { AuthConfig } from "../src/rest/auth.js";
import { buildServer } from "../src/rest/server.js";
import {
  DEVICE_CODE_TTL_SECONDS,
  DEVICE_POLL_INTERVAL_SECONDS,
  MAX_PENDING_PER_ADDRESS,
  MAX_PENDING_TOTAL,
  normalizeUserCode,
  pruneExpiredDeviceAuthorizations
} from "../src/service/device_auth.js";
import { EmbeddingService } from "../src/service/embedding.js";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runSetup } from "../packages/cli/src/setup/index.js";
import { createTestDb } from "./test_db.js";

const { db, pool } = createTestDb();
const embedding = new EmbeddingService(db);

const CLI_ADDRESS = "198.51.100.7";
const BROWSER_ADDRESS = "203.0.113.9";
const OWNER = { email: "owner@example.com", name: "Owner", password: "correct horse battery" };
const REQUEST = { clientName: "botnote CLI", hostname: "ann-laptop" };
const auth: AuthConfig = { required: true, trustLocalhost: true, trustedProxies: ["loopback"] };

type Who = { cookie?: string; bearer?: string; from?: string };

let server: FastifyInstance;
let owner: Who;

async function reset() {
  await db.execute(sql`TRUNCATE users, tokens, sessions, device_authorizations RESTART IDENTITY CASCADE`);
}

function call(method: "GET" | "POST", url: string, who: Who = {}, payload?: unknown) {
  return server.inject({
    method,
    url,
    remoteAddress: who.from ?? BROWSER_ADDRESS,
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    ...(who.cookie ? { cookies: { botnote_session: who.cookie } } : {}),
    ...(who.bearer ? { headers: { authorization: `Bearer ${who.bearer}` } } : {})
  });
}

function cookieOf(res: Awaited<ReturnType<typeof call>>): string {
  const cookie = res.cookies.find((c) => c.name === "botnote_session");
  expect(cookie, res.body).toBeDefined();
  return cookie!.value;
}

interface Started {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string;
  expiresIn: number;
  interval: number;
}

async function start(from = CLI_ADDRESS): Promise<Started> {
  const res = await call("POST", "/v1/auth/device", { from }, REQUEST);
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as Started;
}

function poll(deviceCode: string) {
  return call("POST", "/v1/auth/device/token", { from: CLI_ADDRESS }, { deviceCode });
}

const TOKEN_NAME = "Ann's work laptop";

function approve(userCode: string, who: Who, body: unknown = { name: TOKEN_NAME }) {
  return call("POST", `/v1/auth/device/${userCode}/approve`, who, body);
}

/** Stands in for the CLI waiting out the poll interval. */
async function waitInterval() {
  await db.execute(
    sql`UPDATE device_authorizations SET last_polled_at = last_polled_at - make_interval(secs => ${DEVICE_POLL_INTERVAL_SECONDS})`
  );
}

async function expireAll() {
  await db.execute(sql`UPDATE device_authorizations SET expires_at = now() - interval '1 second'`);
}

async function tokenCount(): Promise<number> {
  return (await db.select().from(tokens)).length;
}

async function boot(config: AuthConfig = auth, withOwner = true) {
  await server?.close();
  await reset();
  server = await buildServer({ db, embedding, logLevel: "silent", auth: config });
  await server.ready();
  if (withOwner) owner = { cookie: cookieOf(await call("POST", "/v1/auth/setup", {}, OWNER)) };
}

beforeEach(() => boot());

afterAll(async () => {
  await server?.close();
  await reset();
  await pool.end();
});

describe("device authorization: the whole flow", () => {
  it("hands the CLI a token for the person who approved, under the name they gave it", async () => {
    const started = await start();
    expect(started.deviceCode).toMatch(/^bnd_[0-9a-f]{64}$/);
    expect(started.userCode).toMatch(/^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/);
    expect(started.expiresIn).toBe(DEVICE_CODE_TTL_SECONDS);
    expect(started.expiresIn).toBe(600);
    expect(started.interval).toBe(DEVICE_POLL_INTERVAL_SECONDS);
    expect(started.verificationUri).toMatch(/^https?:\/\/[^/]+\/device$/);
    expect(started.verificationUriComplete).toBe(`${started.verificationUri}?code=${started.userCode}`);

    const pending = await poll(started.deviceCode);
    expect(pending.statusCode).toBe(400);
    expect(pending.json().error).toBe("authorization_pending");

    const shown = await call("GET", `/v1/auth/device/${started.userCode}`, owner);
    expect(shown.statusCode, shown.body).toBe(200);
    expect(shown.json()).toMatchObject({
      userCode: started.userCode,
      clientName: "botnote CLI",
      hostname: "ann-laptop",
      requesterIp: CLI_ADDRESS,
      status: "pending"
    });
    expect(shown.body).not.toContain(started.deviceCode);

    const approved = await approve(started.userCode, owner);
    expect(approved.statusCode, approved.body).toBe(200);
    expect(approved.json()).toEqual({ status: "approved" });
    expect(await tokenCount()).toBe(0);

    await waitInterval();
    const delivered = await poll(started.deviceCode);
    expect(delivered.statusCode, delivered.body).toBe(200);
    expect(delivered.headers["cache-control"]).toBe("no-store");
    const { token, name } = delivered.json() as { token: string; name: string };
    expect(token).toMatch(/^bn_[0-9a-f]{48}$/);
    expect(name).toBe(TOKEN_NAME);

    const who = await call("GET", "/v1/auth/whoami", { bearer: token, from: CLI_ADDRESS });
    expect(who.statusCode).toBe(200);
    expect(who.json().identity).toMatchObject({
      user: { name: "Owner", role: "owner" },
      token: { name: TOKEN_NAME }
    });
    const [stored] = await db.select().from(tokens);
    expect(stored!.name).toBe(TOKEN_NAME);
    expect(JSON.stringify(stored)).not.toContain("ann-laptop");
    expect(JSON.stringify(stored)).not.toContain("botnote CLI");
    expect(JSON.stringify(stored)).not.toContain(CLI_ADDRESS);
  });

  it("requires a token name to approve, by the rules of POST /v1/tokens", async () => {
    const started = await start();
    const noBody = await call("POST", `/v1/auth/device/${started.userCode}/approve`, owner);
    expect(noBody.statusCode).toBe(400);
    for (const bad of [{}, { name: "" }, { name: "   " }, { name: "x".repeat(201) }, { name: 42 }, { name: null }]) {
      const res = await approve(started.userCode, owner, bad);
      expect(res.statusCode, JSON.stringify(bad)).toBe(400);
      // Settings trims before sending, so a blank name never reaches POST /v1/tokens.
      if (bad.name !== "   ") {
        expect((await call("POST", "/v1/tokens", owner, bad)).statusCode, JSON.stringify(bad)).toBe(400);
      }
    }
    expect((await db.select().from(deviceAuthorizations))[0]!.status).toBe("pending");
    expect((await poll(started.deviceCode)).json().error).toBe("authorization_pending");
    expect(await tokenCount()).toBe(0);

    const longest = "n".repeat(200);
    expect((await approve(started.userCode, owner, { name: `  ${longest}  ` })).statusCode).toBe(200);
    await waitInterval();
    expect((await poll(started.deviceCode)).json().name).toBe(longest);
    expect((await db.select().from(tokens))[0]!.name).toBe(longest);
  });

  it("keeps no token name on a denied request", async () => {
    const started = await start();
    await call("POST", `/v1/auth/device/${started.userCode}/deny`, owner, { name: "ignored" });
    expect((await db.select().from(deviceAuthorizations))[0]!.tokenName).toBeNull();
  });

  it("creates the token for the member who approved, not for the owner", async () => {
    const invite = (await call("POST", "/v1/invites", owner, {})).json() as { token: string };
    const joined = await call("POST", "/v1/auth/invite/accept", {}, {
      token: invite.token,
      email: "ben@example.com",
      name: "Ben",
      password: "another long password"
    });
    const ben = { cookie: cookieOf(joined) };

    const started = await start();
    expect((await approve(started.userCode, ben)).statusCode).toBe(200);
    const { token } = (await poll(started.deviceCode)).json() as { token: string };
    const who = await call("GET", "/v1/auth/whoami", { bearer: token, from: CLI_ADDRESS });
    expect(who.json().identity.user).toMatchObject({ name: "Ben", role: "member" });
  });

  it("accepts the user code however a person types it", async () => {
    const started = await start();
    const typed = started.userCode.replace("-", " ").toLowerCase();
    expect(normalizeUserCode(typed)).toBe(started.userCode.replace("-", ""));
    const shown = await call("GET", `/v1/auth/device/${encodeURIComponent(typed)}`, owner);
    expect(shown.statusCode, shown.body).toBe(200);
  });

  it("stores neither code nor any token in the clear", async () => {
    const started = await start();
    await approve(started.userCode, owner);
    const { token } = (await poll(started.deviceCode)).json() as { token: string };
    const [row] = await db.select().from(deviceAuthorizations);
    const stored = JSON.stringify(row);
    expect(stored).not.toContain(started.deviceCode);
    expect(stored).not.toContain(started.userCode);
    expect(stored).not.toContain(started.userCode.replace("-", ""));
    expect(stored).not.toContain(token);
    expect(row!.deviceCodeHash).toBe(createHash("sha256").update(started.deviceCode).digest("hex"));
    expect(row!.status).toBe("delivered");
  });
});

describe("device authorization: delivery", () => {
  it("delivers the token exactly once", async () => {
    const started = await start();
    await approve(started.userCode, owner);
    expect((await poll(started.deviceCode)).statusCode).toBe(200);
    expect(await tokenCount()).toBe(1);

    await waitInterval();
    const again = await poll(started.deviceCode);
    expect(again.statusCode).toBe(400);
    expect(again.json().error).toBe("already_used");
    expect(again.body).not.toContain("bn_");
    expect(await tokenCount()).toBe(1);
  });

  it("delivers once when two polls race", async () => {
    const started = await start();
    await approve(started.userCode, owner);
    const results = await Promise.all([poll(started.deviceCode), poll(started.deviceCode), poll(started.deviceCode)]);
    expect(results.filter((r) => r.statusCode === 200)).toHaveLength(1);
    expect(await tokenCount()).toBe(1);
  });

  it("answers slow_down to a poll that comes before the interval, even once approved", async () => {
    const started = await start();
    expect((await poll(started.deviceCode)).json().error).toBe("authorization_pending");
    const tooSoon = await poll(started.deviceCode);
    expect(tooSoon.statusCode).toBe(400);
    expect(tooSoon.json().error).toBe("slow_down");

    await approve(started.userCode, owner);
    const stillTooSoon = await poll(started.deviceCode);
    expect(stillTooSoon.json().error).toBe("slow_down");
    expect(await tokenCount()).toBe(0);

    await waitInterval();
    expect((await poll(started.deviceCode)).statusCode).toBe(200);
  });

  it("rejects a device code it never issued", async () => {
    await start();
    const res = await poll(`bnd_${"0".repeat(64)}`);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("invalid_device_code");
  });

  it("does not deliver when the approver has left before the CLI collects", async () => {
    const started = await start();
    await approve(started.userCode, owner);
    await db.execute(sql`UPDATE users SET disabled_at = now()`);
    const res = await poll(started.deviceCode);
    expect(res.json().error).toBe("access_denied");
    expect(await tokenCount()).toBe(0);
  });
});

describe("device authorization: expiry and denial", () => {
  it("expires a request nobody approved, with its own error", async () => {
    const started = await start();
    await expireAll();
    const polled = await poll(started.deviceCode);
    expect(polled.statusCode).toBe(400);
    expect(polled.json().error).toBe("expired_token");

    const shown = await call("GET", `/v1/auth/device/${started.userCode}`, owner);
    expect(shown.statusCode).toBe(410);
    expect(shown.json().error).toBe("expired_code");
    const late = await approve(started.userCode, owner);
    expect(late.statusCode).toBe(410);
    expect((await db.select().from(deviceAuthorizations))[0]!.status).toBe("pending");
  });

  it("does not deliver an approved request after it expired", async () => {
    const started = await start();
    await approve(started.userCode, owner);
    await expireAll();
    expect((await poll(started.deviceCode)).json().error).toBe("expired_token");
    expect(await tokenCount()).toBe(0);
  });

  it("tells the CLI when the request was denied, and a decision is final", async () => {
    const started = await start();
    const denied = await call("POST", `/v1/auth/device/${started.userCode}/deny`, owner);
    expect(denied.statusCode, denied.body).toBe(200);
    expect(denied.json()).toEqual({ status: "denied" });

    const polled = await poll(started.deviceCode);
    expect(polled.statusCode).toBe(400);
    expect(polled.json().error).toBe("access_denied");

    const flip = await approve(started.userCode, owner);
    expect(flip.statusCode).toBe(409);
    expect(flip.json().error).toBe("already_decided");
    await waitInterval();
    expect((await poll(started.deviceCode)).json().error).toBe("access_denied");
    expect(await tokenCount()).toBe(0);
  });

  it("uses a user code once", async () => {
    const started = await start();
    expect((await approve(started.userCode, owner)).statusCode).toBe(200);
    const second = await approve(started.userCode, owner);
    expect(second.statusCode).toBe(409);
    expect((await call("POST", `/v1/auth/device/${started.userCode}/deny`, owner)).statusCode).toBe(409);
    expect((await poll(started.deviceCode)).statusCode).toBe(200);
  });

  it("drops rows an hour after they expired and keeps fresher ones", async () => {
    await start();
    await start("198.51.100.8");
    await db.execute(
      sql`UPDATE device_authorizations SET expires_at = now() - interval '2 hours' WHERE requester_ip = ${CLI_ADDRESS}`
    );
    await db.execute(
      sql`UPDATE device_authorizations SET expires_at = now() - interval '5 minutes' WHERE requester_ip <> ${CLI_ADDRESS}`
    );
    expect(await pruneExpiredDeviceAuthorizations(db)).toBe(1);
    const left = await db.select().from(deviceAuthorizations);
    expect(left.map((r) => r.requesterIp)).toEqual(["198.51.100.8"]);
  });
});

describe("device authorization: who may approve", () => {
  const ACTIONS: Array<["GET" | "POST", string, unknown?]> = [
    ["GET", ""],
    ["POST", "/approve", { name: TOKEN_NAME }],
    ["POST", "/deny"]
  ];

  it("refuses a caller with no credential", async () => {
    const started = await start();
    for (const [method, suffix, body] of ACTIONS) {
      const res = await call(method, `/v1/auth/device/${started.userCode}${suffix}`, {}, body);
      expect(res.statusCode, `${method} ${suffix}`).toBe(401);
      expect(res.body).not.toContain("ann-laptop");
    }
    expect((await poll(started.deviceCode)).json().error).toBe("authorization_pending");
  });

  it("refuses an API token: a token cannot mint another token", async () => {
    const first = await start();
    await approve(first.userCode, owner);
    const { token } = (await poll(first.deviceCode)).json() as { token: string };
    expect((await call("GET", "/v1/projects", { bearer: token })).statusCode).toBe(200);

    const second = await start();
    for (const [method, suffix, body] of ACTIONS) {
      const res = await call(method, `/v1/auth/device/${second.userCode}${suffix}`, { bearer: token }, body);
      expect(res.statusCode, `${method} ${suffix}`).toBe(403);
      expect(res.json().error).toBe("session_required");
      expect(res.body).not.toContain("ann-laptop");
    }
    expect((await poll(second.deviceCode)).json().error).toBe("authorization_pending");
    expect(await tokenCount()).toBe(1);
  });

  it("refuses the daemon's own machine when it presents no session", async () => {
    const started = await start();
    const trusted = { from: "127.0.0.1" };
    expect((await call("GET", "/v1/projects", trusted)).statusCode).toBe(200);
    for (const [method, suffix, body] of ACTIONS) {
      const res = await call(method, `/v1/auth/device/${started.userCode}${suffix}`, trusted, body);
      expect(res.statusCode, `${method} ${suffix}`).toBe(403);
      expect(res.json().error).toBe("session_required");
    }
    expect((await poll(started.deviceCode)).json().error).toBe("authorization_pending");
  });

  it("refuses a signed-out session", async () => {
    const started = await start();
    await call("POST", "/v1/auth/logout", owner);
    const res = await approve(started.userCode, owner);
    expect(res.statusCode).toBe(401);
  });

  it("answers 404 for a user code that matches no request", async () => {
    await start();
    for (const code of ["BCDF-GHJK", "nonsense", "AAAA-AAAA", "1234-5678"]) {
      for (const [method, suffix, body] of ACTIONS) {
        const res = await call(method, `/v1/auth/device/${code}${suffix}`, owner, body);
        expect(res.statusCode, `${method} ${code}${suffix}`).toBe(404);
        expect(res.json().error).toBe("unknown_code");
      }
    }
    expect((await db.select().from(deviceAuthorizations))[0]!.status).toBe("pending");
  });

  it("keeps the user-code routes behind the gate although start and poll are open", async () => {
    expect((await call("GET", "/v1/auth/device/token", {})).statusCode).toBe(401);
    expect((await call("POST", "/v1/auth/device/token/approve", {})).statusCode).toBe(401);
    expect((await call("GET", "/v1/auth/device", {})).statusCode).toBe(401);
  });
});

describe("device authorization: limits", () => {
  it("bounds the requests one address can leave pending", async () => {
    for (let i = 0; i < MAX_PENDING_PER_ADDRESS; i++) await start();
    const extra = await call("POST", "/v1/auth/device", { from: CLI_ADDRESS }, REQUEST);
    expect(extra.statusCode).toBe(429);
    expect(extra.json().error).toBe("too_many_pending");
    await start("198.51.100.8");

    await expireAll();
    await start();
  });

  async function pendingCount(where = sql`TRUE`): Promise<number> {
    const res = await db.execute(
      sql`SELECT count(*)::int AS n FROM device_authorizations
           WHERE status = 'pending' AND expires_at > now() AND ${where}`
    );
    return (res.rows[0] as { n: number }).n;
  }

  /** `perAddress` pending requests from each of `addresses` flood addresses, oldest first. */
  async function flood(addresses: number, perAddress: number) {
    await db.execute(sql`
      INSERT INTO device_authorizations
        (device_code_hash, user_code_hash, client_name, hostname, requester_ip, interval_seconds, expires_at, created_at)
      SELECT 'd' || n, 'u' || n, 'c', 'h', '192.0.2.' || (n % ${addresses}), 5,
             now() + interval '10 minutes', now() - make_interval(secs => ${addresses * perAddress} - n)
        FROM generate_series(1, ${addresses * perAddress}) AS n
    `);
  }

  it("keeps serving new requests when a flood has filled the table", async () => {
    await flood(MAX_PENDING_TOTAL / MAX_PENDING_PER_ADDRESS, MAX_PENDING_PER_ADDRESS);
    expect(await pendingCount()).toBe(MAX_PENDING_TOTAL);

    const started = await start();
    expect(await pendingCount()).toBe(MAX_PENDING_TOTAL);

    // The newcomer is approved and collected like any other request.
    expect((await approve(started.userCode, owner)).statusCode).toBe(200);
    expect((await poll(started.deviceCode)).json().token).toMatch(/^bn_/);
  });

  it("makes room by expiring the oldest request of the address that holds the most", async () => {
    const mine = await start();
    await flood(39, MAX_PENDING_PER_ADDRESS);
    await db.execute(sql`
      INSERT INTO device_authorizations
        (device_code_hash, user_code_hash, client_name, hostname, requester_ip, interval_seconds, expires_at)
      SELECT 'f' || n, 'g' || n, 'c', 'h', '198.51.100.20' || n, 5, now() + interval '10 minutes'
        FROM generate_series(1, 4) AS n
    `);
    expect(await pendingCount()).toBe(MAX_PENDING_TOTAL);

    await start("198.51.100.99");
    expect(await pendingCount()).toBe(MAX_PENDING_TOTAL);
    // Flood address .1 held five and the oldest of them: it lost that one.
    expect(await pendingCount(sql`requester_ip = '192.0.2.1'`)).toBe(MAX_PENDING_PER_ADDRESS - 1);
    expect(await pendingCount(sql`requester_ip = ${CLI_ADDRESS}`)).toBe(1);

    // The earlier, single request of a real user survived the flood.
    const pending = await poll(mine.deviceCode);
    expect(pending.json().error).toBe("authorization_pending");
  });

  it("tells a displaced CLI to start again, like any expired request", async () => {
    await flood(MAX_PENDING_TOTAL / MAX_PENDING_PER_ADDRESS, MAX_PENDING_PER_ADDRESS);
    await db.execute(sql`
      UPDATE device_authorizations SET device_code_hash = ${createHash("sha256").update("bnd_displaced").digest("hex")}
       WHERE device_code_hash = 'd1'
    `);
    await start();
    const res = await call("POST", "/v1/auth/device/token", { from: "192.0.2.1" }, { deviceCode: "bnd_displaced" });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("expired_token");
  });

  it("keeps a flood behind a proxy in one bucket however it forges x-forwarded-for", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < MAX_PENDING_PER_ADDRESS + 2; i++) {
      const res = await server.inject({
        method: "POST",
        url: "/v1/auth/device",
        remoteAddress: "127.0.0.1",
        headers: { "x-forwarded-for": `10.20.30.${i}, ${CLI_ADDRESS}` },
        payload: REQUEST
      });
      statuses.push(res.statusCode);
    }
    expect(statuses.filter((s) => s === 200)).toHaveLength(MAX_PENDING_PER_ADDRESS);
    expect(statuses.filter((s) => s === 429)).toHaveLength(2);
    expect(await pendingCount(sql`requester_ip = ${CLI_ADDRESS}`)).toBe(MAX_PENDING_PER_ADDRESS);
  });

  it("rate limits the start and poll routes per address", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) {
      statuses.push((await call("POST", "/v1/auth/device", { from: CLI_ADDRESS }, REQUEST)).statusCode);
    }
    const eleventh = await call("POST", "/v1/auth/device", { from: CLI_ADDRESS }, REQUEST);
    expect(eleventh.statusCode).toBe(429);
    expect(eleventh.json().error).toBe("rate_limited");
    expect(statuses.filter((s) => s === 200)).toHaveLength(MAX_PENDING_PER_ADDRESS);

    let limited = 0;
    for (let i = 0; i < 35; i++) {
      const res = await poll("bnd_unknown");
      if (res.statusCode === 429 && res.json().error === "rate_limited") limited++;
    }
    expect(limited).toBe(5);
  });

  it("refuses names that would not display as one plain line", async () => {
    for (const bad of [
      { clientName: "", hostname: "h" },
      { clientName: "cli\nApproved by admin", hostname: "h" },
      { clientName: "cli", hostname: "h\u202Egnp.exe" },
      { clientName: "x".repeat(61), hostname: "h" },
      { clientName: "cli" }
    ]) {
      const res = await call("POST", "/v1/auth/device", { from: CLI_ADDRESS }, bad);
      expect(res.statusCode, JSON.stringify(bad)).toBe(400);
    }
    expect(await db.select().from(deviceAuthorizations)).toHaveLength(0);
  });
});

describe("device authorization on an instance without accounts", () => {
  it("says it is not available, whether or not the instance enforces auth", async () => {
    for (const config of [auth, { ...auth, required: false }]) {
      await boot(config, false);
      const res = await call("POST", "/v1/auth/device", { from: CLI_ADDRESS }, REQUEST);
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe("device_auth_unavailable");
      expect(res.json().message).toContain("no accounts");
      expect(await db.select().from(deviceAuthorizations)).toHaveLength(0);
    }
  });
});

describe("botnote setup against the real routes", () => {
  it("gets its token through a browser approval and wires the agent with it", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "botnote-device-"));
    mkdirSync(path.join(home, ".cursor"));
    const base = "https://botnote.example.test";
    const lines: string[] = [];
    let approvals = 0;
    try {
      const code = await runSetup(["--yes", "--url", base, "--agent", "cursor"], {
        env: { HOME: home, PATH: "" },
        // The CLI's HTTP calls land on the server under test, from a remote address.
        fetch: (async (input: string | URL | Request, init?: RequestInit) => {
          const res = await server.inject({
            method: (init?.method ?? "GET") as "GET" | "POST",
            url: String(input).slice(base.length),
            remoteAddress: CLI_ADDRESS,
            headers: (init?.headers ?? {}) as Record<string, string>,
            ...(init?.body ? { payload: String(init.body) } : {})
          });
          return new Response(res.body, { status: res.statusCode, headers: { "content-type": "application/json" } });
        }) as typeof fetch,
        out: (line) => lines.push(line),
        interactive: false,
        ask: async () => {
          throw new Error("unexpected prompt");
        },
        readStdin: () => "",
        hostname: "ann-laptop",
        version: "0.5.10",
        exec: () => ({ status: 1, stdout: "", stderr: "no client commands in this test" }),
        // While the CLI waits, the person follows the printed link and approves.
        sleep: async () => {
          const link = lines.join("\n").match(/\/device\?code=([A-Z-]+)/);
          expect(link).not.toBeNull();
          if (approvals++ === 0) {
            const shown = await call("GET", `/v1/auth/device/${link![1]}`, owner);
            expect(shown.json()).toMatchObject({ clientName: "botnote CLI", hostname: "ann-laptop", requesterIp: CLI_ADDRESS });
            expect((await approve(link![1]!, owner, { name: "setup e2e" })).statusCode).toBe(200);
          }
          await waitInterval();
        }
      });
      const text = lines.join("\n");
      expect(code, text).toBe(0);
      const saved = JSON.parse(readFileSync(path.join(home, ".config", "botnote", "config.json"), "utf8"));
      expect(saved.baseUrl).toBe(base);
      expect(saved.token).toMatch(/^bn_[0-9a-f]{48}$/);
      expect(text).not.toContain(saved.token);
      const mcp = JSON.parse(readFileSync(path.join(home, ".cursor", "mcp.json"), "utf8"));
      expect(mcp.mcpServers.botnote).toEqual({
        url: `${base}/mcp`,
        headers: { Authorization: `Bearer ${saved.token}` }
      });
      const [row] = await db.select().from(tokens);
      expect(row!.name).toBe("setup e2e");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

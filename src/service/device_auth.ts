import { createHash, randomBytes, randomInt } from "node:crypto";
import { and, eq, gt, isNull, lt, lte, or, sql } from "drizzle-orm";
import type { Database } from "../db/client.js";
import {
  deviceAuthorizations,
  type DeviceAuthorization,
  type DeviceAuthorizationStatus
} from "../db/schema.js";
import { resolveMember } from "./members.js";
import { scopeFor, type Scope } from "./scope.js";
import { createToken } from "./tokens.js";

/**
 * Device authorization: a CLI without a credential asks for an API token and
 * a signed-in person approves it in the browser (RFC 8628 shape).
 *
 * The device code is the CLI's secret: 256 random bits, stored hashed,
 * returned once. The user code is what a person reads off a terminal, so it
 * is short, and approving it takes a browser session. The token is created
 * only when the approved request is collected, exactly once, under the name
 * the approver chose. Client name, hostname and address only describe the
 * request on the approval page; they never reach the token.
 */

export const DEVICE_CODE_TTL_SECONDS = 600;
export const DEVICE_POLL_INTERVAL_SECONDS = 5;
/** Pending requests kept at once: per requester address, and in total. An
 *  address at its limit is refused. The total is a ceiling on table growth,
 *  not a reason to refuse: see evictPending. */
export const MAX_PENDING_PER_ADDRESS = 5;
export const MAX_PENDING_TOTAL = 200;

// Expired rows stay this long so a late poll still hears "expired" instead
// of "unknown code".
const EXPIRED_RETENTION_MS = 60 * 60 * 1000;

// No vowels (no accidental words), no digits, no look-alike letters: 20^8
// codes, and guessing one takes a signed-in session on a rate-limited route.
const USER_CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ";
const USER_CODE_LENGTH = 8;
const DEVICE_CODE_PREFIX = "bnd_";

export type DeviceAuthErrorCode =
  | "device_auth_unavailable"
  | "too_many_pending"
  | "invalid_device_code"
  | "authorization_pending"
  | "slow_down"
  | "access_denied"
  | "expired_token"
  | "already_used"
  | "unknown_code"
  | "expired_code"
  | "already_decided"
  | "session_required";

export class DeviceAuthError extends Error {
  constructor(
    public code: DeviceAuthErrorCode,
    public statusCode: number,
    message: string
  ) {
    super(message);
    this.name = "DeviceAuthError";
  }
}

function sha256(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

function newUserCode(): string {
  let code = "";
  for (let i = 0; i < USER_CODE_LENGTH; i++) code += USER_CODE_ALPHABET[randomInt(USER_CODE_ALPHABET.length)];
  return code;
}

/** "bcdf-ghjk", "BCDF GHJK" and "BCDFGHJK" are the same code. */
export function normalizeUserCode(raw: string): string | null {
  const code = raw.toUpperCase().replace(/[^A-Z]/g, "");
  if (code.length !== USER_CODE_LENGTH) return null;
  for (const ch of code) if (!USER_CODE_ALPHABET.includes(ch)) return null;
  return code;
}

export function formatUserCode(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

export interface StartedDeviceAuthorization {
  /** Returned once; only its hash is stored. */
  deviceCode: string;
  userCode: string;
  expiresIn: number;
  interval: number;
}

export async function startDeviceAuthorization(
  db: Database["db"],
  input: { clientName: string; hostname: string; requesterIp: string }
): Promise<StartedDeviceAuthorization> {
  await pruneExpiredDeviceAuthorizations(db);
  const now = new Date();
  const [counts] = await db
    .select({
      total: sql<number>`count(*)::int`,
      fromAddress: sql<number>`count(*) FILTER (WHERE ${deviceAuthorizations.requesterIp} = ${input.requesterIp})::int`
    })
    .from(deviceAuthorizations)
    .where(and(eq(deviceAuthorizations.status, "pending"), gt(deviceAuthorizations.expiresAt, now)));
  if ((counts?.fromAddress ?? 0) >= MAX_PENDING_PER_ADDRESS) {
    throw new DeviceAuthError(
      "too_many_pending",
      429,
      "Too many sign-in requests from this address are waiting for approval. Approve or let them expire, then try again."
    );
  }
  const overflow = (counts?.total ?? 0) - MAX_PENDING_TOTAL + 1;
  if (overflow > 0) await evictPending(db, overflow);

  const deviceCode = `${DEVICE_CODE_PREFIX}${randomBytes(32).toString("hex")}`;
  const expiresAt = new Date(now.getTime() + DEVICE_CODE_TTL_SECONDS * 1000);
  for (let attempt = 0; ; attempt++) {
    const userCode = newUserCode();
    const inserted = await db
      .insert(deviceAuthorizations)
      .values({
        deviceCodeHash: sha256(deviceCode),
        userCodeHash: sha256(userCode),
        clientName: input.clientName,
        hostname: input.hostname,
        requesterIp: input.requesterIp,
        intervalSeconds: DEVICE_POLL_INTERVAL_SECONDS,
        expiresAt
      })
      .onConflictDoNothing({ target: deviceAuthorizations.userCodeHash })
      .returning({ id: deviceAuthorizations.id });
    if (inserted.length > 0) {
      return {
        deviceCode,
        userCode: formatUserCode(userCode),
        expiresIn: DEVICE_CODE_TTL_SECONDS,
        interval: DEVICE_POLL_INTERVAL_SECONDS
      };
    }
    if (attempt >= 4) throw new Error("could not allocate a user code");
  }
}

/**
 * Makes room when the table is full. Start is open to anyone, so refusing at
 * the ceiling would let a flood of requests lock every real `botnote setup`
 * out until they expire. Instead the newcomer displaces a waiting request:
 * the oldest one of whichever address holds the most, so a few addresses
 * that fill the table lose their own requests first. A displaced request
 * simply expires early and its CLI is told to start again.
 */
async function evictPending(db: Database["db"], count: number): Promise<void> {
  await db.execute(sql`
    UPDATE device_authorizations SET expires_at = now()
     WHERE id IN (
       SELECT d.id
         FROM device_authorizations d
         JOIN (
           SELECT requester_ip, count(*) AS held
             FROM device_authorizations
            WHERE status = 'pending' AND expires_at > now()
            GROUP BY requester_ip
         ) a ON a.requester_ip = d.requester_ip
        WHERE d.status = 'pending' AND d.expires_at > now()
        ORDER BY a.held DESC, d.created_at ASC, d.id ASC
        LIMIT ${count}
     )
  `);
}

export interface DeliveredToken {
  token: string;
  name: string;
}

/**
 * One poll from the CLI. Resolves with the new API token exactly once, after
 * approval; every other state is a DeviceAuthError the CLI can tell apart.
 */
export async function pollDeviceAuthorization(
  db: Database["db"],
  deviceCode: string
): Promise<DeliveredToken> {
  const hash = sha256(deviceCode);
  const [row] = await db
    .select()
    .from(deviceAuthorizations)
    .where(eq(deviceAuthorizations.deviceCodeHash, hash))
    .limit(1);
  if (!row) throw new DeviceAuthError("invalid_device_code", 400, "Unknown device code.");
  if (row.status === "delivered") {
    throw new DeviceAuthError("already_used", 400, "The token for this request was already collected.");
  }
  const now = new Date();
  if (row.expiresAt <= now) {
    throw new DeviceAuthError("expired_token", 400, "This request expired before it was approved. Start again.");
  }

  // The interval is enforced in the UPDATE itself, so two polls racing each
  // other cannot both pass.
  const earliestPrevious = new Date(now.getTime() - row.intervalSeconds * 1000);
  const allowed = await db
    .update(deviceAuthorizations)
    .set({ lastPolledAt: now })
    .where(
      and(
        eq(deviceAuthorizations.id, row.id),
        or(isNull(deviceAuthorizations.lastPolledAt), lte(deviceAuthorizations.lastPolledAt, earliestPrevious))
      )
    )
    .returning({ id: deviceAuthorizations.id });
  if (allowed.length === 0) {
    throw new DeviceAuthError("slow_down", 400, `Polling too fast. Wait ${row.intervalSeconds} seconds between polls.`);
  }

  if (row.status === "denied") {
    throw new DeviceAuthError("access_denied", 400, "The request was denied in the browser.");
  }
  if (row.status === "pending" || !row.userId || !row.workspaceId || !row.tokenName) {
    throw new DeviceAuthError("authorization_pending", 400, "Waiting for approval in the browser.");
  }

  const member = await resolveMember(db, row.workspaceId, row.userId);
  if (!member) {
    throw new DeviceAuthError("access_denied", 400, "The person who approved this request is no longer a member.");
  }
  // Claim before creating: of two polls that got this far, one delivers.
  const claimed = await db
    .update(deviceAuthorizations)
    .set({ status: "delivered" })
    .where(and(eq(deviceAuthorizations.id, row.id), eq(deviceAuthorizations.status, "approved")))
    .returning({ id: deviceAuthorizations.id });
  if (claimed.length === 0) {
    throw new DeviceAuthError("already_used", 400, "The token for this request was already collected.");
  }
  const name = row.tokenName;
  const created = await createToken(scopeFor(row.workspaceId, member), db, { name });
  await db
    .update(deviceAuthorizations)
    .set({ tokenId: created.token.id })
    .where(eq(deviceAuthorizations.id, row.id));
  return { token: created.plaintext, name };
}

export interface DeviceAuthorizationInfo {
  userCode: string;
  clientName: string;
  hostname: string;
  requesterIp: string;
  status: DeviceAuthorizationStatus;
  createdAt: Date;
  expiresAt: Date;
}

function requireSession(scope: Scope): string {
  if (!scope.userId) {
    throw new DeviceAuthError("session_required", 403, "Sign in to the web UI to review this request.");
  }
  return scope.userId;
}

async function findByUserCode(db: Database["db"], rawCode: string): Promise<DeviceAuthorization> {
  const code = normalizeUserCode(rawCode);
  const [row] = code
    ? await db
        .select()
        .from(deviceAuthorizations)
        .where(eq(deviceAuthorizations.userCodeHash, sha256(code)))
        .limit(1)
    : [];
  if (!row) throw new DeviceAuthError("unknown_code", 404, "No sign-in request has this code.");
  if (row.status === "pending" && row.expiresAt <= new Date()) {
    throw new DeviceAuthError("expired_code", 410, "This sign-in request has expired. Start again in the terminal.");
  }
  return row;
}

/** What the approval page shows before the person decides. `scope` must
 *  belong to a browser session; the caller passes one built from it only. */
export async function describeDeviceAuthorization(
  scope: Scope,
  db: Database["db"],
  rawCode: string
): Promise<DeviceAuthorizationInfo> {
  requireSession(scope);
  const row = await findByUserCode(db, rawCode);
  return {
    userCode: formatUserCode(normalizeUserCode(rawCode)!),
    clientName: row.clientName,
    hostname: row.hostname,
    requesterIp: row.requesterIp,
    status: row.status,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt
  };
}

export type DeviceDecision = { status: "approved"; tokenName: string } | { status: "denied" };

/** Approve or deny. A user code decides one request, once. Approving names
 *  the token; the caller validates the name like any other token name. */
export async function decideDeviceAuthorization(
  scope: Scope,
  db: Database["db"],
  rawCode: string,
  decision: DeviceDecision
): Promise<{ status: DeviceAuthorizationStatus }> {
  const userId = requireSession(scope);
  const row = await findByUserCode(db, rawCode);
  const decided = await db
    .update(deviceAuthorizations)
    .set({
      status: decision.status,
      userId,
      workspaceId: scope.workspaceId,
      tokenName: decision.status === "approved" ? decision.tokenName : null
    })
    .where(
      and(
        eq(deviceAuthorizations.id, row.id),
        eq(deviceAuthorizations.status, "pending"),
        gt(deviceAuthorizations.expiresAt, new Date())
      )
    )
    .returning({ status: deviceAuthorizations.status });
  if (decided.length === 0) {
    throw new DeviceAuthError("already_decided", 409, "This sign-in request was already approved or denied.");
  }
  return { status: decision.status };
}

/** Daemon-level maintenance across all workspaces, like session pruning. */
export async function pruneExpiredDeviceAuthorizations(db: Database["db"]): Promise<number> {
  const result = await db
    .delete(deviceAuthorizations)
    .where(lt(deviceAuthorizations.expiresAt, new Date(Date.now() - EXPIRED_RETENTION_MS)));
  const r = result as unknown as { rowCount?: number };
  return r.rowCount ?? 0;
}

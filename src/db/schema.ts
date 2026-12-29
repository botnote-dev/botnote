import { sql } from "drizzle-orm";
import {
  boolean,
  customType,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid
} from "drizzle-orm/pg-core";

export const VECTOR_DIMENSIONS = 384;

const vector = customType<{ data: number[]; driverData: string }>({
  dataType() {
    return `vector(${VECTOR_DIMENSIONS})`;
  },
  toDriver(value: number[]): string {
    return `[${value.join(",")}]`;
  },
  fromDriver(value: string): number[] {
    const trimmed = value.replace(/^\[/, "").replace(/\]$/, "");
    if (!trimmed) return [];
    return trimmed.split(",").map((s) => Number(s));
  }
});

const tsvector = customType<{ data: string }>({
  dataType() {
    return "tsvector";
  }
});

export const ENTITY_KINDS = [
  "task",
  "note",
  "worklog",
  // Nothing creates these any more; existing rows stay readable and exportable.
  "feedback",
  "objective",
  "key_result",
  "okr_review"
] as const;
export type EntityKind = (typeof ENTITY_KINDS)[number];

export const ACTOR_KINDS = ["human", "agent", "system"] as const;
export type ActorKind = (typeof ACTOR_KINDS)[number];

export const EDGE_KINDS = ["blocks", "references", "parent_of", "supersedes"] as const;
export type EdgeKind = (typeof EDGE_KINDS)[number];

// The single workspace every row belongs to until multi-tenant mode lands.
// Fixed so migrations, defaults and code agree without a lookup.
export const DEFAULT_WORKSPACE_ID = "00000000-0000-4000-8000-000000000001";

export const workspaces = pgTable(
  "workspaces",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    slugIdx: uniqueIndex("workspaces_slug_idx").on(t.slug)
  })
);

const workspaceRef = () =>
  uuid("workspace_id")
    .notNull()
    .default(DEFAULT_WORKSPACE_ID)
    .references(() => workspaces.id);

export const PROJECT_STATUSES = ["planned", "active", "watching", "paused", "archived"] as const;
export type ProjectStatus = (typeof PROJECT_STATUSES)[number];

export const PROJECT_VISIBILITIES = ["private", "shared"] as const;
export type ProjectVisibility = (typeof PROJECT_VISIBILITIES)[number];

export const projects = pgTable(
  "projects",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: workspaceRef(),
    key: text("key").notNull(),
    name: text("name").notNull(),
    status: text("status").notNull().default("active"),
    color: text("color").notNull().default("#5e6ad2"),
    icon: text("icon").notNull().default("circle"),
    // One line saying what the project is; agents match it to the work at hand.
    description: text("description").notNull().default(""),
    // null only while the instance has no accounts.
    ownerUserId: uuid("owner_user_id").references(() => users.id, { onDelete: "set null" }),
    // private: the owner and the owner's agents. shared: every member.
    visibility: text("visibility").$type<ProjectVisibility>().notNull().default("private"),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    // Per-project sequence counter, advanced by the entities insert trigger
    // (migration 0026). Never written from application code.
    nextSeq: integer("next_seq").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    wsKeyIdx: uniqueIndex("projects_ws_key_unique").on(t.workspaceId, t.key)
  })
);

export const entities = pgTable(
  "entities",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: workspaceRef(),
    projectId: uuid("project_id").references(() => projects.id, { onDelete: "set null" }),
    kind: text("kind").notNull(),
    title: text("title"),
    body: text("body").notNull().default(""),
    tags: text("tags")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    status: text("status").notNull().default("open"),
    actorKind: text("actor_kind").notNull().default("human"),
    // API token that performed the write, when the request carried one.
    // Resolves to a human-readable author label ("Claude Code @ MacBook").
    actorTokenId: uuid("actor_token_id").references(() => tokens.id, { onDelete: "set null" }),
    // The person who wrote it, or whose agent did. Content outside a project
    // is visible to this person only.
    authorUserId: uuid("author_user_id").references(() => users.id, { onDelete: "set null" }),
    // Tasks only: whose task it is. null is unassigned.
    assigneeUserId: uuid("assignee_user_id").references(() => users.id, { onDelete: "set null" }),
    idempotencyKey: text("idempotency_key"),
    parentId: uuid("parent_id"),
    bodyTsv: tsvector("body_tsv"),
    bodyVec: vector("body_vec"),
    metadata: jsonb("metadata").notNull().default({}),
    dueAt: timestamp("due_at", { withTimezone: true }),
    priority: text("priority").notNull().default("none"),
    sequenceId: integer("sequence_id"),
    pinned: boolean("pinned").notNull().default(false),
    // Set automatically on a status transition into 'done', cleared on exit.
    // Drives the calendar's display-date logic: done tasks render on
    // completedAt rather than dueAt so the timeline reflects what actually
    // happened.
    completedAt: timestamp("completed_at", { withTimezone: true }),
    // Bumped on explicit reads (GET by id / by key); feeds a light boost
    // into hybrid search so frequently-recalled memories rank higher.
    lastAccessedAt: timestamp("last_accessed_at", { withTimezone: true }),
    accessCount: integer("access_count").notNull().default(0),
    // Soft delete: non-null = in the trash. Read paths exclude trashed rows;
    // restore clears it; the retention purge hard-deletes expired rows.
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    projectCreatedIdx: index("entities_project_created_idx").on(t.projectId, t.createdAt),
    projectKindCreatedIdx: index("entities_project_kind_created_idx").on(
      t.projectId,
      t.kind,
      t.createdAt
    ),
    parentIdx: index("entities_parent_idx").on(t.parentId),
    completedAtIdx: index("entities_completed_at_idx").on(t.completedAt),
    // Per author: one person's retry key never collides with another's.
    wsAuthorIdempotencyIdx: uniqueIndex("entities_ws_author_idem_unique")
      .on(
        t.workspaceId,
        sql`COALESCE(${t.authorUserId}, '00000000-0000-0000-0000-000000000000'::uuid)`,
        t.idempotencyKey
      )
      .where(sql`${t.idempotencyKey} IS NOT NULL`),
    wsKindCreatedIdx: index("entities_ws_kind_created_idx").on(
      t.workspaceId,
      t.kind,
      t.createdAt
    )
  })
);

export const edges = pgTable(
  "edges",
  {
    fromId: uuid("from_id")
      .notNull()
      .references(() => entities.id, { onDelete: "cascade" }),
    toId: uuid("to_id")
      .notNull()
      .references(() => entities.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    pk: primaryKey({ columns: [t.fromId, t.toId, t.kind] }),
    toIdx: index("edges_to_idx").on(t.toId, t.kind),
    fromIdx: index("edges_from_idx").on(t.fromId, t.kind)
  })
);

export const RECURRENCE_ANCHORS = ["scheduled", "completion"] as const;
export type RecurrenceAnchor = (typeof RECURRENCE_ANCHORS)[number];

export const RECURRENCE_EXCEPTION_ACTIONS = ["skipped", "cancelled", "modified"] as const;
export type RecurrenceExceptionAction = (typeof RECURRENCE_EXCEPTION_ACTIONS)[number];

export const recurrenceRules = pgTable(
  "recurrence_rules",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: workspaceRef(),
    seriesId: uuid("series_id")
      .notNull()
      .references(() => entities.id, { onDelete: "cascade" }),
    currentOccurrenceId: uuid("current_occurrence_id").references(() => entities.id, {
      onDelete: "set null"
    }),
    enabled: boolean("enabled").notNull().default(true),
    rrule: text("rrule").notNull(),
    dtstart: timestamp("dtstart", { withTimezone: true }).notNull(),
    timezone: text("timezone").notNull().default("UTC"),
    allDay: boolean("all_day").notNull().default(true),
    anchor: text("anchor").notNull().default("scheduled"),
    maxInstancesAhead: integer("max_instances_ahead").notNull().default(1),
    generatedCount: integer("generated_count").notNull().default(1),
    lastOccurrenceAt: timestamp("last_occurrence_at", { withTimezone: true }),
    nextOccurrenceAt: timestamp("next_occurrence_at", { withTimezone: true }),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    // Partial unique: at most one ENABLED rule per series. A split keeps the old
    // rule as disabled history alongside the new enabled rule (same series_id).
    seriesIdx: uniqueIndex("recurrence_rules_series_idx")
      .on(t.seriesId)
      .where(sql`${t.enabled}`),
    currentOccurrenceIdx: index("recurrence_rules_current_occurrence_idx").on(
      t.currentOccurrenceId
    ),
    nextOccurrenceIdx: index("recurrence_rules_next_occurrence_idx").on(t.nextOccurrenceAt),
    enabledIdx: index("recurrence_rules_enabled_idx").on(t.enabled, t.nextOccurrenceAt)
  })
);

export const recurrenceExceptions = pgTable(
  "recurrence_exceptions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ruleId: uuid("rule_id")
      .notNull()
      .references(() => recurrenceRules.id, { onDelete: "cascade" }),
    occurrenceAt: timestamp("occurrence_at", { withTimezone: true }).notNull(),
    action: text("action").notNull(),
    entityId: uuid("entity_id").references(() => entities.id, { onDelete: "set null" }),
    metadata: jsonb("metadata").notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    ruleOccurrenceIdx: index("recurrence_exceptions_rule_occurrence_idx").on(
      t.ruleId,
      t.occurrenceAt
    ),
    entityIdx: index("recurrence_exceptions_entity_idx").on(t.entityId)
  })
);

export const MEMBER_ROLES = ["owner", "admin", "member"] as const;
export type MemberRole = (typeof MEMBER_ROLES)[number];

export const PROJECT_SORTS = ["key", "name", "recent", "manual"] as const;
export type ProjectSort = (typeof PROJECT_SORTS)[number];

// People who sign in. Until the first row exists the daemon is in its
// single-password mode; the first account becomes the workspace owner.
export const users = pgTable(
  "users",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    email: text("email").notNull(),
    name: text("name").notNull(),
    passwordHash: text("password_hash"),
    avatarData: text("avatar_data"),
    avatarType: text("avatar_type"),
    avatarUpdatedAt: timestamp("avatar_updated_at", { withTimezone: true }),
    // null until the person picks one.
    projectSort: text("project_sort").$type<ProjectSort>(),
    // Project ids, first to last. May miss newer projects and name ones the
    // person can no longer see.
    projectOrder: uuid("project_order").array().notNull().default(sql`'{}'::uuid[]`),
    disabledAt: timestamp("disabled_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    emailIdx: uniqueIndex("users_email_idx").on(t.email)
  })
);

export const workspaceMembers = pgTable(
  "workspace_members",
  {
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: text("role").$type<MemberRole>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    pk: primaryKey({ columns: [t.workspaceId, t.userId] }),
    userIdx: index("workspace_members_user_idx").on(t.userId)
  })
);

export const workspaceInvites = pgTable(
  "workspace_invites",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull(),
    role: text("role").$type<MemberRole>().notNull().default("member"),
    email: text("email"),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    acceptedBy: uuid("accepted_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    tokenHashIdx: uniqueIndex("workspace_invites_token_hash_idx").on(t.tokenHash)
  })
);

export const TOKEN_KINDS = ["api", "oauth"] as const;
export type TokenKind = (typeof TOKEN_KINDS)[number];

// An 'api' row is a bn_ token. An 'oauth' row stands for one OAuth connection
// (see oauthGrants): it has no hash of its own and cannot be presented.
export const tokens = pgTable(
  "tokens",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: workspaceRef(),
    name: text("name").notNull(),
    kind: text("kind").$type<TokenKind>().notNull().default("api"),
    tokenHash: text("token_hash"),
    prefix: text("prefix").notNull(),
    // Legacy and always NULL (emptied by migration 0044). Never write it.
    plaintext: text("plaintext"),
    userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    tokenHashIdx: uniqueIndex("tokens_token_hash_idx").on(t.tokenHash),
    createdIdx: index("tokens_created_idx").on(t.createdAt)
  })
);

// Content history. Row N holds the title/body/tags/priority/status as they
// were BEFORE the Nth content-changing update; actor_* is who made that
// update. The current values live on the entity itself.
export const entityRevisions = pgTable(
  "entity_revisions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    entityId: uuid("entity_id")
      .notNull()
      .references(() => entities.id, { onDelete: "cascade" }),
    revision: integer("revision").notNull(),
    title: text("title"),
    body: text("body").notNull().default(""),
    tags: text("tags")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    priority: text("priority").notNull().default("none"),
    status: text("status").notNull().default("open"),
    actorKind: text("actor_kind").notNull().default("human"),
    actorTokenId: uuid("actor_token_id").references(() => tokens.id, { onDelete: "set null" }),
    authorUserId: uuid("author_user_id").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    entityRevisionIdx: uniqueIndex("entity_revisions_entity_revision_idx").on(
      t.entityId,
      t.revision
    )
  })
);

export const embeddingSettings = pgTable("embedding_settings", {
  // Constant discriminator kept from the singleton era; the row key is the
  // workspace (migration 0029).
  id: text("id").notNull().default("default"),
  workspaceId: workspaceRef().primaryKey(),
  enabled: boolean("enabled").notNull().default(true),
  provider: text("provider").notNull().default("openai"),
  model: text("model").notNull().default("text-embedding-3-small"),
  baseUrl: text("base_url"),
  apiKey: text("api_key"),
  dimensions: integer("dimensions").notNull().default(VECTOR_DIMENSIONS),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow()
});

export const workspaceSettings = pgTable("workspace_settings", {
  id: text("id").notNull().default("default"),
  workspaceId: workspaceRef().primaryKey(),
  timezone: text("timezone").notNull().default("UTC"),
  contentLanguage: text("content_language"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow()
});

// Browser-facing session cookies. The plaintext is stored in an httpOnly
// cookie; the row stores sha256(plaintext). On login the user posts the master
// password (env BOTNOTE_PASSWORD) and we mint a row + set the cookie.
export const sessions = pgTable(
  "sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: workspaceRef(),
    tokenHash: text("token_hash").notNull(),
    userId: uuid("user_id").references(() => users.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    userAgent: text("user_agent"),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    tokenHashIdx: uniqueIndex("sessions_token_hash_idx").on(t.tokenHash),
    expiresIdx: index("sessions_expires_at_idx").on(t.expiresAt)
  })
);

export const DEVICE_AUTHORIZATION_STATUSES = ["pending", "approved", "denied", "delivered"] as const;
export type DeviceAuthorizationStatus = (typeof DEVICE_AUTHORIZATION_STATUSES)[number];

// A CLI asking for an API token that a signed-in person approves in the
// browser. Only hashes of the two codes are stored, and never the token.
// clientName, hostname and requesterIp describe the request to the approver;
// the token gets the name the approver types, nothing derived from them.
export const deviceAuthorizations = pgTable(
  "device_authorizations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    deviceCodeHash: text("device_code_hash").notNull(),
    userCodeHash: text("user_code_hash").notNull(),
    clientName: text("client_name").notNull(),
    hostname: text("hostname").notNull(),
    requesterIp: text("requester_ip").notNull(),
    status: text("status").$type<DeviceAuthorizationStatus>().notNull().default("pending"),
    workspaceId: uuid("workspace_id").references(() => workspaces.id, { onDelete: "cascade" }),
    userId: uuid("user_id").references(() => users.id, { onDelete: "cascade" }),
    tokenId: uuid("token_id").references(() => tokens.id, { onDelete: "set null" }),
    tokenName: text("token_name"),
    intervalSeconds: integer("interval_seconds").notNull(),
    lastPolledAt: timestamp("last_polled_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    deviceCodeIdx: uniqueIndex("device_authorizations_device_code_idx").on(t.deviceCodeHash),
    userCodeIdx: uniqueIndex("device_authorizations_user_code_idx").on(t.userCodeHash),
    expiresIdx: index("device_authorizations_expires_at_idx").on(t.expiresAt)
  })
);

export const OAUTH_CLIENT_SOURCES = ["dcr", "cimd"] as const;
export type OAuthClientSource = (typeof OAUTH_CLIENT_SOURCES)[number];

// OAuth for /mcp. A client is either registered here (dcr: clientId is
// generated) or identified by the URL of its metadata document (cimd: the row
// caches that document until expiresAt). requesterIp only decides which unused
// client to drop when the table is full.
export const oauthClients = pgTable(
  "oauth_clients",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    clientId: text("client_id").notNull(),
    source: text("source").$type<OAuthClientSource>().notNull(),
    clientName: text("client_name").notNull(),
    redirectUris: jsonb("redirect_uris").$type<string[]>().notNull(),
    clientUri: text("client_uri"),
    requesterIp: text("requester_ip"),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    clientIdIdx: uniqueIndex("oauth_clients_client_id_idx").on(t.clientId),
    createdIdx: index("oauth_clients_created_idx").on(t.createdAt)
  })
);

// One approved connection, tied one-to-one to a `tokens` row of kind 'oauth'.
// Deleting that row ends the connection. clientId is the client's identifier,
// not a reference: a cached metadata document may go while connections stay.
export const oauthGrants = pgTable(
  "oauth_grants",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tokenId: uuid("token_id")
      .notNull()
      .references(() => tokens.id, { onDelete: "cascade" }),
    clientId: text("client_id").notNull(),
    resource: text("resource").notNull(),
    scope: text("scope").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    tokenIdx: uniqueIndex("oauth_grants_token_idx").on(t.tokenId),
    clientIdx: index("oauth_grants_client_idx").on(t.clientId)
  })
);

export const OAUTH_TOKEN_KINDS = ["access", "refresh"] as const;
export type OAuthTokenKind = (typeof OAUTH_TOKEN_KINDS)[number];

// Access and refresh tokens of a connection, as sha256 only. Several of each
// can be live at once. An exchanged refresh token stays (supersededAt) until
// it would have expired, so that a later reuse is recognised.
export const oauthTokens = pgTable(
  "oauth_tokens",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    grantId: uuid("grant_id")
      .notNull()
      .references(() => oauthGrants.id, { onDelete: "cascade" }),
    kind: text("kind").$type<OAuthTokenKind>().notNull(),
    tokenHash: text("token_hash").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    supersededAt: timestamp("superseded_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    tokenHashIdx: uniqueIndex("oauth_tokens_token_hash_idx").on(t.tokenHash),
    grantIdx: index("oauth_tokens_grant_idx").on(t.grantId),
    expiresIdx: index("oauth_tokens_expires_at_idx").on(t.expiresAt)
  })
);

// A single-use authorization code. clientName is copied at approval so the
// exchange can name the connection; grantId records what the code became, so
// a second use of the code can end that connection.
export const oauthCodes = pgTable(
  "oauth_codes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    codeHash: text("code_hash").notNull(),
    clientId: text("client_id").notNull(),
    clientName: text("client_name").notNull(),
    redirectUri: text("redirect_uri").notNull(),
    codeChallenge: text("code_challenge").notNull(),
    resource: text("resource").notNull(),
    scope: text("scope").notNull(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    usedAt: timestamp("used_at", { withTimezone: true }),
    grantId: uuid("grant_id").references(() => oauthGrants.id, { onDelete: "set null" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    codeHashIdx: uniqueIndex("oauth_codes_code_hash_idx").on(t.codeHash),
    expiresIdx: index("oauth_codes_expires_at_idx").on(t.expiresAt)
  })
);

export const NOTIFICATION_TYPES = ["assigned", "status_changed", "worklog_added", "decision_requested"] as const;
export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

export const notifications = pgTable(
  "notifications",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: workspaceRef(),
    recipientUserId: uuid("recipient_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    type: text("type").$type<NotificationType>().notNull(),
    entityId: uuid("entity_id")
      .notNull()
      .references(() => entities.id, { onDelete: "cascade" }),
    sourceEntityId: uuid("source_entity_id").references(() => entities.id, { onDelete: "set null" }),
    actorUserId: uuid("actor_user_id").references(() => users.id, { onDelete: "set null" }),
    actorTokenId: uuid("actor_token_id").references(() => tokens.id, { onDelete: "set null" }),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull().default({}),
    eventCount: integer("event_count").notNull().default(1),
    readAt: timestamp("read_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    lastEventAt: timestamp("last_event_at", { withTimezone: true }).notNull().defaultNow()
  },
  (t) => ({
    unreadUnique: uniqueIndex("notifications_unread_unique")
      .on(t.recipientUserId, t.entityId, t.type)
      .where(sql`${t.readAt} IS NULL`),
    recipientRecentIdx: index("notifications_recipient_recent_idx").on(t.recipientUserId, t.lastEventAt),
    entityIdx: index("notifications_entity_idx").on(t.entityId)
  })
);

export type Workspace = typeof workspaces.$inferSelect;
export type Project = typeof projects.$inferSelect;
export type Entity = typeof entities.$inferSelect;
export type Edge = typeof edges.$inferSelect;
export type RecurrenceRule = typeof recurrenceRules.$inferSelect;
export type RecurrenceException = typeof recurrenceExceptions.$inferSelect;
export type Token = typeof tokens.$inferSelect;
export type EntityRevision = typeof entityRevisions.$inferSelect;
export type EmbeddingSettings = typeof embeddingSettings.$inferSelect;
export type WorkspaceSettings = typeof workspaceSettings.$inferSelect;
export type Session = typeof sessions.$inferSelect;
export type DeviceAuthorization = typeof deviceAuthorizations.$inferSelect;
export type OAuthClient = typeof oauthClients.$inferSelect;
export type OAuthGrant = typeof oauthGrants.$inferSelect;
export type OAuthToken = typeof oauthTokens.$inferSelect;
export type OAuthCode = typeof oauthCodes.$inferSelect;
export type User = typeof users.$inferSelect;
export type WorkspaceMember = typeof workspaceMembers.$inferSelect;
export type WorkspaceInvite = typeof workspaceInvites.$inferSelect;
export type Notification = typeof notifications.$inferSelect;

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { z } from "zod";
import type { Entity, Token } from "../db/schema.js";
import {
  addWorklogEntry,
  bumpAccess,
  get,
  getByKey,
  getLinks,
  link,
  listChildren,
  listProjectTasks,
  listWorklog,
  listRelated,
  listTags,
  listTrash,
  markSuperseded,
  purge,
  recent,
  remove,
  restore,
  update,
  write
} from "../service/entities.js";
import { attachHierarchy } from "../service/hierarchy.js";
import { callerIdentity, formatIdentity } from "../service/identity.js";
import {
  formatOpeningBrief,
  openingBrief,
  pluginUpdateNotice,
  type OpeningBrief
} from "../service/opening_brief.js";
import {
  createProject,
  getProject,
  getProjectByKey,
  listProjects,
  updateProject
} from "../service/projects.js";
import { findSimilar, search } from "../service/search.js";
import { assertAdmin, assertOwner, scopeFor, type Scope } from "../service/scope.js";
import {
  acceptInvite,
  createInvite,
  describeInvite,
  listInvites,
  listMembers,
  removeMember,
  revokeInvite,
  setMemberRole,
  userNames
} from "../service/members.js";
import {
  decideDeviceAuthorization,
  describeDeviceAuthorization,
  DeviceAuthError,
  pollDeviceAuthorization,
  startDeviceAuthorization
} from "../service/device_auth.js";
import { listFeedback, submitFeedback } from "../service/feedback.js";
import {
  attachReviewRefs,
  createKeyResult,
  createObjective,
  currentPeriods,
  getOkr,
  getReview,
  listReviews,
  recordReview,
  scoreKeyResult,
  updateKeyResult,
  updateObjective,
  type OkrQuarterView
} from "../service/okr.js";
import {
  embeddingCoverage,
  getEmbeddingSettings,
  updateEmbeddingSettings
} from "../service/embedding_settings.js";
import {
  contentLanguageRule,
  DEFAULT_WORKSPACE_TIMEZONE,
  getWorkspaceSettings,
  workspaceSettingsTouched,
  updateWorkspaceSettings
} from "../service/workspace_settings.js";
import {
  count as countNotifications,
  listViews as listNotificationViews,
  markRead as markNotificationsRead
} from "../service/notifications.js";
import {
  createSession,
  revokeSession,
  verifyMasterPassword
} from "../service/sessions.js";
import {
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  authenticate,
  changePassword,
  clearAvatar,
  createOwner,
  getAccount,
  getAvatar,
  hasUsers,
  setAvatar,
  updateProfile
} from "../service/users.js";
import {
  createRecurrenceRule,
  getRecurrenceForTask,
  skipOccurrence,
  splitRecurrence,
  stopRecurrence,
  updateRecurrenceRule
} from "../service/recurrence.js";
import { listRevisions } from "../service/revisions.js";
import { setSessionSnapshot } from "../service/session_snapshot.js";
import { stats } from "../service/stats.js";
import { tasksRange } from "../service/tasks.js";
import { exportWorkspace, importWorkspace } from "../service/transfer.js";
import { createToken, listTokens, revokeToken, tokenLabels } from "../service/tokens.js";
import {
  CreateFeedbackInput,
  CreateKeyResultInput,
  CreateNoteInput,
  CreateObjectiveInput,
  CreateProjectInput,
  CreateTaskInput,
  CreateWorklogEntryInput,
  SessionSnapshotInput,
  StatsInput,
  CreateTokenInput,
  EmbeddingBackfillInput,
  EmbeddingReindexInput,
  GetLinksInput,
  GetOkrInput,
  IsoWeekString,
  LinkInput,
  ListFeedbackInput,
  ListProjectsInput,
  ListReviewsInput,
  ListTagsInput,
  MonthString,
  OkrReviewTypeEnum,
  OpeningBriefInput,
  RecentInput,
  RecordReviewInput,
  RecurrenceInput,
  ScoreKeyResultInput,
  SearchInput,
  SkipOccurrenceInput,
  SplitRecurrenceInput,
  StopRecurrenceInput,
  TasksRangeInput,
  UpdateEmbeddingSettingsInput,
  UpdateInput,
  UpdateKeyResultInput,
  UpdateObjectiveInput,
  UpdateProjectInput,
  UpdateRecurrenceInput,
  UpdateWorkspaceSettingsInput,
  Uuid
} from "../service/types.js";
import { envValue } from "../config.js";
import { VERSION } from "../version.js";
import { PLUGIN_VERSION_HEADER } from "./mcp.js";
import { attachActorLabels } from "./attribution.js";
import { clientIp, requestOrigin, sessionCookieSecure } from "./auth.js";
import { matchedRoute } from "./route_match.js";
import type { ServerContext } from "./server.js";

const IdParams = z.object({ id: Uuid });
const EntityIdRef = z.string().min(8).max(36).regex(/^[0-9a-fA-F-]+$/);
const EntityIdParams = z.object({ id: EntityIdRef });
const RuleIdParams = z.object({ id: Uuid });
const TaskRefParams = z.object({
  ref: z.string().min(3).max(60).regex(/^([0-9a-fA-F-]{8,36}|[A-Z][A-Z0-9_]*-\d+)$/)
});
const KeyParams = z.object({ key: z.string() });
const BooleanQuery = z.preprocess((value) => {
  if (value === undefined) return undefined;
  if (typeof value === "string") return value === "true" || value === "1";
  return value;
}, z.boolean());
/**
 * A boolean flag that guards something irreversible. `z.coerce.boolean()`
 * reads every non-empty string as true, "false" included, and BooleanQuery
 * above quietly reads a typo as false; this one accepts the four spellings
 * and rejects the rest. The boolean branch is for the handler, which parses
 * the query the validator already converted.
 */
const StrictBooleanQuery = z.union([
  z.boolean(),
  z.enum(["true", "false", "1", "0"]).transform((value) => value === "true" || value === "1")
]);
const ListProjectsQuery = z.object({
  includeArchived: BooleanQuery.default(false)
});
const ExportQuery = z.object({
  vectors: BooleanQuery.default(false)
});
const KeySeqParams = z.object({
  key: z.string().regex(/^[A-Z][A-Z0-9_]*$/),
  seq: z.coerce.number().int().positive()
});
const OkrQuery = z.object({
  quarter: GetOkrInput.shape.quarter,
  projectId: Uuid.optional(),
  includeClosed: BooleanQuery.default(true)
});
const ReviewsQuery = z.object({
  quarter: ListReviewsInput.shape.quarter,
  type: OkrReviewTypeEnum.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20)
});
const OpeningBriefBody = OpeningBriefInput.omit({ projectId: true }).optional();
const LinkBody = LinkInput.omit({ fromId: true });

/**
 * Strip `bodyVec` and `bodyTsv` from an entity before sending it over the wire.
 * Both fields are internal-only: `bodyVec` is the 384-dim embedding used by
 * hybrid search, and `bodyTsv` is the tsvector used by BM25 — neither is
 * useful to REST consumers (web or agent) and both add significant token noise.
 */
function serializeOpeningBrief(brief: OpeningBrief, req: FastifyRequest) {
  const pluginVersion = req.headers[PLUGIN_VERSION_HEADER];
  const pluginNotice = pluginUpdateNotice(typeof pluginVersion === "string" ? pluginVersion : undefined, VERSION);
  const markdown = formatOpeningBrief(brief);
  return {
    ...brief,
    pinnedNotes: serializeEntities(brief.pinnedNotes),
    openTasks: serializeEntities(brief.openTasks),
    latestWorklog: serializeEntities(brief.latestWorklog),
    // Pre-0.2.16 plugins read the old field name.
    latestComments: serializeEntities(brief.latestWorklog),
    recent: serializeEntities(brief.recent),
    markdown: pluginNotice ? `${pluginNotice}\n\n${markdown}` : markdown,
    ...(pluginNotice ? { pluginNotice } : {})
  };
}

function serializeEntity(e: Entity) {
  const { bodyVec: _bv, bodyTsv: _bt, ...rest } = e;
  return rest;
}

function serializeEntities(rows: Entity[]) {
  return rows.map(serializeEntity);
}

function serializeOkr(view: OkrQuarterView) {
  return {
    ...view,
    objectives: view.objectives.map(({ keyResults, ...objective }) => ({
      ...serializeEntity(objective),
      keyResults: keyResults.map((kr) => serializeEntity(kr))
    }))
  };
}

function publicToken(t: Token) {
  return {
    id: t.id,
    name: t.name,
    // 'oauth' is an app the person connected by signing in. It has no secret
    // of its own to show, and revoking it disconnects the app.
    kind: t.kind,
    prefix: t.prefix,
    // Only the create response carries the token. The field stays in the list
    // for clients that still read it.
    plaintext: null,
    userId: t.userId,
    lastUsedAt: t.lastUsedAt,
    createdAt: t.createdAt
  };
}

async function workspaceSettingsResponse(scope: Scope, db: ServerContext["db"]) {
  const settings = await getWorkspaceSettings(scope, db);
  return {
    timezone: settings.timezone,
    // The row is created with the default zone and touched by every save, so
    // an untouched row still carrying the default was never chosen by anyone.
    timezoneSet:
      settings.timezone !== DEFAULT_WORKSPACE_TIMEZONE || (await workspaceSettingsTouched(scope, db)),
    contentLanguage: settings.contentLanguage,
    updatedAt: settings.updatedAt
  };
}

async function embeddingSettingsResponse(scope: Scope, ctx: ServerContext) {
  const settings = await getEmbeddingSettings(scope, ctx.db);
  const coverage = await embeddingCoverage(scope, ctx.db);
  const runtime = ctx.embedding.runtimeStatus();
  return {
    enabled: settings.enabled,
    effectiveEnabled: runtime.enabled,
    provider: settings.provider,
    model: settings.model,
    baseUrl: settings.baseUrl,
    dimensions: settings.dimensions,
    apiKeyConfigured: runtime.apiKeyConfigured,
    settingsApiKeyConfigured: Boolean(settings.apiKey),
    apiKeySource: runtime.apiKeySource,
    apiKeyPreview: runtime.apiKeyPreview,
    statusReason: runtime.reason,
    modelStatus: runtime.modelStatus,
    pendingCount: ctx.embedding.pendingCount(),
    totalCount: coverage.totalCount,
    embeddedCount: coverage.embeddedCount,
    missingCount: coverage.missingCount,
    updatedAt: settings.updatedAt
  };
}

export async function registerRoutes(
  rawApp: FastifyInstance,
  ctx: ServerContext
): Promise<void> {
  const app = rawApp.withTypeProvider<ZodTypeProvider>();

  // Additive `actor: { kind, label }` on every serialized entity, resolved
  // from the token that wrote it. Centralised here so the entity-returning
  // routes (and anything nested: hits, links, briefs) stay unaware of it.
  app.addHook("preSerialization", async (req, _reply, payload) => {
    // No scope: a public route, which serializes no entities.
    if (!req.scope || !matchedRoute(req)?.startsWith("/v1/")) return payload;
    return attachActorLabels(
      payload,
      () => tokenLabels(req.scope, ctx.db),
      (ids) => userNames(ctx.db, ids),
      req.scope.userId ?? null
    );
  });

  app.get("/health", async () => {
    const embedding = ctx.embedding.runtimeStatus();
    return {
      ok: true,
      version: VERSION,
      embedding: {
        enabled: embedding.enabled,
        provider: embedding.provider,
        model: embedding.model,
        dimensions: embedding.dimensions,
        reason: embedding.reason,
        modelStatus: embedding.modelStatus
      }
    };
  });

  // ----- settings -----

  app.get(
    "/v1/settings/embedding",
    {
      schema: {
        tags: ["settings"],
        summary: "Read embedding provider/model/key status and vector coverage (owner only)"
      }
    },
    async (req) => {
      assertOwner(req.scope);
      return embeddingSettingsResponse(req.scope, ctx);
    }
  );

  app.patch(
    "/v1/settings/embedding",
    {
      config: { rateLimit: { max: 30, timeWindow: "1 hour" } },
      schema: {
        tags: ["settings"],
        summary: "Update embedding provider/model/key settings (owner only)",
        body: UpdateEmbeddingSettingsInput
      }
    },
    async (req) => {
      // Every note and task body is sent to this endpoint, private ones
      // included, so choosing it is the owner's call alone.
      assertOwner(req.scope);
      const body = UpdateEmbeddingSettingsInput.parse(req.body);
      await updateEmbeddingSettings(req.scope, ctx.db, body, ctx.embedding.baseUrlPolicy());
      await ctx.embedding.reloadConfig();
      return embeddingSettingsResponse(req.scope, ctx);
    }
  );

  app.post(
    "/v1/settings/embedding/backfill",
    {
      config: { rateLimit: { max: 20, timeWindow: "1 hour" } },
      schema: {
        tags: ["settings"],
        summary: "Queue missing embeddings for existing notes and tasks (owner only)",
        body: EmbeddingBackfillInput.optional()
      }
    },
    async (req) => {
      assertOwner(req.scope);
      const body = EmbeddingBackfillInput.parse(req.body ?? {});
      const coverage = await embeddingCoverage(req.scope, ctx.db);
      const limit = body.limit ?? coverage.missingCount;
      const queued =
        limit > 0
          ? await ctx.embedding.enqueueMissing(limit, { retryFailed: true })
          : { enqueued: 0, pendingCount: ctx.embedding.pendingCount() };
      return {
        ...queued,
        settings: await embeddingSettingsResponse(req.scope, ctx)
      };
    }
  );

  app.post(
    "/v1/settings/embedding/reindex",
    {
      config: { rateLimit: { max: 10, timeWindow: "1 hour" } },
      schema: {
        tags: ["settings"],
        summary: "Clear every stored entity vector and embed them again with the current model (owner only)",
        body: EmbeddingReindexInput.optional()
      }
    },
    async (req) => {
      assertOwner(req.scope);
      const body = EmbeddingReindexInput.parse(req.body ?? {});
      // With embeddings off nothing would rebuild the cleared vectors, and
      // related-entity lookups that read stored vectors would go dark.
      if (!ctx.embedding.isEnabled()) {
        const err = new Error(
          "Semantic search is not active. Turn it on and finish its setup before rebuilding the index."
        ) as Error & { statusCode: number; code: string };
        err.statusCode = 409;
        err.code = "embeddings_disabled";
        throw err;
      }
      const result = await ctx.embedding.reindex(req.scope, body.limit);
      return {
        ...result,
        settings: await embeddingSettingsResponse(req.scope, ctx)
      };
    }
  );

  app.get(
    "/v1/settings/workspace",
    {
      schema: {
        tags: ["settings"],
        summary: "Read workspace settings (timezone, content language)"
      }
    },
    async (req) => workspaceSettingsResponse(req.scope, ctx.db)
  );

  app.patch(
    "/v1/settings/workspace",
    {
      config: { rateLimit: { max: 30, timeWindow: "1 hour" } },
      schema: {
        tags: ["settings"],
        summary: "Update workspace settings (timezone, content language)",
        body: UpdateWorkspaceSettingsInput
      }
    },
    async (req) => {
      assertAdmin(req.scope);
      const body = UpdateWorkspaceSettingsInput.parse(req.body);
      await updateWorkspaceSettings(req.scope, ctx.db, body);
      return workspaceSettingsResponse(req.scope, ctx.db);
    }
  );

  // ----- context -----

  app.get(
    "/v1/context",
    {
      schema: {
        tags: ["context"],
        summary: "Server time, workspace timezone, version, and project list for agent date-math"
      }
    },
    async (req) => {
      const [settings, projects, identity] = await Promise.all([
        getWorkspaceSettings(req.scope, ctx.db),
        listProjects(req.scope, ctx.db, { includeArchived: false }),
        callerIdentity(req.scope, ctx.db, req.actorTokenId)
      ]);
      return {
        now: new Date().toISOString(),
        identity,
        identityLine: formatIdentity(identity),
        timezone: settings.timezone,
        contentLanguage: settings.contentLanguage,
        contentLanguageRule: contentLanguageRule(settings.contentLanguage),
        version: VERSION,
        projects: projects.map((p) => ({ key: p.key, name: p.name, status: p.status }))
      };
    }
  );

  // ----- projects -----

  app.post(
    "/v1/projects",
    { schema: { tags: ["projects"], summary: "Create a project", body: CreateProjectInput } },
    async (req) => createProject(req.scope, ctx.db, CreateProjectInput.parse(req.body))
  );

  app.get(
    "/v1/projects",
    {
      schema: {
        tags: ["projects"],
        summary: "List non-archived projects",
        querystring: ListProjectsQuery
      }
    },
    async (req) => {
      const query = ListProjectsInput.parse(ListProjectsQuery.parse(req.query));
      return listProjects(req.scope, ctx.db, query);
    }
  );

  app.get(
    "/v1/projects/:id",
    { schema: { tags: ["projects"], summary: "Fetch a project by id", params: IdParams } },
    async (req, reply) => {
      const { id } = IdParams.parse(req.params);
      const p = await getProject(req.scope, ctx.db, id);
      if (!p) return reply.code(404).send({ error: "not_found" });
      return p;
    }
  );

  app.patch(
    "/v1/projects/:id",
    {
      schema: {
        tags: ["projects"],
        summary: "Update project (status, name, description, color, icon)",
        params: IdParams,
        body: UpdateProjectInput
      }
    },
    async (req) => {
      const { id } = IdParams.parse(req.params);
      const body = UpdateProjectInput.parse(req.body);
      return updateProject(req.scope, ctx.db, id, body);
    }
  );

  app.get(
    "/v1/projects/:id/tasks",
    {
      schema: {
        tags: ["projects"],
        summary: "List every task in a project (all statuses, newest first)",
        params: IdParams
      }
    },
    async (req) => {
      const { id } = IdParams.parse(req.params);
      const rows = await listProjectTasks(req.scope, ctx.db, id);
      return serializeEntities(await attachHierarchy(req.scope, ctx.db, rows));
    }
  );

  app.get(
    "/v1/projects/by-key/:key",
    { schema: { tags: ["projects"], summary: "Fetch a project by key", params: KeyParams } },
    async (req, reply) => {
      const { key } = KeyParams.parse(req.params);
      const p = await getProjectByKey(req.scope, ctx.db, key);
      if (!p) return reply.code(404).send({ error: "not_found" });
      return p;
    }
  );

  app.post(
    "/v1/projects/:id/opening-brief",
    {
      schema: {
        tags: ["brief"],
        summary: "Opening brief for a project",
        description:
          "Returns the agent context bundle: pinned notes, open tasks, and recent activity. Also returns a markdown-formatted version.",
        params: IdParams,
        body: OpeningBriefBody
      }
    },
    async (req) => {
      const { id } = IdParams.parse(req.params);
      const bodyOpts = OpeningBriefBody.parse(req.body);
      const input = OpeningBriefInput.parse({ projectId: id, recentLimit: bodyOpts?.recentLimit });
      const brief = await openingBrief(req.scope, ctx.db, input, { tokenId: req.actorTokenId });
      return serializeOpeningBrief(brief, req);
    }
  );

  // Workspace-or-project opening brief. The path-param variant above is kept
  // for clients that already integrate against it; the MCP HTTP client and
  // new plugin code uses this single entry point and passes projectId in the
  // body (or omits it for a workspace-wide brief).
  app.post(
    "/v1/opening-brief",
    {
      schema: {
        tags: ["brief"],
        summary: "Opening brief (project-scoped or workspace-wide)",
        body: OpeningBriefInput.partial().optional()
      }
    },
    async (req) => {
      const input = OpeningBriefInput.parse(req.body ?? {});
      const brief = await openingBrief(req.scope, ctx.db, input, { tokenId: req.actorTokenId });
      return serializeOpeningBrief(brief, req);
    }
  );

  // ----- entities (read) -----

  app.get(
    "/v1/entities/:id",
    { schema: { tags: ["entities"], summary: "Fetch an entity by id", params: EntityIdParams } },
    async (req, reply) => {
      const { id } = EntityIdParams.parse(req.params);
      const e = await get(req.scope, ctx.db, id);
      if (!e) return reply.code(404).send({ error: "not_found" });
      await bumpAccess(req.scope, ctx.db, e.id);
      return serializeEntity(e);
    }
  );

  app.get(
    "/v1/projects/by-key/:key/entities/by-seq/:seq",
    {
      schema: {
        tags: ["entities"],
        summary: "Fetch an entity by its human-readable identifier (e.g. DEMO-12)",
        params: KeySeqParams
      }
    },
    async (req, reply) => {
      const { key, seq } = KeySeqParams.parse(req.params);
      const e = await getByKey(req.scope, ctx.db, key, seq);
      if (!e) return reply.code(404).send({ error: "not_found" });
      await bumpAccess(req.scope, ctx.db, e.id);
      return serializeEntity(e);
    }
  );

  app.get(
    "/v1/entities/:id/revisions",
    {
      schema: {
        tags: ["entities"],
        summary:
          "Content history, newest first: each row is the title/body/tags/priority/status before one update, with who made that update",
        params: EntityIdParams
      }
    },
    async (req, reply) => {
      const { id } = EntityIdParams.parse(req.params);
      const rows = await listRevisions(req.scope, ctx.db, id);
      if (!rows) return reply.code(404).send({ error: "not_found" });
      return rows;
    }
  );

  app.get(
    "/v1/entities/:id/related",
    {
      schema: {
        tags: ["entities"],
        summary: "List entities whose parent_id is this id (e.g. notes linked to a task)",
        params: EntityIdParams
      }
    },
    async (req) => {
      const { id } = EntityIdParams.parse(req.params);
      return serializeEntities(await listRelated(req.scope, ctx.db, id));
    }
  );

  app.get(
    "/v1/entities/:id/children",
    {
      schema: {
        tags: ["entities"],
        summary:
          "List child work items (subtasks/notes) of an entity, via parentId or parent_of edges; worklog entries excluded",
        params: EntityIdParams
      }
    },
    async (req) => {
      const { id } = EntityIdParams.parse(req.params);
      return serializeEntities(await listChildren(req.scope, ctx.db, id));
    }
  );

  app.post(
    "/v1/recent",
    {
      schema: {
        tags: ["entities"],
        summary: "Recent entities (filterable by project, kinds, since)",
        body: RecentInput.optional()
      }
    },
    async (req) => {
      const rows = await recent(req.scope, ctx.db, RecentInput.parse(req.body ?? {}));
      return serializeEntities(await attachHierarchy(req.scope, ctx.db, rows));
    }
  );

  app.post(
    "/v1/stats",
    {
      schema: {
        tags: ["entities"],
        summary: "Count entities, optionally grouped by project, kind, status, tag or month",
        body: StatsInput.optional()
      }
    },
    async (req) => stats(req.scope, ctx.db, StatsInput.parse(req.body ?? {}))
  );

  const NotificationsQuery = z.object({
    unread: z.enum(["true", "false"]).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    before: z.coerce.date().optional()
  });

  app.get(
    "/v1/notifications",
    {
      schema: {
        tags: ["notifications"],
        summary: "The caller's Inbox items, newest first; `unread=true` filters, `before` pages",
        querystring: NotificationsQuery
      }
    },
    async (req) => {
      const { unread, limit, before } = NotificationsQuery.parse(req.query);
      return listNotificationViews(req.scope, ctx.db, { unread: unread === "true", limit, before });
    }
  );

  app.get(
    "/v1/notifications/count",
    {
      schema: {
        tags: ["notifications"],
        summary: "How many Inbox items are unread, and how many of those are waiting decisions"
      }
    },
    async (req) => countNotifications(req.scope, ctx.db)
  );

  const MarkNotificationsRead = z.union([
    z.object({ ids: z.array(Uuid).min(1).max(500) }).strict(),
    z.object({ entityId: Uuid }).strict(),
    z.object({ all: z.literal(true) }).strict()
  ]);

  app.post(
    "/v1/notifications/read",
    {
      schema: {
        tags: ["notifications"],
        summary:
          "Mark Inbox items read: by `ids`, everything about one task (`entityId`), or `all`. The last two leave waiting decisions alone",
        body: MarkNotificationsRead
      }
    },
    async (req) => ({
      updated: await markNotificationsRead(req.scope, ctx.db, MarkNotificationsRead.parse(req.body))
    })
  );

  app.post(
    "/v1/search",
    {
      schema: {
        tags: ["search"],
        summary: "Hybrid retrieval (BM25 + cosine + time decay, RRF merged)",
        description:
          "When semantic embeddings are enabled (built-in local ONNX, OpenAI, or an OpenAI-compatible provider), the query is embedded and cosine similarity is merged in via RRF. Otherwise BM25-only.",
        body: SearchInput
      }
    },
    async (req) => {
      const body = SearchInput.parse(req.body);
      const queryEmbedding = await ctx.embedding.embedQuery(body.query);
      const hits = await search(req.scope, ctx.db, body, queryEmbedding ? { queryEmbedding } : {});
      return {
        hits: hits.map((h) => ({ ...h, entity: serializeEntity(h.entity) })),
        embeddingUsed: queryEmbedding != null
      };
    }
  );

  app.post(
    "/v1/tasks/range",
    {
      schema: {
        tags: ["tasks"],
        summary: "Tasks in a date range + overdue + backlog (no due_at)",
        description:
          "Returns three buckets: scheduled (display date in [from, to)), overdue (unfinished due_at before from, or before now when from is omitted), backlog (no due_at, only when includeBacklog).",
        body: TasksRangeInput
      }
    },
    async (req) => {
      const result = await tasksRange(req.scope, ctx.db, TasksRangeInput.parse(req.body));
      return {
        scheduled: serializeEntities(result.scheduled),
        overdue: serializeEntities(result.overdue),
        backlog: serializeEntities(result.backlog),
        virtualOccurrences: result.virtualOccurrences
      };
    }
  );

  app.post(
    "/v1/tasks/:id/recurrence",
    {
      schema: {
        tags: ["recurrence"],
        summary: "Configure recurrence on a task",
        params: IdParams,
        body: RecurrenceInput
      }
    },
    async (req) => {
      const { id } = IdParams.parse(req.params);
      const body = RecurrenceInput.parse(req.body);
      return createRecurrenceRule(req.scope, ctx.db, id, body);
    }
  );

  app.get(
    "/v1/tasks/:id/recurrence",
    {
      schema: {
        tags: ["recurrence"],
        summary: "Read recurrence for a task",
        params: IdParams
      }
    },
    async (req, reply) => {
      const { id } = IdParams.parse(req.params);
      const recurrence = await getRecurrenceForTask(req.scope, ctx.db, id);
      if (!recurrence) {
        reply.code(404);
        return { error: "not_found", path: req.url };
      }
      return {
        ...recurrence,
        currentOccurrence: recurrence.currentOccurrence
          ? serializeEntity(recurrence.currentOccurrence)
          : null
      };
    }
  );

  app.patch(
    "/v1/recurrences/:id",
    {
      schema: {
        tags: ["recurrence"],
        summary: "Update a recurrence rule",
        params: RuleIdParams,
        body: UpdateRecurrenceInput
      }
    },
    async (req) => {
      const { id } = RuleIdParams.parse(req.params);
      const body = UpdateRecurrenceInput.parse(req.body);
      return updateRecurrenceRule(req.scope, ctx.db, id, body);
    }
  );

  app.post(
    "/v1/tasks/:id/skip-occurrence",
    {
      schema: {
        tags: ["recurrence"],
        summary: "Skip the current recurring occurrence and create the next one",
        params: IdParams,
        body: SkipOccurrenceInput.optional()
      }
    },
    async (req) => {
      const { id } = IdParams.parse(req.params);
      const body = SkipOccurrenceInput.parse(req.body ?? {});
      const result = await skipOccurrence(req.scope, ctx.db, id, body);
      return {
        ...result,
        skipped: serializeEntity(result.skipped),
        next: result.next ? serializeEntity(result.next) : null
      };
    }
  );

  app.post(
    "/v1/recurrences/:id/stop",
    {
      schema: {
        tags: ["recurrence"],
        summary: "Stop a recurrence series",
        params: RuleIdParams,
        body: StopRecurrenceInput.optional()
      }
    },
    async (req) => {
      const { id } = RuleIdParams.parse(req.params);
      const body = StopRecurrenceInput.parse(req.body ?? {});
      return stopRecurrence(req.scope, ctx.db, id, body);
    }
  );

  app.post(
    "/v1/recurrences/:id/split",
    {
      schema: {
        tags: ["recurrence"],
        summary: "Split a recurrence series at its current occurrence",
        params: RuleIdParams,
        body: SplitRecurrenceInput
      }
    },
    async (req) => {
      const { id } = RuleIdParams.parse(req.params);
      const body = SplitRecurrenceInput.parse(req.body);
      return splitRecurrence(req.scope, ctx.db, id, body);
    }
  );

  // ----- entities (write) -----

  app.post(
    "/v1/tasks",
    {
      schema: {
        tags: ["entities"],
        summary: "Create a task",
        body: CreateTaskInput
      }
    },
    async (req) => {
      const body = CreateTaskInput.parse(req.body);
      const entity = await write(req.scope, ctx.db, {
        ...body,
        kind: "task",
        pinned: false,
        actorTokenId: req.actorTokenId
      });
      if (ctx.embedding.isEnabled()) {
        ctx.embedding.enqueue(entity.id, `${entity.title ?? ""}\n${entity.body}`);
      }
      return serializeEntity(entity);
    }
  );

  app.post(
    "/v1/notes",
    {
      schema: {
        tags: ["entities"],
        summary: "Create a note (title optional; body's first line acts as the label)",
        body: CreateNoteInput
      }
    },
    async (req, reply) => {
      const { supersedes, ...body } = CreateNoteInput.parse(req.body);
      // Resolve the supersedes target BEFORE writing so a bad reference
      // fails the whole request instead of leaving an orphaned note.
      const supersededId = supersedes ? (await get(req.scope, ctx.db, supersedes))?.id ?? null : null;
      if (supersedes && !supersededId) {
        return reply.code(404).send({ error: `supersedes target ${supersedes} not found` });
      }
      const entity = await write(req.scope, ctx.db, {
        ...body,
        kind: "note",
        status: "open",
        priority: "none",
        dueAt: null,
        actorTokenId: req.actorTokenId
      });
      if (supersededId) {
        await markSuperseded(req.scope, ctx.db, entity.id, supersededId);
      }
      if (ctx.embedding.isEnabled()) {
        ctx.embedding.enqueue(entity.id, `${entity.title ?? ""}\n${entity.body}`);
      }
      // Dedup hint: surface near-duplicate notes so the caller can decide to
      // supersede or update instead of accumulating parallel memories. Skipped
      // when the caller already declared a supersedes target.
      let similar: Entity[] = [];
      if (!supersededId) {
        const label = (entity.title ?? entity.body.split("\n")[0] ?? "").trim().slice(0, 200);
        const queryEmbedding = label ? await ctx.embedding.embedQuery(label) : null;
        const hits = await findSimilar(req.scope, ctx.db, {
          title: entity.title,
          body: entity.body,
          projectId: entity.projectId,
          excludeId: entity.id,
          queryEmbedding: queryEmbedding ?? undefined
        });
        similar = hits.map((h) => h.entity);
      }
      return { ...serializeEntity(entity), similar: serializeEntities(similar) };
    }
  );

  const ListWorklogQuery = z.object({
    limit: z.coerce.number().int().positive().max(500).default(50)
  });

  // `/comments` is the pre-0.2.16 path. Plugins run their own MCP client
  // against this daemon, so older ones keep calling it after an upgrade.
  for (const [path, deprecated] of [
    ["/v1/entities/:id/worklog", false],
    ["/v1/entities/:id/comments", true]
  ] as const) {
    app.post(
      path,
      {
        schema: {
          tags: ["entities"],
          summary: "Append a worklog entry to a task or note",
          description:
            "Worklog entries are append-only progress notes. The latest entry per in_progress task is surfaced in the opening brief.",
          deprecated,
          params: EntityIdParams,
          body: CreateWorklogEntryInput
        }
      },
      async (req) => {
        const { id } = EntityIdParams.parse(req.params);
        const body = CreateWorklogEntryInput.parse(req.body);
        const entity = await addWorklogEntry(req.scope, ctx.db, id, body, {
          actorTokenId: req.actorTokenId
        });
        if (ctx.embedding.isEnabled()) {
          ctx.embedding.enqueue(entity.id, entity.body);
        }
        return serializeEntity(entity);
      }
    );

    app.get(
      path,
      {
        schema: {
          tags: ["entities"],
          summary: "List worklog entries for an entity, oldest first",
          deprecated,
          params: EntityIdParams,
          querystring: ListWorklogQuery
        }
      },
      async (req) => {
        const { id } = EntityIdParams.parse(req.params);
        const query = ListWorklogQuery.parse(req.query);
        return serializeEntities(await listWorklog(req.scope, ctx.db, id, query.limit));
      }
    );
  }

  app.put(
    "/v1/tasks/:ref/session-snapshot",
    {
      schema: {
        tags: ["entities"],
        summary: "Replace the latest coding-agent session snapshot on a task",
        description:
          "Written by client hooks, not by agents. One snapshot per task; each write replaces the last. The opening brief shows it when it is newer than the task's latest worklog entry.",
        params: TaskRefParams,
        body: SessionSnapshotInput
      }
    },
    async (req) => {
      const { ref } = TaskRefParams.parse(req.params);
      const body = SessionSnapshotInput.parse(req.body);
      const entity = await setSessionSnapshot(req.scope, ctx.db, ref, body, {
        actorTokenId: req.actorTokenId
      });
      return serializeEntity(entity);
    }
  );

  app.get(
    "/v1/okr",
    {
      schema: {
        tags: ["okr"],
        summary: "Objectives and key results for one quarter, sorted by tier",
        querystring: OkrQuery
      }
    },
    async (req) => {
      const input = GetOkrInput.parse(OkrQuery.parse(req.query));
      return serializeOkr(await getOkr(req.scope, ctx.db, input));
    }
  );

  app.get(
    "/v1/okr/current",
    {
      schema: {
        tags: ["okr"],
        summary: "Current quarter, month and ISO week in the workspace timezone"
      }
    },
    async (req) => currentPeriods(req.scope, ctx.db)
  );

  const enqueueEmbedding = (entity: Entity) => {
    if (ctx.embedding.isEnabled()) {
      ctx.embedding.enqueue(entity.id, `${entity.title ?? ""}\n${entity.body}`);
    }
  };

  app.post(
    "/v1/okr/objectives",
    {
      schema: { tags: ["okr"], summary: "Create a quarterly objective for a project", body: CreateObjectiveInput }
    },
    async (req) => {
      const body = CreateObjectiveInput.parse(req.body);
      const entity = await createObjective(req.scope, ctx.db, body, { actorTokenId: req.actorTokenId });
      enqueueEmbedding(entity);
      return serializeEntity(entity);
    }
  );

  app.patch(
    "/v1/okr/objectives/:id",
    {
      schema: {
        tags: ["okr"],
        summary: "Update an objective; changes are kept in its change log",
        params: EntityIdParams,
        body: UpdateObjectiveInput
      }
    },
    async (req) => {
      const { id } = EntityIdParams.parse(req.params);
      const body = UpdateObjectiveInput.parse(req.body);
      const entity = await updateObjective(req.scope, ctx.db, id, body, { actorTokenId: req.actorTokenId });
      if (body.title !== undefined || body.body !== undefined) enqueueEmbedding(entity);
      return serializeEntity(entity);
    }
  );

  app.post(
    "/v1/okr/key-results",
    {
      schema: { tags: ["okr"], summary: "Create a key result under an objective", body: CreateKeyResultInput }
    },
    async (req) => {
      const body = CreateKeyResultInput.parse(req.body);
      const entity = await createKeyResult(req.scope, ctx.db, body, { actorTokenId: req.actorTokenId });
      enqueueEmbedding(entity);
      return serializeEntity(entity);
    }
  );

  app.patch(
    "/v1/okr/key-results/:id",
    {
      schema: {
        tags: ["okr"],
        summary: "Update a key result; plan changes require a reason",
        params: EntityIdParams,
        body: UpdateKeyResultInput
      }
    },
    async (req) => {
      const { id } = EntityIdParams.parse(req.params);
      const body = UpdateKeyResultInput.parse(req.body);
      const entity = await updateKeyResult(req.scope, ctx.db, id, body, { actorTokenId: req.actorTokenId });
      if (body.title !== undefined || body.body !== undefined) enqueueEmbedding(entity);
      return serializeEntity(entity);
    }
  );

  app.post(
    "/v1/okr/key-results/:id/score",
    {
      schema: {
        tags: ["okr"],
        summary: "Score a key result from 0 to 1 (null clears the score)",
        params: EntityIdParams,
        body: ScoreKeyResultInput
      }
    },
    async (req) => {
      const { id } = EntityIdParams.parse(req.params);
      const body = ScoreKeyResultInput.parse(req.body);
      return serializeEntity(
        await scoreKeyResult(req.scope, ctx.db, id, body, { actorTokenId: req.actorTokenId })
      );
    }
  );

  app.post(
    "/v1/okr/reviews",
    {
      schema: {
        tags: ["okr"],
        summary: "Record a weekly review (with Top 5) or a monthly check; replaces the one for the same period",
        body: RecordReviewInput
      }
    },
    async (req) => {
      const body = RecordReviewInput.parse(req.body);
      const entity = await recordReview(req.scope, ctx.db, body, { actorTokenId: req.actorTokenId });
      enqueueEmbedding(entity);
      return serializeEntity(entity);
    }
  );

  app.get(
    "/v1/okr/reviews",
    {
      schema: {
        tags: ["okr"],
        summary: "List reviews, newest period first",
        querystring: ReviewsQuery
      }
    },
    async (req) => {
      const input = ListReviewsInput.parse(ReviewsQuery.parse(req.query));
      const reviews = await listReviews(req.scope, ctx.db, input);
      return serializeEntities(await attachReviewRefs(req.scope, ctx.db, reviews));
    }
  );

  const ReviewParams = z.object({
    type: OkrReviewTypeEnum,
    period: z.union([IsoWeekString, MonthString], {
      error: "period must look like 2026-W44 or 2026-10"
    })
  });

  app.get(
    "/v1/okr/reviews/:type/:period",
    {
      schema: { tags: ["okr"], summary: "Get the review for one week or month", params: ReviewParams }
    },
    async (req, reply) => {
      const { type, period } = ReviewParams.parse(req.params);
      const review = await getReview(req.scope, ctx.db, type, period);
      if (!review) return reply.code(404).send({ message: `no ${type} review for ${period}` });
      const [withRefs] = await attachReviewRefs(req.scope, ctx.db, [review]);
      return serializeEntity(withRefs!);
    }
  );

  app.post(
    "/v1/feedback",
    {
      schema: {
        tags: ["feedback"],
        summary: "File product feedback about botnote itself (bug/feature/friction/idea)",
        body: CreateFeedbackInput
      }
    },
    async (req) => {
      const body = CreateFeedbackInput.parse(req.body);
      const entity = await submitFeedback(req.scope, ctx.db, body, {
        actorTokenId: req.actorTokenId
      });
      if (ctx.embedding.isEnabled()) {
        ctx.embedding.enqueue(entity.id, `${entity.title ?? ""}\n${entity.body}`);
      }
      return serializeEntity(entity);
    }
  );

  app.get(
    "/v1/feedback",
    {
      schema: {
        tags: ["feedback"],
        summary: "List feedback for triage, newest first",
        querystring: z.object({
          category: z.enum(["bug", "feature", "friction", "idea"]).optional(),
          status: z.enum(["open", "in_progress", "done", "rejected"]).optional(),
          limit: z.coerce.number().int().min(1).max(100).default(20)
        })
      }
    },
    async (req) => {
      const query = ListFeedbackInput.parse(req.query);
      return serializeEntities(await listFeedback(req.scope, ctx.db, query));
    }
  );

  app.patch(
    "/v1/entities/:id",
    {
      schema: {
        tags: ["entities"],
        summary: "Update an entity (task or note)",
        params: EntityIdParams,
        body: UpdateInput
      }
    },
    async (req, reply) => {
      const { id } = EntityIdParams.parse(req.params);
      const existing = await get(req.scope, ctx.db, id);
      if (
        existing &&
        (existing.kind === "objective" ||
          existing.kind === "key_result" ||
          existing.kind === "okr_review")
      ) {
        return reply.code(400).send({
          error: "client_error",
          message: `use /v1/okr/* endpoints to update ${existing.kind} entities`
        });
      }
      const fields = UpdateInput.parse(req.body);
      const updated = await update(req.scope, ctx.db, id, fields, {
        actorTokenId: req.actorTokenId
      });
      if (
        ctx.embedding.isEnabled() &&
        (fields.body !== undefined || fields.bodyAppend !== undefined || fields.title !== undefined)
      ) {
        ctx.embedding.enqueue(updated.id, `${updated.title ?? ""}\n${updated.body}`);
      }
      return serializeEntity(updated);
    }
  );

  const DeleteEntityQuery = z.object({
    // ?purge=true permanently deletes an already-trashed entity; without it,
    // delete is a soft delete (moves the entity to the trash).
    purge: StrictBooleanQuery.optional()
  });

  app.delete(
    "/v1/entities/:id",
    {
      schema: {
        tags: ["entities"],
        summary: "Move an entity to the trash (soft delete); ?purge=true permanently deletes a trashed entity",
        params: EntityIdParams,
        querystring: DeleteEntityQuery
      }
    },
    async (req, reply) => {
      const { id } = EntityIdParams.parse(req.params);
      const query = DeleteEntityQuery.parse(req.query);
      const ok = query.purge ? await purge(req.scope, ctx.db, id) : await remove(req.scope, ctx.db, id);
      if (!ok) return reply.code(404).send({ error: "not_found" });
      return reply.code(204).send();
    }
  );

  app.post(
    "/v1/entities/:id/restore",
    {
      schema: {
        tags: ["entities"],
        summary: "Restore a trashed entity",
        params: EntityIdParams
      }
    },
    async (req, reply) => {
      const { id } = EntityIdParams.parse(req.params);
      const restored = await restore(req.scope, ctx.db, id);
      if (!restored) return reply.code(404).send({ error: "not_found" });
      return serializeEntity(restored);
    }
  );

  const TrashQuery = z.object({
    limit: z.coerce.number().int().positive().max(500).default(100)
  });

  app.get(
    "/v1/trash",
    {
      schema: {
        tags: ["entities"],
        summary: "List trashed entities, most recently deleted first",
        querystring: TrashQuery
      }
    },
    async (req) => {
      const query = TrashQuery.parse(req.query);
      return serializeEntities(await listTrash(req.scope, ctx.db, query.limit));
    }
  );

  app.post(
    "/v1/entities/:id/links",
    {
      schema: {
        tags: ["entities"],
        summary: "Link this entity to another (blocks / references / parent_of)",
        params: IdParams,
        body: LinkBody
      }
    },
    async (req) => {
      const { id } = IdParams.parse(req.params);
      const body = LinkBody.parse(req.body);
      return link(req.scope, ctx.db, { fromId: id, toId: body.toId, kind: body.kind });
    }
  );

  const GetLinksQuery = z.object({
    kind: z.enum(["blocks", "references", "parent_of"]).optional(),
    direction: z.enum(["outgoing", "incoming", "both"]).optional()
  });

  app.get(
    "/v1/entities/:id/links",
    {
      schema: {
        tags: ["entities"],
        summary: "Read typed graph edges for an entity (blocks / references / parent_of)",
        params: IdParams,
        querystring: GetLinksQuery
      }
    },
    async (req) => {
      const { id } = IdParams.parse(req.params);
      const query = GetLinksQuery.parse(req.query);
      const input = GetLinksInput.parse({ id, kind: query.kind, direction: query.direction ?? "both" });
      const links = await getLinks(req.scope, ctx.db, input);
      return links.map((l) => ({
        kind: l.kind,
        direction: l.direction,
        entity: serializeEntity(l.entity)
      }));
    }
  );

  const ListTagsQuery = z.object({
    projectId: Uuid.optional()
  });

  app.get(
    "/v1/tags",
    {
      schema: {
        tags: ["entities"],
        summary: "List distinct tags with counts across entities",
        querystring: ListTagsQuery
      }
    },
    async (req) => {
      const query = ListTagsQuery.parse(req.query);
      const input = ListTagsInput.parse({ projectId: query.projectId ?? null });
      return listTags(req.scope, ctx.db, input);
    }
  );

  // ----- auth (browser session cookie) -----

  const Password = z.string().min(PASSWORD_MIN_LENGTH).max(PASSWORD_MAX_LENGTH);

  // Password mode sends only `password`; once an account exists, `email` too.
  const LoginBody = z.object({
    email: z.string().max(320).optional(),
    password: z.string().min(1).max(500)
  });

  const SetupBody = z.object({
    email: z.string().trim().email().max(320),
    name: z.string().trim().max(100).optional(),
    password: Password,
    setupCode: z.string().max(500).optional()
  });

  const ProfileBody = z.object({ name: z.string().trim().min(1).max(100) });

  const InviteBody = z.object({
    role: z.enum(["member", "admin"]).default("member"),
    email: z.string().trim().email().max(320).optional()
  });
  const InviteLookupBody = z.object({ token: z.string().min(1).max(200) });
  const AcceptInviteBody = z.object({
    token: z.string().min(1).max(200),
    email: z.string().trim().email().max(320),
    name: z.string().trim().max(100).optional(),
    password: Password
  });
  const MemberParams = z.object({ userId: Uuid });
  const MemberRoleBody = z.object({ role: z.enum(["member", "admin"]) });

  const ChangePasswordBody = z.object({
    currentPassword: z.string().min(1).max(500),
    newPassword: Password
  });

  async function startSession(
    req: FastifyRequest,
    reply: FastifyReply,
    userId: string | null,
    // Sign-in runs before the gate has given the request a scope.
    scope: Scope = ctx.defaultScope
  ): Promise<Date> {
    const ua = (req.headers["user-agent"] as string | undefined) ?? null;
    const { plaintext, session } = await createSession(scope, ctx.db, { userAgent: ua, userId });
    reply.setCookie("botnote_session", plaintext, {
      httpOnly: true,
      secure: sessionCookieSecure(req.protocol),
      sameSite: "lax",
      path: "/",
      maxAge: 60 * 60 * 24 * 30 // 30 days
    });
    return session.expiresAt;
  }

  // A fixed delay on every refusal, so the cheap branches (unknown mode, no
  // password configured) take as long as the expensive ones.
  const refusalDelay = () => new Promise((r) => setTimeout(r, 300));

  app.get(
    "/v1/auth/status",
    {
      config: { rateLimit: { max: 60, timeWindow: "1 minute" } },
      schema: {
        tags: ["auth"],
        summary: "What the sign-in page should show: first-run setup or login."
      }
    },
    async () => {
      ctx.accounts.hasUsers = await hasUsers(ctx.db);
      return {
        setupRequired: !ctx.accounts.hasUsers,
        setupCodeRequired: !ctx.accounts.hasUsers && Boolean(process.env.BOTNOTE_PASSWORD),
        login: ctx.accounts.hasUsers ? "email" : process.env.BOTNOTE_PASSWORD ? "password" : "none"
      };
    }
  );

  app.post(
    "/v1/auth/setup",
    {
      config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
      schema: {
        tags: ["auth"],
        summary:
          "Create the first account, which owns the instance. Refused once an account exists. When BOTNOTE_PASSWORD is set it must be sent as setupCode.",
        body: SetupBody
      }
    },
    async (req, reply) => {
      const body = SetupBody.parse(req.body);
      if (process.env.BOTNOTE_PASSWORD && !verifyMasterPassword(body.setupCode ?? "")) {
        await refusalDelay();
        return reply.code(403).send({
          error: "invalid_setup_code",
          message: "The setup code is the BOTNOTE_PASSWORD this instance was started with."
        });
      }
      const account = await createOwner(ctx.defaultScope, ctx.db, body);
      ctx.accounts.hasUsers = true;
      const expiresAt = await startSession(req, reply, account.id);
      return { ok: true, expiresAt, user: account };
    }
  );

  app.post(
    "/v1/auth/login",
    {
      // Tight cap — this is the brute-force surface.
      config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
      schema: {
        tags: ["auth"],
        summary:
          "Sign in with email and password. Before the first account exists, the instance password alone. Sets httpOnly session cookie.",
        body: LoginBody
      }
    },
    async (req, reply) => {
      const { email, password } = LoginBody.parse(req.body);
      ctx.accounts.hasUsers = await hasUsers(ctx.db);
      if (ctx.accounts.hasUsers) {
        const user = email ? await authenticate(ctx.db, email, password) : null;
        if (!user) {
          await refusalDelay();
          return reply.code(401).send({ error: "invalid_credentials" });
        }
        const expiresAt = await startSession(req, reply, user.id);
        return { ok: true, expiresAt };
      }
      if (!verifyMasterPassword(password)) {
        await refusalDelay();
        return reply.code(401).send({ error: "invalid_password" });
      }
      const expiresAt = await startSession(req, reply, null);
      return { ok: true, expiresAt };
    }
  );

  app.post(
    "/v1/auth/password",
    {
      config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
      schema: {
        tags: ["auth"],
        summary: "Change your own password. Signs out your other browsers.",
        body: ChangePasswordBody
      }
    },
    async (req, reply) => {
      const body = ChangePasswordBody.parse(req.body);
      if (!req.userId) {
        return reply.code(403).send({
          error: "no_account",
          message: "Sign in to the web UI with your email to change a password."
        });
      }
      await changePassword(ctx.db, {
        userId: req.userId,
        currentPassword: body.currentPassword,
        newPassword: body.newPassword,
        keepSessionId: req.sessionId
      });
      return { ok: true };
    }
  );

  app.post(
    "/v1/auth/logout",
    {
      schema: {
        tags: ["auth"],
        summary: "Clear session cookie and revoke the server-side row."
      }
    },
    async (req, reply) => {
      const plaintext = req.cookies?.botnote_session;
      if (plaintext) await revokeSession(ctx.db, plaintext);
      reply.clearCookie("botnote_session", { path: "/" });
      return { ok: true };
    }
  );

  app.get(
    "/v1/auth/whoami",
    {
      schema: {
        tags: ["auth"],
        summary: "Confirm authentication state + how the caller got in."
      }
    },
    async (req) => {
      // If the request reached this handler, the auth gate already passed —
      // via cookie, bearer, trusted loopback, or because auth is disabled.
      const hasCookie = !!req.cookies?.botnote_session;
      // A bearer header the gate did not accept is not how the caller got in.
      const hasBearer = !!req.actorTokenId;
      const via = hasCookie
        ? "cookie"
        : hasBearer
          ? "bearer"
          : ctx.auth.required || ctx.accounts.hasUsers
            ? "trusted_origin"
            : "auth_disabled";
      // `user` is the person who presented a credential: the web UI reads a
      // null there as "not signed in". `identity` is who the request acts as,
      // which on a trusted connection without a credential is the owner.
      const userId = req.userId ?? (req.actorTokenId ? req.scope.userId : null);
      const [user, identity] = await Promise.all([
        userId ? getAccount(req.scope, ctx.db, userId) : null,
        callerIdentity(req.scope, ctx.db, req.actorTokenId)
      ]);
      return { authenticated: true, via, origin: requestOrigin(req, ctx.auth), user, identity };
    }
  );

  app.patch(
    "/v1/auth/profile",
    {
      config: { rateLimit: { max: 30, timeWindow: "1 hour" } },
      schema: { tags: ["auth"], summary: "Change your own display name.", body: ProfileBody }
    },
    async (req, reply) => {
      const body = ProfileBody.parse(req.body);
      if (!req.userId) {
        return reply.code(403).send({
          error: "no_account",
          message: "Sign in to the web UI with your email to change your profile."
        });
      }
      await updateProfile(ctx.db, req.userId, body);
      return { ok: true, user: await getAccount(req.scope, ctx.db, req.userId) };
    }
  );

  const AvatarBody = z.object({ image: z.string().min(1).max(400_000) });

  app.put(
    "/v1/auth/avatar",
    {
      config: { rateLimit: { max: 30, timeWindow: "1 hour" } },
      schema: {
        tags: ["auth"],
        summary: "Set your own profile picture from a base64 image data URL.",
        body: AvatarBody
      }
    },
    async (req, reply) => {
      const body = AvatarBody.parse(req.body);
      if (!req.userId) {
        return reply.code(403).send({
          error: "no_account",
          message: "Sign in to the web UI with your email to change your profile."
        });
      }
      await setAvatar(ctx.db, req.userId, body.image);
      return { ok: true, user: await getAccount(req.scope, ctx.db, req.userId) };
    }
  );

  app.delete(
    "/v1/auth/avatar",
    { schema: { tags: ["auth"], summary: "Remove your own profile picture." } },
    async (req, reply) => {
      if (!req.userId) return reply.code(403).send({ error: "no_account" });
      await clearAvatar(ctx.db, req.userId);
      return { ok: true, user: await getAccount(req.scope, ctx.db, req.userId) };
    }
  );

  app.get(
    "/v1/users/:id/avatar",
    { schema: { tags: ["members"], summary: "A member's profile picture.", params: IdParams } },
    async (req, reply) => {
      const { id } = IdParams.parse(req.params);
      const avatar = await getAvatar(req.scope, ctx.db, id);
      if (!avatar) return reply.code(404).send({ error: "not_found" });
      return reply
        .header("content-type", avatar.type)
        .header("x-content-type-options", "nosniff")
        .header("content-security-policy", "default-src 'none'")
        .header("cache-control", "private, max-age=31536000, immutable")
        .send(avatar.bytes);
    }
  );

  app.post(
    "/v1/auth/invite/lookup",
    {
      config: { rateLimit: { max: 20, timeWindow: "1 minute" } },
      schema: {
        tags: ["auth"],
        summary: "What an invite link grants, for the accept page.",
        body: InviteLookupBody
      }
    },
    async (req, reply) => {
      const { token } = InviteLookupBody.parse(req.body);
      const invite = await describeInvite(ctx.db, token);
      if (!invite) {
        await refusalDelay();
        return reply.code(404).send({ error: "invalid_invite" });
      }
      return invite;
    }
  );

  app.post(
    "/v1/auth/invite/accept",
    {
      config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
      schema: {
        tags: ["auth"],
        summary: "Join with an invite link: create your account and sign in.",
        body: AcceptInviteBody
      }
    },
    async (req, reply) => {
      const body = AcceptInviteBody.parse(req.body);
      const { workspaceId, ...account } = await acceptInvite(ctx.db, body);
      const expiresAt = await startSession(req, reply, account.id, scopeFor(workspaceId));
      return { ok: true, expiresAt, user: account };
    }
  );

  // ----- device authorization -----
  // A CLI without a token asks for one (start), a signed-in person approves
  // it in the browser, and the CLI collects the token (poll). Start and poll
  // carry no credential by design; the three user-code routes act only for a
  // browser session, never for a bearer token or a trusted loopback caller.

  // Printable, single-line text: these two values are shown on the approval
  // page so the person can judge the request. They never name the token.
  const DeviceLabel = (max: number) =>
    z
      .string()
      .trim()
      .min(1)
      .max(max)
      .regex(/^[^\p{Cc}\p{Cf}]+$/u, "must not contain control characters");
  const DeviceStartBody = z.object({ clientName: DeviceLabel(60), hostname: DeviceLabel(120) });
  const DeviceTokenBody = z.object({ deviceCode: z.string().min(1).max(200) });
  const DeviceCodeParams = z.object({ userCode: z.string().min(1).max(32) });
  // The approver names the token, under the rules of POST /v1/tokens. The
  // web UI trims there before sending; here a blank name must not pass.
  const DeviceApproveBody = z.object({ name: z.string().trim().pipe(CreateTokenInput.shape.name) });

  function publicBaseUrl(req: FastifyRequest): string {
    const configured = envValue(process.env.BOTNOTE_PUBLIC_URL);
    return (configured ?? `${req.protocol}://${req.host}`).replace(/\/+$/, "");
  }

  function sessionScope(req: FastifyRequest): Scope {
    if (!req.userId || !req.sessionId) {
      throw new DeviceAuthError(
        "session_required",
        403,
        "Sign in to the web UI to review this request. An API token cannot approve a new one."
      );
    }
    return req.scope;
  }

  app.post(
    "/v1/auth/device",
    {
      config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
      schema: {
        tags: ["auth"],
        summary:
          "Start a device authorization: returns a device code for the CLI and a user code to approve in the browser.",
        body: DeviceStartBody
      }
    },
    async (req, reply) => {
      const body = DeviceStartBody.parse(req.body);
      ctx.accounts.hasUsers = await hasUsers(ctx.db);
      if (!ctx.accounts.hasUsers) {
        return reply.code(400).send({
          error: "device_auth_unavailable",
          message:
            "This instance has no accounts, so there is nobody to approve a request. Use it without a token from its own machine, or paste a token from Settings -> API tokens."
        });
      }
      const started = await startDeviceAuthorization(ctx.db, {
        ...body,
        requesterIp: clientIp(req, ctx.auth)
      });
      const verificationUri = `${publicBaseUrl(req)}/device`;
      reply.header("cache-control", "no-store");
      return {
        ...started,
        verificationUri,
        verificationUriComplete: `${verificationUri}?code=${started.userCode}`
      };
    }
  );

  app.post(
    "/v1/auth/device/token",
    {
      config: { rateLimit: { max: 30, timeWindow: "1 minute" } },
      schema: {
        tags: ["auth"],
        summary:
          "Poll a device authorization. Answers the new API token once after approval; otherwise 400 with authorization_pending, slow_down, access_denied, expired_token or already_used.",
        body: DeviceTokenBody
      }
    },
    async (req, reply) => {
      const { deviceCode } = DeviceTokenBody.parse(req.body);
      const delivered = await pollDeviceAuthorization(ctx.db, deviceCode);
      reply.header("cache-control", "no-store");
      return delivered;
    }
  );

  app.get(
    "/v1/auth/device/:userCode",
    {
      config: { rateLimit: { max: 20, timeWindow: "1 minute" } },
      schema: {
        tags: ["auth"],
        summary: "Who is asking for a token: client, machine and address. Browser session only.",
        params: DeviceCodeParams
      }
    },
    async (req) => {
      const { userCode } = DeviceCodeParams.parse(req.params);
      return describeDeviceAuthorization(sessionScope(req), ctx.db, userCode);
    }
  );

  app.post(
    "/v1/auth/device/:userCode/approve",
    {
      config: { rateLimit: { max: 20, timeWindow: "1 minute" } },
      schema: {
        tags: ["auth"],
        summary:
          "Approve a device authorization and name the token it creates. Browser session only.",
        params: DeviceCodeParams,
        body: DeviceApproveBody
      }
    },
    async (req) => {
      const { userCode } = DeviceCodeParams.parse(req.params);
      const { name } = DeviceApproveBody.parse(req.body);
      return decideDeviceAuthorization(sessionScope(req), ctx.db, userCode, {
        status: "approved",
        tokenName: name
      });
    }
  );

  app.post(
    "/v1/auth/device/:userCode/deny",
    {
      config: { rateLimit: { max: 20, timeWindow: "1 minute" } },
      schema: {
        tags: ["auth"],
        summary: "Deny a device authorization. Browser session only.",
        params: DeviceCodeParams
      }
    },
    async (req) => {
      const { userCode } = DeviceCodeParams.parse(req.params);
      return decideDeviceAuthorization(sessionScope(req), ctx.db, userCode, { status: "denied" });
    }
  );

  // ----- members -----

  app.get(
    "/v1/members",
    { schema: { tags: ["members"], summary: "People in this workspace." } },
    async (req) => listMembers(req.scope, ctx.db)
  );

  app.patch(
    "/v1/members/:userId",
    {
      config: { rateLimit: { max: 30, timeWindow: "1 hour" } },
      schema: {
        tags: ["members"],
        summary: "Change a member's role (owner only).",
        params: MemberParams,
        body: MemberRoleBody
      }
    },
    async (req) => {
      const { userId } = MemberParams.parse(req.params);
      const { role } = MemberRoleBody.parse(req.body);
      await setMemberRole(req.scope, ctx.db, userId, role);
      return { ok: true };
    }
  );

  app.delete(
    "/v1/members/:userId",
    {
      config: { rateLimit: { max: 30, timeWindow: "1 hour" } },
      schema: {
        tags: ["members"],
        summary:
          "Remove a member. Their tokens stop working and their projects pass to the owner.",
        params: MemberParams
      }
    },
    async (req, reply) => {
      const { userId } = MemberParams.parse(req.params);
      await removeMember(req.scope, ctx.db, userId);
      return reply.code(204).send();
    }
  );

  const publicInvite = (i: Awaited<ReturnType<typeof listInvites>>[number]) => ({
    id: i.id,
    role: i.role,
    email: i.email,
    expiresAt: i.expiresAt,
    createdAt: i.createdAt
  });

  app.get(
    "/v1/invites",
    { schema: { tags: ["members"], summary: "Invite links that can still be used." } },
    async (req) => (await listInvites(req.scope, ctx.db)).map(publicInvite)
  );

  app.post(
    "/v1/invites",
    {
      config: { rateLimit: { max: 30, timeWindow: "1 hour" } },
      schema: {
        tags: ["members"],
        summary:
          "Create an invite link. The token is returned once; send the link by any channel.",
        body: InviteBody
      }
    },
    async (req) => {
      const body = InviteBody.parse(req.body ?? {});
      const { invite, token } = await createInvite(req.scope, ctx.db, body);
      return { ...publicInvite(invite), token };
    }
  );

  app.delete(
    "/v1/invites/:id",
    {
      config: { rateLimit: { max: 30, timeWindow: "1 hour" } },
      schema: { tags: ["members"], summary: "Revoke an invite link.", params: IdParams }
    },
    async (req, reply) => {
      const { id } = IdParams.parse(req.params);
      const ok = await revokeInvite(req.scope, ctx.db, id);
      if (!ok) return reply.code(404).send({ error: "not_found" });
      return reply.code(204).send();
    }
  );

  // ----- tokens -----

  app.get(
    "/v1/tokens",
    {
      schema: {
        tags: ["tokens"],
        summary: "List your API tokens and the apps you connected by signing in. An owner or admin also sees other members'."
      }
    },
    async (req) => (await listTokens(req.scope, ctx.db)).map(publicToken)
  );

  // Token write endpoints get a much tighter cap (30/hour per IP). These are
  // low-frequency operations — bumping them limits the blast radius if a token
  // leaks or someone hammers the create endpoint.
  app.post(
    "/v1/tokens",
    {
      config: { rateLimit: { max: 30, timeWindow: "1 hour" } },
      schema: {
        tags: ["tokens"],
        summary: "Create an API token for your own agents. The plaintext is returned once.",
        body: CreateTokenInput
      }
    },
    async (req) => {
      const body = CreateTokenInput.parse(req.body);
      const { token, plaintext } = await createToken(req.scope, ctx.db, body);
      return { ...publicToken(token), plaintext };
    }
  );

  app.delete(
    "/v1/tokens/:id",
    {
      config: { rateLimit: { max: 30, timeWindow: "1 hour" } },
      schema: { tags: ["tokens"], summary: "Revoke an API token, or disconnect a connected app", params: IdParams }
    },
    async (req, reply) => {
      const { id } = IdParams.parse(req.params);
      const ok = await revokeToken(req.scope, ctx.db, id);
      if (!ok) return reply.code(404).send({ error: "not_found" });
      return reply.code(204).send();
    }
  );

  // Raw stream for JSON Lines bodies: the importer reads them line by line,
  // so a dump larger than memory never gets buffered.
  app.addContentTypeParser("application/x-ndjson", (_req, payload, done) => done(null, payload));

  app.get(
    "/v1/export",
    {
      schema: {
        tags: ["transfer"],
        summary: "Stream the whole workspace as JSON Lines (header line, then one record per line)",
        querystring: ExportQuery
      }
    },
    async (req, reply) => {
      assertOwner(req.scope);
      const { vectors } = ExportQuery.parse(req.query);
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      return reply
        .type("application/x-ndjson")
        .header("content-disposition", `attachment; filename="botnote-export-${stamp}.jsonl"`)
        .send(Readable.from(exportWorkspace(req.scope, ctx.db, { includeVectors: vectors })));
    }
  );

  app.post(
    "/v1/import",
    {
      schema: {
        tags: ["transfer"],
        summary:
          "Import a JSON Lines dump (content-type application/x-ndjson). Idempotent: existing ids are skipped, conflicts are reported."
      }
    },
    async (req, reply) => {
      const body = req.body;
      if (!body || typeof (body as Readable).pipe !== "function") {
        return reply.code(415).send({ error: "send the dump with content-type: application/x-ndjson" });
      }
      const lines = createInterface({ input: body as Readable, crlfDelay: Infinity });
      const report = await importWorkspace(req.scope, ctx.db, lines);
      if (report.entitiesWithoutVector > 0 && ctx.embedding.isEnabled()) {
        await ctx.embedding.enqueueMissing();
      }
      return report;
    }
  );
}

import { z } from "zod";
import {
  ACTOR_KINDS,
  EDGE_KINDS,
  ENTITY_KINDS,
  FEEDBACK_CATEGORIES,
  PROJECT_STATUSES,
  PROJECT_VISIBILITIES,
  RECURRENCE_ANCHORS
} from "../db/schema.js";

/** Also accepts "comment", the pre-0.2.16 name for worklog entries, so older
 *  plugins and export files keep working against this daemon. */
export const EntityKindEnum = z.preprocess(
  (value) => (value === "comment" ? "worklog" : value),
  z.enum(ENTITY_KINDS)
);
export const ActorKindEnum = z.enum(ACTOR_KINDS);
export const EdgeKindEnum = z.enum(EDGE_KINDS);
export const ProjectStatusEnum = z.enum(PROJECT_STATUSES);

export const PriorityEnum = z.enum(["urgent", "high", "medium", "low", "none"]);
export const RecurrenceAnchorEnum = z.enum(RECURRENCE_ANCHORS);
export const RecurrenceFrequencyEnum = z.enum(["daily", "weekly", "monthly", "yearly"]);
export const WeekdayEnum = z.enum(["MO", "TU", "WE", "TH", "FR", "SA", "SU"]);
export const CanonicalTaskStatusEnum = z.enum([
  "open",
  "in_progress",
  "done",
  "rejected"
]);
export const TaskStatusEnum = z.preprocess(
  (value) => (value === "delayed" || value === "archived" ? "done" : value),
  CanonicalTaskStatusEnum
);

/** guid(), not uuid(): zod 4's uuid() also checks the RFC 9562 version and
 *  variant bits, which Postgres' uuid type does not. An id the database holds
 *  must not fail validation on its way in. */
export const Uuid = z.guid();

// Caps on what one request may ask the database and the embedding provider
// to chew on. Generous for real use, small enough that a single call cannot
// be made arbitrarily expensive.
export const MAX_SEARCH_QUERY_LENGTH = 1000;
export const MAX_TAGS = 50;
export const MAX_TAG_LENGTH = 100;
const TagList = z.array(z.string().max(MAX_TAG_LENGTH)).max(MAX_TAGS);
const TagFilter = z.array(z.string().min(1).max(MAX_TAG_LENGTH)).max(MAX_TAGS);

/** Internal write input — used by entities.write(). REST/MCP entry points
 *  validate against the kind-specific schemas below first. */
/**
 * A person to assign a task to: "me", "none", a member's user id, their
 * email, or their display name.
 */
export const AssigneeRef = z.string().trim().min(1).max(320);

export const WriteInput = z.object({
  kind: EntityKindEnum,
  projectId: Uuid.nullish(),
  title: z.string().max(500).nullish(),
  body: z.string().default(""),
  tags: TagList.default([]),
  status: z.string().default("open"),
  parentId: Uuid.nullish(),
  actorKind: ActorKindEnum.default("human"),
  /** Token that authenticated the write. Set by the transport from the
   *  request credential, never accepted from a request body. */
  actorTokenId: Uuid.nullish(),
  metadata: z.record(z.string(), z.unknown()).default({}),
  dueAt: z.coerce.date().nullish(),
  priority: PriorityEnum.default("none"),
  pinned: z.boolean().default(false),
  /** Explicit completion timestamp; only valid on a task written with status 'done'. */
  completedAt: z.coerce.date().nullish(),
  assignee: AssigneeRef.nullish(),
  idempotencyKey: z.string().min(1).max(200).nullish()
});
export type WriteInput = z.infer<typeof WriteInput>;

/** Request-derived attribution passed alongside kind-specific create inputs. */
export interface WriteAttribution {
  actorTokenId?: string | null;
}

/** Create a task. Title required, body optional, dueAt + priority + status
 *  apply natively. */
export const CreateTaskInput = z.object({
  projectId: Uuid.nullish(),
  title: z.string().min(1).max(500),
  body: z.string().default(""),
  tags: TagList.default([]),
  status: TaskStatusEnum.default("open"),
  parentId: Uuid.nullish(),
  actorKind: ActorKindEnum.default("human"),
  metadata: z.record(z.string(), z.unknown()).default({}),
  dueAt: z.coerce.date().nullish(),
  priority: PriorityEnum.default("none"),
  /** Backdated completion timestamp; only valid together with status 'done'. */
  completedAt: z.coerce.date().nullish(),
  /** Defaults to the person creating the task. */
  assignee: AssigneeRef.nullish(),
  idempotencyKey: z.string().min(1).max(200).nullish()
});
export type CreateTaskInput = z.infer<typeof CreateTaskInput>;

/** Capture a note. Title is optional (body's first line acts as label).
 *  Status / due / priority don't apply. parentId links a note to a task. */
export const CreateNoteInput = z.object({
  projectId: Uuid.nullish(),
  title: z.string().max(500).nullish(),
  body: z.string().default(""),
  tags: TagList.default([]),
  parentId: Uuid.nullish(),
  actorKind: ActorKindEnum.default("human"),
  metadata: z.record(z.string(), z.unknown()).default({}),
  pinned: z.boolean().default(false),
  /** Id (or unambiguous prefix) of an existing entity this note replaces.
   *  A 'supersedes' edge is created and the old entity is downweighted in search. */
  supersedes: z.string().min(4).max(64).nullish(),
  idempotencyKey: z.string().min(1).max(200).nullish()
});
export type CreateNoteInput = z.infer<typeof CreateNoteInput>;

/** Append a worklog entry to a task or note. Entries are append-only: they
 *  cannot be updated afterwards, only added or deleted. */
export const CreateWorklogEntryInput = z.object({
  body: z.string().min(1),
  actorKind: ActorKindEnum.default("human"),
  metadata: z.record(z.string(), z.unknown()).default({}),
  /** The writer cannot continue without a choice from the person it acts for. */
  needsDecision: z.boolean().default(false),
  idempotencyKey: z.string().min(1).max(200).nullish()
});
export type CreateWorklogEntryInput = z.infer<typeof CreateWorklogEntryInput>;

/** The latest coding-agent session activity on a task, captured mechanically
 *  by a client hook. One per task: each write replaces the previous one. */
export const SessionSnapshotInput = z.object({
  sessionId: z.string().min(1).max(200),
  client: z.string().min(1).max(50).default("unknown"),
  summary: z.string().max(2000).default(""),
  changedFiles: z.string().max(4000).default(""),
  cwd: z.string().max(1000).nullish(),
  at: z.coerce.date().optional(),
  actorKind: ActorKindEnum.default("system"),
  idempotencyKey: z.string().min(1).max(200).nullish()
});
export type SessionSnapshotInput = z.infer<typeof SessionSnapshotInput>;

export const FeedbackCategoryEnum = z.enum(FEEDBACK_CATEGORIES);

/** Product feedback about botnote itself, filed by agents (or humans) while
 *  using it: bugs hit, missing features, workflow friction, improvement ideas. */
export const CreateFeedbackInput = z.object({
  category: FeedbackCategoryEnum,
  title: z.string().min(1).max(500),
  body: z.string().default(""),
  /** Project the reporter was working in when the issue surfaced (context, optional). */
  projectId: Uuid.nullish(),
  /** Tool or surface involved, e.g. "search", "opening_brief", "web-ui". */
  tool: z.string().max(100).nullish(),
  actorKind: ActorKindEnum.default("agent"),
  metadata: z.record(z.string(), z.unknown()).default({}),
  idempotencyKey: z.string().min(1).max(200).nullish()
});
export type CreateFeedbackInput = z.infer<typeof CreateFeedbackInput>;

export const ListFeedbackInput = z.object({
  category: FeedbackCategoryEnum.nullish(),
  status: CanonicalTaskStatusEnum.nullish(),
  limit: z.number().int().min(1).max(100).default(20)
});
export type ListFeedbackInput = z.infer<typeof ListFeedbackInput>;

export const GetByKeyInput = z.object({
  projectKey: z.string().regex(/^[A-Z][A-Z0-9_]*$/),
  sequenceId: z.number().int().positive()
});
export type GetByKeyInput = z.infer<typeof GetByKeyInput>;

export const UpdateInput = z
  .object({
    projectId: Uuid.nullable().optional(),
    title: z.string().max(500).nullable().optional(),
    body: z.string().optional(),
    bodyAppend: z.string().optional(),
    tags: TagList.optional(),
    status: TaskStatusEnum.optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
    parentId: Uuid.nullable().optional(),
    dueAt: z.coerce.date().nullable().optional(),
    priority: PriorityEnum.optional(),
    pinned: z.boolean().optional(),
    /** Override the completion timestamp of a done task; null clears it. */
    completedAt: z.coerce.date().nullable().optional(),
    /** Tasks only. null or "none" unassigns. */
    assignee: AssigneeRef.nullable().optional(),
    recurrenceScope: z.enum(["this", "future"]).optional()
  })
  .refine((v) => !(v.body !== undefined && v.bodyAppend !== undefined), {
    message: "body and bodyAppend are mutually exclusive"
  });
export type UpdateInput = z.infer<typeof UpdateInput>;

const PositiveInterval = z.number().int().min(1).max(999);

const RecurrenceFields = z.object({
  rrule: z.string().min(1).max(1000).optional(),
  preset: RecurrenceFrequencyEnum.optional(),
  interval: PositiveInterval.default(1),
  byWeekday: z.array(WeekdayEnum).optional(),
  byMonthDay: z.array(z.number().int().min(1).max(31)).optional(),
  bySetPos: z.number().int().min(-5).max(5).optional(),
  byMonth: z.array(z.number().int().min(1).max(12)).optional(),
  until: z.coerce.date().nullable().optional(),
  count: z.number().int().min(1).max(10000).nullable().optional(),
  dtstart: z.coerce.date().optional(),
  timezone: z.string().min(1).max(80).optional(),
  allDay: z.boolean().default(true),
  anchor: RecurrenceAnchorEnum.default("scheduled")
});

export const RecurrenceInput = RecurrenceFields
  .refine((value) => value.rrule || value.preset, {
    message: "Provide either rrule or preset"
  })
  .refine((value) => !(value.until && value.count), {
    message: "Use either until or count, not both"
});
export type RecurrenceInput = z.infer<typeof RecurrenceInput>;

export const UpdateRecurrenceInput = RecurrenceFields.partial().extend({
  enabled: z.boolean().optional()
});
export type UpdateRecurrenceInput = z.infer<typeof UpdateRecurrenceInput>;

export const StopRecurrenceInput = z.object({
  reason: z.string().max(500).optional()
});
export type StopRecurrenceInput = z.infer<typeof StopRecurrenceInput>;

/** Fork a recurrence series at its current occurrence: freeze the old rule and
 *  apply a new cadence going forward. No dtstart — the fork point is derived
 *  from the current occurrence. allDay/timezone/anchor inherit the old rule when
 *  omitted. */
export const SplitRecurrenceInput = z
  .object({
    rrule: z.string().min(1).max(1000).optional(),
    preset: RecurrenceFrequencyEnum.optional(),
    interval: PositiveInterval.default(1),
    byWeekday: z.array(WeekdayEnum).optional(),
    byMonthDay: z.array(z.number().int().min(1).max(31)).optional(),
    bySetPos: z.number().int().min(-5).max(5).optional(),
    byMonth: z.array(z.number().int().min(1).max(12)).optional(),
    until: z.coerce.date().nullable().optional(),
    count: z.number().int().min(1).max(10000).nullable().optional(),
    timezone: z.string().min(1).max(80).optional(),
    allDay: z.boolean().optional(),
    anchor: RecurrenceAnchorEnum.optional()
  })
  .refine((value) => value.rrule || value.preset, {
    message: "Provide either rrule or preset"
  })
  .refine((value) => !(value.until && value.count), {
    message: "Use either until or count, not both"
  });
export type SplitRecurrenceInput = z.infer<typeof SplitRecurrenceInput>;

export const SkipOccurrenceInput = z.object({
  reason: z.string().max(500).optional(),
  actorKind: ActorKindEnum.default("human")
});
export type SkipOccurrenceInput = z.infer<typeof SkipOccurrenceInput>;

export const SearchInput = z.object({
  query: z.string().min(1).max(MAX_SEARCH_QUERY_LENGTH),
  projectId: Uuid.nullish(),
  kind: EntityKindEnum.nullish(),
  limit: z.number().int().min(1).max(100).default(10)
});
export type SearchInput = z.infer<typeof SearchInput>;

export const RecentInput = z.object({
  projectId: Uuid.nullish(),
  since: z.coerce.date().nullish(),
  kinds: z.array(EntityKindEnum).nullish(),
  /** Entities carrying every one of these tags. */
  tags: TagFilter.nullish(),
  /** false keeps only entities filed under no parent; true only those with one. */
  hasParent: z.boolean().nullish(),
  limit: z.number().int().min(1).max(100).default(20),
  offset: z.number().int().min(0).max(100000).optional()
});
export type RecentInput = z.infer<typeof RecentInput>;

export const STATS_GROUPS = ["project", "kind", "status", "tag", "month"] as const;

export const StatsInput = z.object({
  /** A project, explicit null for entities outside any project, or absent for every non-archived project. */
  projectId: Uuid.nullish(),
  kinds: z.array(EntityKindEnum).nullish(),
  /** Entities carrying every one of these tags. */
  tags: TagFilter.nullish(),
  hasParent: z.boolean().nullish(),
  /** createdAt at or after this instant. */
  since: z.coerce.date().nullish(),
  /** createdAt before this instant. */
  until: z.coerce.date().nullish(),
  status: TaskStatusEnum.nullish(),
  groupBy: z.enum(STATS_GROUPS).nullish(),
  /** Most groups to return, largest first. */
  limit: z.number().int().min(1).max(500).default(100)
});
export type StatsInput = z.infer<typeof StatsInput>;

export const TasksRangeInput = z.object({
  from: z.coerce.date().nullish(),
  to: z.coerce.date().nullish(),
  projectIds: z.array(Uuid).nullish(),
  includeBacklog: z.boolean().default(true),
  includeDone: z.boolean().default(false),
  includeVirtualRecurrences: z.boolean().default(false),
  /** "mine" is the caller's tasks plus unassigned ones; omit for everyone's. */
  assignee: z.union([z.literal("mine"), z.literal("unassigned"), AssigneeRef]).nullish()
});
export type TasksRangeInput = z.infer<typeof TasksRangeInput>;

export const LinkInput = z.object({
  fromId: Uuid,
  toId: Uuid,
  kind: EdgeKindEnum
});
export type LinkInput = z.infer<typeof LinkInput>;

export const OpeningBriefInput = z.object({
  projectId: Uuid.nullish(),
  recentLimit: z.number().int().min(1).max(50).default(10)
});
export type OpeningBriefInput = z.infer<typeof OpeningBriefInput>;

const HexColor = z
  .string()
  .regex(/^#[0-9a-fA-F]{6}$/, "color must be a 6-digit hex color, e.g. #5e6ad2");

const IconName = z
  .string()
  .min(1)
  .max(40)
  .regex(/^[a-z0-9_-]+$/, "icon must be a lowercase identifier");

export const ProjectVisibilityEnum = z.enum(PROJECT_VISIBILITIES);

export const CreateProjectInput = z
  .object({
    key: z
      .string()
      .min(1)
      .max(20)
      .regex(/^[A-Z][A-Z0-9_]*$/),
    name: z.string().min(1).max(200),
    status: ProjectStatusEnum.default("active"),
    color: HexColor.default("#5e6ad2"),
    icon: IconName.default("circle"),
    description: z.string().max(300).default(""),
    visibility: ProjectVisibilityEnum.optional()
  })
  .strict();
export type CreateProjectInput = z.infer<typeof CreateProjectInput>;

export const UpdateProjectInput = z
  .object({
    name: z.string().min(1).max(200).optional(),
    status: ProjectStatusEnum.optional(),
    color: HexColor.optional(),
    icon: IconName.optional(),
    description: z.string().max(300).optional(),
    visibility: ProjectVisibilityEnum.optional()
  })
  .strict();
export type UpdateProjectInput = z.infer<typeof UpdateProjectInput>;

export const ListProjectsInput = z.object({
  includeArchived: z.boolean().default(false)
});
export type ListProjectsInput = z.infer<typeof ListProjectsInput>;

export const CreateTokenInput = z.object({
  name: z.string().min(1).max(200)
});
export type CreateTokenInput = z.infer<typeof CreateTokenInput>;

export const EmbeddingProviderEnum = z.enum(["openai", "openai_compatible"]);
export type EmbeddingProvider = z.infer<typeof EmbeddingProviderEnum>;

export const UpdateEmbeddingSettingsInput = z.object({
  enabled: z.boolean().optional(),
  provider: EmbeddingProviderEnum.optional(),
  model: z.string().min(1).max(200).optional(),
  baseUrl: z
    .string()
    .max(2000)
    .url()
    .refine((value) => /^https?:\/\//i.test(value.trim()), "baseUrl must start with http:// or https://")
    .nullable()
    .optional(),
  apiKey: z.string().max(1000).nullable().optional()
});
export type UpdateEmbeddingSettingsInput = z.infer<typeof UpdateEmbeddingSettingsInput>;

/**
 * Languages an instance can ask agents to write content in. A fixed list, not
 * free text: the name is placed in agent instructions.
 */
export const CONTENT_LANGUAGES = {
  en: "English",
  "zh-Hans": "Simplified Chinese",
  "zh-Hant": "Traditional Chinese",
  ja: "Japanese",
  ko: "Korean",
  es: "Spanish",
  fr: "French",
  de: "German",
  pt: "Portuguese"
} as const;
export type ContentLanguage = keyof typeof CONTENT_LANGUAGES;
export const ContentLanguageEnum = z.enum(
  Object.keys(CONTENT_LANGUAGES) as [ContentLanguage, ...ContentLanguage[]]
);

export const UpdateWorkspaceSettingsInput = z.object({
  timezone: z.string().min(1).max(80).optional(),
  contentLanguage: ContentLanguageEnum.nullable().optional()
});
export type UpdateWorkspaceSettingsInput = z.infer<typeof UpdateWorkspaceSettingsInput>;

export const EmbeddingBackfillInput = z.object({
  limit: z.number().int().min(1).max(100000).optional()
});
export type EmbeddingBackfillInput = z.infer<typeof EmbeddingBackfillInput>;

export const ListTagsInput = z.object({
  projectId: Uuid.nullish()
});
export type ListTagsInput = z.infer<typeof ListTagsInput>;

export const GetLinksInput = z.object({
  id: Uuid,
  kind: z.enum(EDGE_KINDS).nullish(),
  direction: z.enum(["outgoing", "incoming", "both"]).default("both")
});
export type GetLinksInput = z.infer<typeof GetLinksInput>;

export const QuarterString = z
  .string()
  .regex(/^\d{4}Q[1-4]$/, "quarter must look like 2026Q4");
export const MonthString = z
  .string()
  .regex(/^\d{4}-(0[1-9]|1[0-2])$/, "month must look like 2026-10");
export const IsoWeekString = z
  .string()
  .regex(/^\d{4}-W(0[1-9]|[1-4]\d|5[0-3])$/, "week must look like 2026-W44");
export const OkrScore = z.number().min(0).max(1);
export const OkrReviewTypeEnum = z.enum(["weekly", "monthly"]);
export const OkrTier = z.string().trim().min(1).max(40);

/** A quarterly objective for one project. Objectives stay fixed for the
 *  quarter; the tier ranks projects against each other (P0 before Side 1). */
export const CreateObjectiveInput = z.object({
  projectId: Uuid,
  quarter: QuarterString,
  title: z.string().min(1).max(500),
  body: z.string().default(""),
  tier: OkrTier,
  /** Lower ranks first. Derived from the tier label (P0 → 0, Side 1 → 11) when omitted. */
  tierRank: z.number().int().min(0).max(999).nullish(),
  ownerId: Uuid.nullish(),
  tags: TagList.default([]),
  actorKind: ActorKindEnum.default("human"),
  idempotencyKey: z.string().min(1).max(200).nullish()
});
export type CreateObjectiveInput = z.infer<typeof CreateObjectiveInput>;

export const UpdateObjectiveInput = z.object({
  title: z.string().min(1).max(500).optional(),
  body: z.string().optional(),
  tier: OkrTier.optional(),
  tierRank: z.number().int().min(0).max(999).nullable().optional(),
  ownerId: Uuid.nullable().optional(),
  status: CanonicalTaskStatusEnum.optional(),
  /** Why the objective changed. Recorded in the change log. */
  reason: z.string().trim().min(1).max(2000).optional(),
  actorKind: ActorKindEnum.default("human")
});
export type UpdateObjectiveInput = z.infer<typeof UpdateObjectiveInput>;

/** A key result under an objective, planned for one month of its quarter. */
export const CreateKeyResultInput = z.object({
  objectiveId: z.string().min(1).max(64),
  title: z.string().min(1).max(500),
  body: z.string().default(""),
  month: MonthString,
  dueAt: z.coerce.date().nullish(),
  score: OkrScore.nullish(),
  tags: TagList.default([]),
  actorKind: ActorKindEnum.default("human"),
  idempotencyKey: z.string().min(1).max(200).nullish()
});
export type CreateKeyResultInput = z.infer<typeof CreateKeyResultInput>;

/** Edit a key result. A reason (new information, not a new idea) is required
 *  whenever the plan itself changes: title, body, month or due date. */
export const UpdateKeyResultInput = z.object({
  title: z.string().min(1).max(500).optional(),
  body: z.string().optional(),
  month: MonthString.optional(),
  dueAt: z.coerce.date().nullable().optional(),
  status: CanonicalTaskStatusEnum.optional(),
  reason: z.string().trim().min(1).max(2000).optional(),
  actorKind: ActorKindEnum.default("human")
});
export type UpdateKeyResultInput = z.infer<typeof UpdateKeyResultInput>;

/** Score a key result from 0 to 1; about 0.7 means on target. */
export const ScoreKeyResultInput = z.object({
  score: OkrScore.nullable(),
  note: z.string().trim().max(2000).optional(),
  actorKind: ActorKindEnum.default("human")
});
export type ScoreKeyResultInput = z.infer<typeof ScoreKeyResultInput>;

export const GetOkrInput = z.object({
  /** Defaults to the current quarter in the workspace timezone. */
  quarter: QuarterString.optional(),
  projectId: Uuid.nullish(),
  /** Include done and rejected objectives and key results. */
  includeClosed: z.boolean().default(true)
});
export type GetOkrInput = z.infer<typeof GetOkrInput>;

export const OkrTopItem = z.object({
  title: z.string().trim().min(1).max(500),
  /** Tasks or notes this item is about (UUID or unique prefix). */
  refIds: z.array(z.string().min(4).max(64)).max(20).default([])
});
export type OkrTopItem = z.infer<typeof OkrTopItem>;

/** Record a weekly review (with that week's Top 5) or a monthly check.
 *  There is one review per type and period; recording again replaces it. */
export const RecordReviewInput = z
  .object({
    type: OkrReviewTypeEnum,
    /** 2026-W44 for a weekly review, 2026-11 for a monthly check. */
    period: z.string().min(1).max(20),
    body: z.string().default(""),
    top5: z.array(OkrTopItem).max(5).default([]),
    actorKind: ActorKindEnum.default("human"),
    idempotencyKey: z.string().min(1).max(200).nullish()
  })
  .superRefine((value, ctx) => {
    const format = value.type === "weekly" ? IsoWeekString : MonthString;
    const parsed = format.safeParse(value.period);
    if (!parsed.success) {
      ctx.addIssue({
        code: "custom",
        path: ["period"],
        message: parsed.error.issues[0]?.message ?? "invalid period"
      });
    }
  });
export type RecordReviewInput = z.infer<typeof RecordReviewInput>;

export const ListReviewsInput = z.object({
  quarter: QuarterString.optional(),
  type: OkrReviewTypeEnum.optional(),
  limit: z.number().int().min(1).max(100).default(20)
});
export type ListReviewsInput = z.infer<typeof ListReviewsInput>;

export type EntityKind =
  | "task"
  | "note"
  | "worklog"
  | "feedback"
  | "objective"
  | "key_result"
  | "okr_review";
export const ENTITY_KINDS: EntityKind[] = [
  "task",
  "note",
  "worklog",
  "feedback",
  "objective",
  "key_result",
  "okr_review"
];

export type FeedbackCategory = "bug" | "feature" | "friction" | "idea";
export const FEEDBACK_CATEGORIES: FeedbackCategory[] = ["bug", "feature", "friction", "idea"];

// Kinds the UI offers in QuickCreate. Worklog entries are created from a task's
// drawer / by agents via MCP, not from the global quick-create.
export const CREATABLE_KINDS: EntityKind[] = ["task", "note"];

export type ActorKind = "human" | "agent" | "system";
export const ACTOR_KINDS: ActorKind[] = ["human", "agent", "system"];

export type EdgeKind = "blocks" | "references" | "parent_of" | "supersedes";
export type ProjectStatus = "planned" | "active" | "watching" | "paused" | "archived";
export const PROJECT_STATUSES: ProjectStatus[] = [
  "planned",
  "active",
  "watching",
  "paused",
  "archived"
];

export interface Project {
  id: string;
  key: string;
  name: string;
  status: ProjectStatus;
  color: string;
  icon: string;
  /** One line saying what the project is; agents match work to it. */
  description: string;
  /** null on an instance that has no accounts yet. */
  ownerUserId: string | null;
  visibility: ProjectVisibility;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export type ProjectVisibility = "private" | "shared";

export type Priority = "urgent" | "high" | "medium" | "low" | "none";
export const PRIORITY_LEVELS: Priority[] = ["urgent", "high", "medium", "low", "none"];

export interface ActorInfo {
  kind: string;
  label: string;
  user?: string;
  token?: string;
}

export interface Entity {
  id: string;
  projectId: string | null;
  kind: EntityKind;
  title: string | null;
  body: string;
  tags: string[];
  status: string;
  actorId: string | null;
  actorKind: ActorKind;
  actorTokenId?: string | null;
  /** Resolved author: label is the person's name; without accounts the API
   *  token's name, else actorKind. `token` is the token the write came through. */
  actor?: ActorInfo;
  /** The person behind the write. null before the instance had accounts. */
  authorUserId?: string | null;
  /** Tasks only: whose task it is. */
  assigneeUserId?: string | null;
  assignee?: { id: string; name: string; me: boolean } | null;
  idempotencyKey: string | null;
  parentId: string | null;
  metadata: Record<string, unknown>;
  dueAt: string | null;
  priority: Priority;
  sequenceId: number | null;
  pinned: boolean;
  completedAt: string | null;
  lastAccessedAt: string | null;
  accessCount: number;
  deletedAt: string | null;
  createdAt: string;
  updatedAt: string;
  /** Present on tasks from /v1/tasks/range: unfinished tasks that block this one. */
  blockedBy?: Blocker[];
  /** Present on tasks from list endpoints: the entity this task hangs under. */
  parent?: EntityRef | null;
  /** Present on tasks from list endpoints; null when the task has no sub-tasks. */
  subtasks?: SubtaskCounts | null;
  /** Present on OKR reviews: resolved `refIds` pointers (`KEY-SEQ`, title, status). */
  refs?: Record<string, EntityRef>;
}

/** Content of an entity as it was BEFORE update number `revision`. */
export interface EntityRevision {
  id: string;
  entityId: string;
  revision: number;
  title: string | null;
  body: string;
  tags: string[];
  priority: Priority;
  status: string;
  actorKind: ActorKind;
  actorTokenId: string | null;
  /** Who made the update that replaced this snapshot. */
  actor?: ActorInfo;
  createdAt: string;
}

/** A compact pointer to another entity: KEY-SEQ (or kind/uuid-prefix) plus a display title. */
export interface EntityRef {
  id: string;
  ref: string;
  title: string;
  status: string | null;
}

export type Blocker = EntityRef;

/** Closed means done or rejected. */
export interface SubtaskCounts {
  total: number;
  closed: number;
  inProgress: number;
}

export interface VirtualOccurrence {
  virtual: true;
  id: string;
  ruleId: string;
  seriesId: string;
  occurrenceAt: string;
  dueAt: string;
  title: string | null;
  projectId: string | null;
  priority: string;
  allDay: boolean;
  timezone: string;
  rrule: string;
}

export interface TasksRangeInput {
  from?: string | null;
  to?: string | null;
  projectIds?: string[] | null;
  includeBacklog?: boolean;
  includeDone?: boolean;
  includeVirtualRecurrences?: boolean;
  /** A member's id, or "none" for unassigned. Omitted: everyone's. */
  assignee?: string;
}

export interface TasksRangeResult {
  scheduled: Entity[];
  overdue: Entity[];
  backlog: Entity[];
  virtualOccurrences: VirtualOccurrence[];
}

export type RecurrencePreset = "daily" | "weekly" | "monthly" | "yearly";
export type RecurrenceAnchor = "scheduled" | "completion";
export type RecurrenceWeekday = "MO" | "TU" | "WE" | "TH" | "FR" | "SA" | "SU";

export interface RecurrenceInput {
  rrule?: string;
  preset?: RecurrencePreset;
  interval?: number;
  byWeekday?: RecurrenceWeekday[];
  byMonthDay?: number[];
  bySetPos?: number;
  byMonth?: number[];
  until?: string | null;
  count?: number | null;
  dtstart?: string;
  timezone?: string;
  allDay?: boolean;
  anchor?: RecurrenceAnchor;
}

// Split forks at the current occurrence; the fork point is derived server-side,
// so there is no dtstart.
export type SplitRecurrenceInput = Omit<RecurrenceInput, "dtstart">;

export interface RecurrenceRule {
  id: string;
  seriesId: string;
  currentOccurrenceId: string | null;
  enabled: boolean;
  rrule: string;
  dtstart: string;
  timezone: string;
  allDay: boolean;
  anchor: RecurrenceAnchor;
  maxInstancesAhead: number;
  generatedCount: number;
  lastOccurrenceAt: string | null;
  nextOccurrenceAt: string | null;
  endedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RecurrenceDetails {
  rule: RecurrenceRule;
  currentOccurrence: Entity | null;
}

export interface SkipOccurrenceResult {
  skipped: Entity;
  next: Entity | null;
  rule: RecurrenceRule;
}

export interface SearchHit {
  entity: Entity;
  score: number;
  components: {
    keyMatch?: number;
    bm25?: number;
    cosine?: number;
    timeDecay?: number;
    accessBoost?: number;
  };
  superseded?: boolean;
}

export interface SearchResponse {
  hits: SearchHit[];
  embeddingUsed: boolean;
}

export type EmbeddingProvider = "openai" | "local" | "openai_compatible";
export type EmbeddingModelStatus = "idle" | "installing" | "loading" | "ready" | "failed";
export type EmbeddingApiKeySource = "settings" | "environment" | "injected" | null;
export type EmbeddingStatusReason =
  | "ready"
  | "disabled"
  | "missing_api_key"
  | "missing_base_url"
  | "blocked_base_url"
  | "invalid_model"
  | "injected"
  | "not_loaded";

export interface EmbeddingSettings {
  enabled: boolean;
  effectiveEnabled: boolean;
  provider: EmbeddingProvider;
  model: string;
  baseUrl: string | null;
  dimensions: number;
  apiKeyConfigured: boolean;
  settingsApiKeyConfigured: boolean;
  apiKeySource: EmbeddingApiKeySource;
  apiKeyPreview: string | null;
  statusReason: EmbeddingStatusReason;
  /** The built-in model's download/load state; null for an HTTP provider. */
  modelStatus: EmbeddingModelStatus | null;
  pendingCount: number;
  totalCount: number;
  embeddedCount: number;
  missingCount: number;
  updatedAt: string;
}

export interface UpdateEmbeddingSettingsInput {
  enabled?: boolean;
  provider?: EmbeddingProvider;
  model?: string;
  baseUrl?: string | null;
  apiKey?: string | null;
}

export interface EmbeddingBackfillResponse {
  enqueued: number;
  pendingCount: number;
  settings: EmbeddingSettings;
}

export interface EmbeddingReindexResponse {
  cleared: number;
  enqueued: number;
  pendingCount: number;
  settings: EmbeddingSettings;
}

export interface OpeningBriefResponse {
  project: Project | null;
  pinnedNotes: Entity[];
  openTasks: Entity[];
  recent: Entity[];
  generatedAt: string;
  markdown: string;
}

export interface CreateTaskInput {
  projectId?: string | null;
  title: string;
  body?: string;
  tags?: string[];
  status?: string;
  parentId?: string | null;
  actorKind?: ActorKind;
  metadata?: Record<string, unknown>;
  dueAt?: string | null;
  priority?: Priority;
  idempotencyKey?: string | null;
}

export interface CreateNoteInput {
  projectId?: string | null;
  title?: string | null;
  body?: string;
  tags?: string[];
  parentId?: string | null;
  actorKind?: ActorKind;
  metadata?: Record<string, unknown>;
  pinned?: boolean;
  /** Existing note this one replaces (downweighted in search). */
  supersedes?: string | null;
  idempotencyKey?: string | null;
}

export interface CreateWorklogEntryInput {
  body: string;
  actorKind?: ActorKind;
  idempotencyKey?: string | null;
}

/** Convenience: the union the QuickCreate modal builds, with `kind` to route
 *  to /v1/tasks or /v1/notes. The client helper splits it for you. */
export type WriteEntityInput =
  | ({ kind: "task" } & CreateTaskInput)
  | ({ kind: "note" } & CreateNoteInput);

export interface UpdateEntityInput {
  title?: string | null;
  body?: string;
  tags?: string[];
  status?: string;
  metadata?: Record<string, unknown>;
  parentId?: string | null;
  dueAt?: string | null;
  priority?: Priority;
  pinned?: boolean;
  completedAt?: string | null;
  /** "me", "none", or a member's user id, email or name. */
  assignee?: string;
  recurrenceScope?: "this" | "future";
}

export interface CreateProjectInput {
  key: string;
  name: string;
  status?: ProjectStatus;
  color?: string;
  icon?: string;
  description?: string;
  visibility?: ProjectVisibility;
}

export interface UpdateProjectInput {
  name?: string;
  status?: ProjectStatus;
  color?: string;
  icon?: string;
  description?: string;
  visibility?: ProjectVisibility;
}

export interface Token {
  id: string;
  name: string;
  /** 'oauth' is an app connected by signing in: it has no secret to show. */
  kind: "api" | "oauth";
  prefix: string;
  /** Always null in a list: a token is shown once, when it is created. */
  plaintext: string | null;
  userId: string | null;
  lastUsedAt: string | null;
  createdAt: string;
}

export interface CreatedToken extends Token {
  /** Returned once, when the token is created. */
  plaintext: string;
}

export interface RecentInput {
  projectId?: string | null;
  since?: string | null;
  kinds?: EntityKind[] | null;
  limit?: number;
}

export type FeedbackStatus = "open" | "in_progress" | "done" | "rejected";

export interface ListFeedbackInput {
  category?: FeedbackCategory | null;
  status?: FeedbackStatus | null;
  limit?: number;
}

export interface SearchInput {
  query: string;
  projectId?: string | null;
  kind?: EntityKind | null;
  limit?: number;
}

export interface WorkspaceSettings {
  timezone: string;
  /** False while the instance still runs on the default nobody chose. */
  timezoneSet?: boolean;
  /** Language code agents write content in; null leaves it to the agent. */
  contentLanguage: string | null;
  updatedAt: string;
}

export interface SetupStatus {
  agentSeenAt: string | null;
  /** How the daemon knows: an MCP call, a used API token, or something stored by an agent. */
  via: "mcp" | "token" | "write" | null;
}

export interface UpdateWorkspaceSettingsInput {
  timezone?: string;
  contentLanguage?: string | null;
}

export type OkrStatus = "open" | "in_progress" | "done" | "rejected";
export const OKR_STATUSES: OkrStatus[] = ["open", "in_progress", "done", "rejected"];
export type ReviewType = "weekly" | "monthly";
export type OutcomeStatus = "hit" | "partial" | "missed";

export type KeyResult = Entity & {
  key: string | null;
  month: string;
  /** Whole percentage 0-100, or null when unscored. */
  score: number | null;
  refs?: EntityRef[];
};

export type Objective = Entity & {
  key: string | null;
  quarter: string;
  tier: string;
  tierRank: number;
  ownerId: string | null;
  project: { id: string; key: string; name: string } | null;
  keyResults: KeyResult[];
};

export interface OkrQuarter {
  quarter: string;
  months: string[];
  objectives: Objective[];
}

export interface OkrPeriods {
  timezone: string;
  quarter: string;
  month: string;
  week: string;
}

export interface CreateObjectiveInput {
  projectId: string;
  quarter: string;
  title: string;
  body?: string;
  tier: string;
}

export interface UpdateObjectiveInput {
  title?: string;
  body?: string;
  tier?: string;
  status?: OkrStatus;
  reason?: string;
}

export interface CreateKeyResultInput {
  objectiveId: string;
  title: string;
  body?: string;
  month: string;
  dueAt?: string | null;
  refIds?: string[];
}

export interface UpdateKeyResultInput {
  title?: string;
  body?: string;
  month?: string;
  dueAt?: string | null;
  refIds?: string[];
  status?: OkrStatus;
  reason?: string;
}

export interface ReviewTopItem {
  title: string;
  refIds: string[];
}

export interface ReviewOutcomeItem {
  title: string;
  status: OutcomeStatus;
  note?: string;
  refIds: string[];
}

export interface RecordReviewInput {
  type: ReviewType;
  period: string;
  outcomePeriod?: string;
  summary?: string;
  outcomes?: ReviewOutcomeItem[];
  top5?: ReviewTopItem[];
  blockers?: string[];
  decisions?: string[];
}

export type NotificationType = "assigned" | "status_changed" | "worklog_added" | "decision_requested";

/** One Inbox item: something that happened to a task, told to one person. */
export interface NotificationItem {
  id: string;
  type: NotificationType;
  read: boolean;
  eventCount: number;
  createdAt: string;
  lastEventAt: string;
  payload: { from?: string; to?: string; answerId?: string };
  /** The worklog entry behind the item, when there is one. */
  sourceId: string | null;
  actor: { name: string; agent: boolean; token?: string } | null;
  entity: { id: string; ref: string; title: string | null; status: string; projectId: string | null };
  excerpt: string | null;
}

export interface NotificationCount {
  unread: number;
  /** Unread decision requests, a subset of `unread`. */
  decisions: number;
}

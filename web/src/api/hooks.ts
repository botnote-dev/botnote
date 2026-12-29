import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { orderProjects, projectSortOf } from "../lib/projectOrder";
import { api, isMissing, type AccountUser } from "./client";
import { useAssigneeFilter } from "../state/assigneeFilter";
import type {
  CreateProjectInput,
  CreateWorklogEntryInput,
  Entity,
  EntityKind,
  Project,
  RecentInput,
  RecurrenceInput,
  SearchInput,
  SplitRecurrenceInput,
  TasksRangeInput,
  Token,
  UpdateEmbeddingSettingsInput,
  UpdateEntityInput,
  UpdateProjectInput,
  UpdateWorkspaceSettingsInput,
  WriteEntityInput
} from "./types";

export const POLL_INTERVAL = 30_000;

export function useHealth() {
  return useQuery({
    queryKey: ["health"],
    queryFn: api.health,
    staleTime: 5 * 60_000
  });
}

/** Projects in the order the person chose in the sidebar. */
export function useProjects(opts: { includeArchived?: boolean } = {}) {
  const includeArchived = Boolean(opts.includeArchived);
  const { data: me } = useMe();
  const sort = projectSortOf(me);
  const manualOrder = me?.projectOrder;
  return useQuery({
    queryKey: ["projects", includeArchived],
    queryFn: () => api.listProjects({ includeArchived }),
    select: useCallback(
      (projects: Project[]) => orderProjects(projects, sort, manualOrder ?? []),
      [sort, manualOrder]
    )
  });
}

export function useProject(id: string | undefined) {
  return useQuery({
    queryKey: ["project", id],
    queryFn: () => api.getProject(id!),
    enabled: Boolean(id)
  });
}

export function useProjectByKey(key: string | undefined) {
  return useQuery({
    queryKey: ["project", "by-key", key],
    queryFn: () => api.getProjectByKey(key!),
    enabled: Boolean(key)
  });
}

export function useOpeningBrief(projectId: string | undefined, opts: { poll?: boolean } = {}) {
  return useQuery({
    queryKey: ["opening-brief", projectId],
    queryFn: () => api.openingBrief(projectId!),
    enabled: Boolean(projectId),
    refetchInterval: opts.poll === false ? false : POLL_INTERVAL
  });
}

export function useEntity(id: string | undefined) {
  return useQuery({
    queryKey: ["entity", id],
    queryFn: () => api.getEntity(id!),
    enabled: Boolean(id),
    // A malformed, unknown or trashed id will not start existing on a second try.
    retry: (failures, error) => !isMissing(error) && failures < 1
  });
}

export function useEntityRevisions(id: string | undefined, opts: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: ["revisions", id],
    queryFn: () => api.entityRevisions(id!),
    enabled: Boolean(id) && (opts.enabled ?? true)
  });
}

/** Sub-tasks and linked memory of an entity (parentId or parent_of edges). */
export function useChildEntities(id: string | undefined) {
  return useQuery({
    queryKey: ["children", id],
    queryFn: () => api.childEntities(id!),
    enabled: Boolean(id)
  });
}

/** Worklog entries on an entity, oldest first. */
export function useWorklog(id: string | undefined, opts: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: ["worklog", id],
    queryFn: () => api.listWorklog(id!),
    enabled: Boolean(id) && (opts.enabled ?? true)
  });
}

export function useAddWorklogEntry() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ parentId, input }: { parentId: string; input: CreateWorklogEntryInput }) =>
      api.addWorklogEntry(parentId, input),
    onSuccess: (entry, { parentId }) => {
      qc.invalidateQueries({ queryKey: ["worklog", parentId] });
      qc.invalidateQueries({ queryKey: ["opening-brief", entry.projectId ?? undefined] });
      qc.invalidateQueries({ queryKey: ["recent"] });
      // Writing on a task answers a decision that was waiting on it.
      qc.invalidateQueries({ queryKey: ["notifications"] });
    }
  });
}

export const INBOX_PAGE_SIZE = 50;

/** The Inbox list, newest first, one page per `before` cursor. */
export function useNotifications(unread: boolean, enabled = true) {
  return useInfiniteQuery({
    enabled,
    queryKey: ["notifications", "list", unread],
    queryFn: ({ pageParam }) =>
      api.notifications({ unread, limit: INBOX_PAGE_SIZE, ...(pageParam ? { before: pageParam } : {}) }),
    initialPageParam: "",
    getNextPageParam: (last) =>
      last.length === INBOX_PAGE_SIZE ? last[last.length - 1]!.lastEventAt : undefined,
    refetchInterval: 30_000
  });
}

export function useNotificationCount(enabled = true) {
  return useQuery({
    queryKey: ["notifications", "count"],
    queryFn: api.notificationCount,
    enabled,
    refetchInterval: 30_000
  });
}

export function useMarkNotificationsRead() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: api.markNotificationsRead,
    onSuccess: () => qc.invalidateQueries({ queryKey: ["notifications"] })
  });
}

export function useRecent(input: RecentInput, opts: { poll?: boolean } = {}) {
  return useQuery({
    queryKey: ["recent", input],
    queryFn: () => api.recent(input),
    refetchInterval: opts.poll === false ? false : POLL_INTERVAL
  });
}

export function useEntityList(
  projectId: string | undefined,
  kinds: EntityKind[] | null,
  opts: { poll?: boolean } = {}
) {
  return useQuery({
    queryKey: ["entity-list", projectId, kinds],
    queryFn: () =>
      api.recent({
        projectId: projectId ?? null,
        kinds: kinds ?? null,
        limit: 100
      }),
    enabled: Boolean(projectId),
    refetchInterval: opts.poll === false ? false : POLL_INTERVAL
  });
}

/** Every task in a project. Keyed under "entity-list" so existing invalidations cover it. */
export function useProjectTasks(projectId: string | undefined, opts: { poll?: boolean } = {}) {
  return useQuery({
    queryKey: ["entity-list", projectId, "all-tasks"],
    queryFn: () => api.projectTasks(projectId!),
    enabled: Boolean(projectId),
    refetchInterval: opts.poll === false ? false : POLL_INTERVAL
  });
}

export function useSearch(input: SearchInput | null) {
  return useQuery({
    queryKey: ["search", input],
    queryFn: () => api.search(input!),
    enabled: Boolean(input && input.query.length > 0)
  });
}

export function useTrash(limit = 100) {
  return useQuery({
    queryKey: ["trash", limit],
    queryFn: () => api.listTrash(limit)
  });
}

const TRASH_AFFECTED_KEYS = [
  ["trash"],
  ["tasks-range"],
  ["recent"],
  ["entity-list"]
] as const;

export function useRestoreEntity() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.restoreEntity(id),
    onSuccess: () => {
      for (const key of TRASH_AFFECTED_KEYS) qc.invalidateQueries({ queryKey: key });
    }
  });
}

export function usePurgeEntity() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.purgeEntity(id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["trash"] });
    }
  });
}

/** Owner only on the server; `enabled` keeps everyone else from polling a 403. */
export function useEmbeddingSettings(enabled = true) {
  return useQuery({
    queryKey: ["settings", "embedding"],
    queryFn: api.getEmbeddingSettings,
    refetchInterval: (query) => {
      const data = query.state.data;
      if (
        data?.modelStatus === "installing" ||
        data?.modelStatus === "loading" ||
        (data?.pendingCount ?? 0) > 0
      ) {
        return 3_000;
      }
      return POLL_INTERVAL;
    },
    enabled
  });
}

export function useUpdateEmbeddingSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateEmbeddingSettingsInput) => api.updateEmbeddingSettings(input),
    onSuccess: (settings) => {
      qc.setQueryData(["settings", "embedding"], settings);
      qc.invalidateQueries({ queryKey: ["health"] });
    }
  });
}

export function useBackfillEmbeddings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (limit?: number) => api.backfillEmbeddings(limit),
    onSuccess: (result) => {
      qc.setQueryData(["settings", "embedding"], result.settings);
    }
  });
}

export function useReindexEmbeddings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.reindexEmbeddings(),
    onSuccess: (result) => {
      qc.setQueryData(["settings", "embedding"], result.settings);
    }
  });
}

export function useWorkspaceSettings() {
  return useQuery({
    queryKey: ["settings", "workspace"],
    queryFn: api.getWorkspaceSettings
  });
}

export function useUpdateWorkspaceSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateWorkspaceSettingsInput) => api.updateWorkspaceSettings(input),
    onSuccess: (settings) => {
      qc.setQueryData(["settings", "workspace"], settings);
    }
  });
}

/**
 * Tasks in a date range, limited to the people picked in the assignee filter.
 * `everyone` skips the filter for views that count the whole instance.
 */
export function useTasksRange(
  input: TasksRangeInput,
  opts: { poll?: boolean; everyone?: boolean } = {}
) {
  const { param } = useAssigneeFilter();
  const scoped = param && !opts.everyone ? { ...input, assignee: param } : input;
  return useQuery({
    queryKey: ["tasks-range", scoped],
    queryFn: () => api.tasksRange(scoped),
    refetchInterval: opts.poll === false ? false : POLL_INTERVAL
  });
}

export function useRecurrence(taskId: string | undefined) {
  return useQuery({
    queryKey: ["recurrence", taskId],
    queryFn: () => api.getRecurrence(taskId!),
    enabled: Boolean(taskId),
    retry: false
  });
}

export function useConfigureRecurrence() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ taskId, input }: { taskId: string; input: RecurrenceInput }) =>
      api.configureRecurrence(taskId, input),
    onSuccess: (rule) => {
      qc.invalidateQueries({ queryKey: ["entity", rule.currentOccurrenceId ?? undefined] });
      qc.invalidateQueries({ queryKey: ["recurrence"] });
      qc.invalidateQueries({ queryKey: ["tasks-range"] });
      qc.invalidateQueries({ queryKey: ["recent"] });
      qc.invalidateQueries({ queryKey: ["entity-list"] });
    }
  });
}

export function useSkipOccurrence() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ taskId, reason }: { taskId: string; reason?: string }) =>
      api.skipOccurrence(taskId, reason),
    onSuccess: (result) => {
      qc.invalidateQueries({ queryKey: ["entity", result.skipped.id] });
      if (result.next) qc.invalidateQueries({ queryKey: ["entity", result.next.id] });
      qc.invalidateQueries({ queryKey: ["recurrence"] });
      qc.invalidateQueries({ queryKey: ["tasks-range"] });
      qc.invalidateQueries({ queryKey: ["recent"] });
      qc.invalidateQueries({ queryKey: ["entity-list"] });
    }
  });
}

export function useStopRecurrence() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ ruleId, reason }: { ruleId: string; reason?: string }) =>
      api.stopRecurrence(ruleId, reason),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["recurrence"] });
      qc.invalidateQueries({ queryKey: ["tasks-range"] });
      qc.invalidateQueries({ queryKey: ["recent"] });
      qc.invalidateQueries({ queryKey: ["entity-list"] });
    }
  });
}

export function useSplitRecurrence() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ ruleId, input }: { ruleId: string; input: SplitRecurrenceInput }) =>
      api.splitRecurrence(ruleId, input),
    onSuccess: (rule) => {
      qc.invalidateQueries({ queryKey: ["entity", rule.currentOccurrenceId ?? undefined] });
      qc.invalidateQueries({ queryKey: ["recurrence"] });
      qc.invalidateQueries({ queryKey: ["tasks-range"] });
      qc.invalidateQueries({ queryKey: ["recent"] });
      qc.invalidateQueries({ queryKey: ["entity-list"] });
    }
  });
}

/** The signed-in person; null on an instance without accounts. */
export function useMe() {
  return useQuery({
    queryKey: ["me"],
    queryFn: async () => (await api.whoami()).user,
    staleTime: 60_000
  });
}

/** Saves on the account, so every screen and device shows the same order. */
export function useUpdateProjectOrder() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: api.updateProjectOrder,
    // One at a time, or two quick drags could be saved in the wrong order.
    scope: { id: "project-order" },
    onMutate: async (input) => {
      await qc.cancelQueries({ queryKey: ["me"] });
      qc.setQueryData<AccountUser | null>(
        ["me"],
        (me) =>
          me && {
            ...me,
            projectSort: input.sort ?? me.projectSort,
            projectOrder: input.order ?? me.projectOrder
          }
      );
    },
    onError: () => qc.invalidateQueries({ queryKey: ["me"] })
  });
}

export function useMembers() {
  return useQuery({ queryKey: ["members"], queryFn: api.listMembers, staleTime: 60_000 });
}

export function useCreateProject() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateProjectInput) => api.createProject(input),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["projects"] });
    }
  });
}

export function useUpdateProject() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, fields }: { id: string; fields: UpdateProjectInput }) =>
      api.updateProject(id, fields),
    onSuccess: (project) => {
      qc.invalidateQueries({ queryKey: ["projects"] });
      qc.setQueryData(["project", project.id], project);
      qc.invalidateQueries({ queryKey: ["project", "by-key", project.key] });
      qc.invalidateQueries({ queryKey: ["opening-brief", project.id] });
    }
  });
}

export function useWriteEntity() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: WriteEntityInput) => api.writeEntity(input),
    onSuccess: (entity) => {
      qc.invalidateQueries({ queryKey: ["entity-list", entity.projectId ?? undefined] });
      qc.invalidateQueries({ queryKey: ["opening-brief", entity.projectId ?? undefined] });
      qc.invalidateQueries({ queryKey: ["recent"] });
      qc.invalidateQueries({ queryKey: ["tasks-range"] });
      if (entity.parentId) {
        qc.invalidateQueries({ queryKey: ["children", entity.parentId] });
      }
    }
  });
}

export function useUpdateEntity() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, fields }: { id: string; fields: UpdateEntityInput }) =>
      api.updateEntity(id, fields),
    onSuccess: (entity) => {
      qc.invalidateQueries({ queryKey: ["entity", entity.id] });
      qc.invalidateQueries({ queryKey: ["entity-list", entity.projectId ?? undefined] });
      qc.invalidateQueries({ queryKey: ["opening-brief", entity.projectId ?? undefined] });
      qc.invalidateQueries({ queryKey: ["tasks-range"] });
      qc.invalidateQueries({ queryKey: ["children"] });
      qc.invalidateQueries({ queryKey: ["revisions", entity.id] });
    }
  });
}

export function useDeleteEntity() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.deleteEntity(id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["tasks-range"] });
      qc.invalidateQueries({ queryKey: ["recent"] });
      qc.invalidateQueries({ queryKey: ["entity-list"] });
      qc.invalidateQueries({ queryKey: ["opening-brief"] });
      qc.invalidateQueries({ queryKey: ["children"] });
    }
  });
}

export function useTokens() {
  return useQuery({
    queryKey: ["tokens"],
    queryFn: api.listTokens
  });
}

export function useCreateToken() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (name: string) => api.createToken(name),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["tokens"] });
    }
  });
}

export function useRevokeToken() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.revokeToken(id),
    onSuccess: (_data, id) => {
      qc.setQueryData<Token[]>(["tokens"], (rows) => rows?.filter((t) => t.id !== id) ?? rows);
      qc.invalidateQueries({ queryKey: ["tokens"], refetchType: "active" });
    }
  });
}

export function useOkrCurrent() {
  return useQuery({ queryKey: ["okr-current"], queryFn: () => api.okrCurrent(), staleTime: 60_000 });
}

export function useOkr(quarter: string | null) {
  return useQuery({
    queryKey: ["okr", quarter],
    queryFn: () => api.getOkr(quarter!),
    enabled: Boolean(quarter),
    refetchInterval: POLL_INTERVAL
  });
}

export function useOkrReviews(quarter: string | null) {
  return useQuery({
    queryKey: ["okr-reviews", quarter],
    queryFn: () => api.listReviews(quarter!),
    enabled: Boolean(quarter),
    refetchInterval: POLL_INTERVAL
  });
}

/** Wrap an OKR write so every OKR view and brief refetches afterwards. */
export function useOkrMutation<TArgs>(fn: (args: TArgs) => Promise<Entity>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: (entity) => {
      qc.invalidateQueries({ queryKey: ["okr"] });
      qc.invalidateQueries({ queryKey: ["okr-reviews"] });
      qc.invalidateQueries({ queryKey: ["worklog", entity.id] });
      qc.invalidateQueries({ queryKey: ["opening-brief"] });
    }
  });
}

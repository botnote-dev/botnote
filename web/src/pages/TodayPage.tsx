import { format, isToday } from "date-fns";
import { PlusIcon, SunHorizonIcon } from "@phosphor-icons/react";
import { useMemo, useState } from "react";
import { useProjects, useTasksRange, useWriteEntity } from "../api/hooks";
import type { Entity, Project } from "../api/types";
import { ProjectIcon, ProjectKey } from "../components/ProjectIcon";
import { RollingNumber } from "../components/RollingNumber";
import { ListSkeleton } from "../components/Skeleton";
import { TaskRow } from "../components/tasks/TaskRow";
import { groupTasks, sortTasks, type TaskGroup, type TaskSort } from "../components/tasks/sorting";
import { isTaskOverdue, projectLookup } from "../components/tasks/utils";
import { AssigneeFilter } from "../components/tasks/AssigneeFilter";
import { ViewOptionsMenu } from "../components/tasks/ViewOptionsMenu";
import { usePersistedState } from "../hooks/usePersistedState";
import { useModals } from "../state/modals";
import { usePageTitle } from "../lib/pageTitle";

export function TodayPage() {
  usePageTitle("Today");
  const today = new Date();
  const { data: projects } = useProjects();
  const projectMap = useMemo(() => projectLookup(projects), [projects]);
  const [sort, setSort] = usePersistedState<TaskSort>("botnote.today.sort", "status");
  const [group, setGroup] = usePersistedState<TaskGroup>("botnote.today.group", "project");

  const todayRange = useMemo(() => {
    const from = new Date(today);
    from.setHours(0, 0, 0, 0);
    const to = new Date(today);
    to.setHours(23, 59, 59, 999);
    return { from: from.toISOString(), to: to.toISOString() };
  }, []);

  const { data, isLoading } = useTasksRange({
    from: todayRange.from,
    to: todayRange.to,
    includeBacklog: false,
    includeDone: true
  });

  const { open } = useModals();
  const overdue = sortTasks(
    (data?.overdue ?? []).filter((t) => isTaskOverdue(t, today)),
    sort,
    projectMap
  );
  const scheduled = sortTasks(data?.scheduled ?? [], sort, projectMap);

  return (
    <div className="h-full overflow-y-auto scrollbar-thin">
      <div className="page-frame max-w-3xl space-y-6">
        <header className="space-y-3">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <SunHorizonIcon size={18} className="text-kumo-brand" />
            <h1 className="text-xl font-semibold">Today</h1>
            <span className="text-xs text-kumo-subtle">{format(today, "EEEE, MMM d")}</span>
            <div className="ml-auto flex items-center gap-2">
              <AssigneeFilter />
              <ViewOptionsMenu sort={sort} setSort={setSort} group={group} setGroup={setGroup} />
            </div>
          </div>
          {!isLoading && <Progress scheduled={scheduled} overdue={overdue} />}
        </header>

        {isLoading && <ListSkeleton />}

        {!isLoading && (
          <>
            <Section
              title="Overdue"
              count={overdue.length}
              accent="text-kumo-danger"
              tasks={overdue}
              group={group}
              projectMap={projectMap}
            />
            <Section
              title={isToday(today) ? "Today" : format(today, "EEEE")}
              count={scheduled.length}
              accent="text-kumo-default"
              tasks={scheduled}
              group={group}
              projectMap={projectMap}
              showDate={false}
              emptyAction={
                <button
                  className="text-kumo-brand text-xs hover:underline"
                  onClick={() => open({ kind: "quick-create" })}
                >
                  + add a task
                </button>
              }
            />
            <QuickAdd />
          </>
        )}
      </div>
    </div>
  );
}

function Progress({ scheduled, overdue }: { scheduled: Entity[]; overdue: Entity[] }) {
  const total = scheduled.length + overdue.length;
  if (!total) return null;

  // A late task can be in progress, but it belongs to the overdue segment only.
  const done = scheduled.filter((t) => t.status === "done").length;
  const inProgress = scheduled.filter((t) => t.status === "in_progress").length;
  const open = scheduled.length - done - inProgress;
  const overdueInProgress = overdue.filter((t) => t.status === "in_progress").length;
  const pct = done === total ? 100 : Math.min(99, Math.round((done / total) * 100));
  const remaining = [
    { label: "in progress", count: inProgress, color: "bg-kumo-warning/80 dark:bg-(--text-color-kumo-warning)" },
    { label: "open", count: open, color: "bg-(--text-color-kumo-subtle)/40 dark:bg-(--text-color-kumo-subtle)/60" },
    {
      label: "overdue",
      count: overdue.length,
      color: "bg-kumo-danger/90 dark:bg-(--text-color-kumo-danger)",
      detail: overdueInProgress ? `, including ${overdueInProgress} in progress` : ""
    }
  ].filter((part) => part.count > 0);
  const segments = [
    { label: "done", count: done, color: "bg-(--text-color-kumo-brand)" },
    ...remaining
  ];
  const summary = [
    `${done} of ${total} done`,
    ...remaining.map(({ count, label, detail }) => `${count} ${label}${detail ?? ""}`)
  ].join(" · ");

  return (
    <div className="@container">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs tabular-nums" title={summary}>
        <div className="flex items-baseline gap-2">
          <span className="text-lg font-semibold text-kumo-brand">
            <RollingNumber value={pct} suffix="%" />
          </span>
          <span className="text-kumo-subtle">
            {done} of {total} done
          </span>
        </div>
        {remaining.length > 0 && (
          <div className="order-last flex flex-wrap gap-x-4 gap-y-1 @lg:order-none @lg:ml-auto">
            {remaining.map(({ label, count, color }) => (
              <span key={label} className="inline-flex items-center gap-1.5 whitespace-nowrap">
                <span className={`size-2 rounded-full ${color}`} />
                <span className={label === "overdue" ? "text-kumo-danger" : "text-kumo-subtle [&>span]:text-kumo-default"}>
                  <span className="font-semibold">{count}</span> {label}
                </span>
              </span>
            ))}
          </div>
        )}
        <div
          className="flex h-2 w-full gap-0.5 overflow-hidden rounded-full"
          role="progressbar"
          aria-label="Tasks done today"
          aria-valuetext={summary}
          aria-valuenow={done}
          aria-valuemin={0}
          aria-valuemax={total}
        >
          {segments.map(({ label, count, color }) =>
            count > 0 ? (
              <span
                key={label}
                className={`min-w-1 basis-0 rounded-xs ${color} transition-[flex-grow] duration-500`}
                style={{ flexGrow: count }}
              />
            ) : null
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * Inline quick-add: type a title, hit Enter, and the task lands on today's
 * list (due at local noon, matching calendar drag-drop). Stays on the page —
 * no modal round-trip for the common "one more thing today" capture.
 */
function QuickAdd() {
  const [title, setTitle] = useState("");
  const write = useWriteEntity();

  function submit() {
    const trimmed = title.trim();
    if (!trimmed || write.isPending) return;
    const due = new Date();
    due.setHours(12, 0, 0, 0);
    write.mutate(
      { kind: "task", title: trimmed, dueAt: due.toISOString() },
      { onSuccess: () => setTitle("") }
    );
  }

  return (
    <div className="flex items-center gap-2 rounded-xl border border-kumo-line px-3.5 py-2.5 transition-colors hover:bg-kumo-base focus-within:border-kumo-brand focus-within:bg-kumo-base">
      <PlusIcon size={12} className="text-kumo-placeholder shrink-0" />
      <input
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") submit();
        }}
        placeholder="Add a task for today…"
        aria-label="Add a task for today"
        className="flex-1 bg-transparent text-xs outline-hidden placeholder:text-kumo-placeholder"
        disabled={write.isPending}
      />
      {write.isPending && <span className="text-xxs text-kumo-placeholder">Adding…</span>}
    </div>
  );
}

function Section({
  title,
  count,
  accent,
  tasks,
  group,
  projectMap,
  showDate = true,
  emptyAction
}: {
  title: string;
  count: number;
  accent: string;
  tasks: Entity[];
  group: TaskGroup;
  projectMap: Map<string, Project>;
  showDate?: boolean;
  emptyAction?: React.ReactNode;
}) {
  if (tasks.length === 0 && !emptyAction) return null;
  const buckets = groupTasks(tasks, group, projectMap);

  return (
    <section className="enter-rise space-y-2">
      <div className="flex items-baseline gap-2">
        <h2 className={`text-lg font-semibold ${accent}`}>{title}</h2>
        <span className="text-xxs text-kumo-placeholder tabular-nums">{count}</span>
      </div>
      {tasks.length === 0 ? (
        <div className="text-xs text-kumo-subtle py-1">{emptyAction ?? "Nothing here."}</div>
      ) : (
        <div className="panel divide-y divide-kumo-hairline">
          {buckets.map((bucket) => (
            <div key={bucket.key} className="py-1.5 first:pt-0 last:pb-0">
              {group !== "none" && (
                <div className="flex h-7 items-center gap-1.5 px-2 text-xxs">
                  {group === "project" && bucket.project ? (
                    <>
                      <ProjectIcon color={bucket.project.color} icon={bucket.project.icon} size={10} />
                      <ProjectKey project={bucket.project} className="shrink-0" />
                      <span className="text-kumo-subtle truncate">{bucket.project.name}</span>
                    </>
                  ) : (
                    <span className={group === "project" ? "text-kumo-placeholder" : "text-kumo-subtle"}>
                      {bucket.label}
                    </span>
                  )}
                  <span className="text-kumo-placeholder ml-auto tabular-nums">{bucket.tasks.length}</span>
                </div>
              )}
              {bucket.tasks.map((t) => (
                <TaskRow
                  key={t.id}
                  task={t}
                  project={t.projectId ? projectMap.get(t.projectId) : undefined}
                  showProject={group !== "project"}
                  showDate={showDate}
                />
              ))}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

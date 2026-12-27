import { format, isToday } from "date-fns";
import { CaretRightIcon, PlusIcon, SunHorizonIcon } from "../icons";
import { useMemo, useState } from "react";
import { useProjects, useTasksRange, useWriteEntity } from "../api/hooks";
import type { Entity, Project } from "../api/types";
import { ProjectGroupHeader } from "../components/ProjectGroupHeader";
import { RollingNumber } from "../components/RollingNumber";
import { ListSkeleton } from "../components/Skeleton";
import { StatusCircle } from "../components/tasks/icons";
import { TaskRow } from "../components/tasks/TaskRow";
import { groupTasks, sortTasks, type TaskGroup, type TaskSort } from "../components/tasks/sorting";
import { isClosed, isTaskOverdue, projectLookup } from "../components/tasks/utils";
import { AssigneeFilter } from "../components/tasks/AssigneeFilter";
import { ViewOptionsMenu } from "../components/tasks/ViewOptionsMenu";
import { usePersistedState } from "../hooks/usePersistedState";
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

  const tasks = sortTasks(
    [...(data?.overdue ?? []).filter((t) => isTaskOverdue(t, today)), ...(data?.scheduled ?? [])],
    sort,
    projectMap
  );
  const closed = tasks.filter(isClosed);
  const left = tasks.filter((t) => !isClosed(t));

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
          {!isLoading && <Progress tasks={tasks} />}
        </header>

        {isLoading && <ListSkeleton />}

        {!isLoading && (
          <>
            {/* Status groups are sections of their own; other groups share one list. */}
            {group === "status" ? (
              groupTasks(left, "status", projectMap).map((bucket) => (
                <Section
                  key={bucket.key}
                  title={bucket.label}
                  accent={bucket.key === "overdue" ? "text-kumo-danger" : undefined}
                  tasks={bucket.tasks}
                  group="none"
                  projectMap={projectMap}
                />
              ))
            ) : (
              <Section tasks={left} group={group} projectMap={projectMap} />
            )}
            {left.length === 0 && closed.length > 0 && (
              <p className="text-sm text-kumo-subtle">Nothing left for today.</p>
            )}
            <QuickAdd />
            <ClosedSection tasks={closed} projectMap={projectMap} />
          </>
        )}
      </div>
    </div>
  );
}

function Progress({ tasks }: { tasks: Entity[] }) {
  // Cancelled tasks are no longer work, so they count on neither side.
  const planned = tasks.filter((t) => t.status !== "rejected");
  const total = planned.length;
  const done = planned.filter((t) => t.status === "done").length;
  // The same split as grouping by status, so the numbers match the sections.
  const late = planned.filter((t) => isTaskOverdue(t)).length;
  const started = planned.filter((t) => t.status === "in_progress" && !isTaskOverdue(t)).length;
  const open = total - done - late - started;
  if (!total) return null;

  const pct = done === total ? 100 : Math.min(99, Math.round((done / total) * 100));
  const remaining = [
    {
      label: "overdue",
      count: late,
      color: "bg-kumo-danger/90 dark:bg-(--text-color-kumo-danger)"
    },
    { label: "in progress", count: started, color: "bg-kumo-warning/80 dark:bg-(--text-color-kumo-warning)" },
    { label: "open", count: open, color: "bg-(--text-color-kumo-subtle)/40 dark:bg-(--text-color-kumo-subtle)/60" }
  ].filter((part) => part.count > 0);
  const segments = [
    { label: "done", count: done, color: "bg-(--text-color-kumo-brand)" },
    ...remaining
  ];
  const summary = [
    `${done} of ${total} done`,
    ...remaining.map(({ count, label }) => `${count} ${label}`)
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
      <PlusIcon size={14} className="text-kumo-placeholder shrink-0" />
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
      {write.isPending && <span className="text-2xs text-kumo-placeholder">Adding…</span>}
    </div>
  );
}

function Section({
  title,
  accent = "text-kumo-default",
  tasks,
  group,
  projectMap
}: {
  title?: string;
  accent?: string;
  tasks: Entity[];
  group: TaskGroup;
  projectMap: Map<string, Project>;
}) {
  if (tasks.length === 0) return null;
  // The page already says it is today, so the dates only show when one differs.
  const showDate = tasks.some((t) => t.dueAt && !isToday(new Date(t.dueAt)));

  return (
    <section className="enter-rise space-y-2">
      {title && (
        <div className="flex items-baseline gap-2">
          <h2 className={`text-base font-semibold ${accent}`}>{title}</h2>
          <span className="text-xs tabular-nums text-kumo-subtle">{tasks.length}</span>
        </div>
      )}
      <div className="panel divide-y divide-kumo-hairline">
        {groupTasks(tasks, group, projectMap).map((bucket) => (
          <div key={bucket.key} className="py-1.5 first:pt-0 last:pb-0">
            {group !== "none" && (
              <ProjectGroupHeader
                project={group === "project" ? bucket.project : undefined}
                label={bucket.label}
                count={bucket.tasks.length}
              />
            )}
            {bucket.tasks.map((t) => (
              <TaskRow
                key={t.id}
                task={t}
                project={t.projectId ? projectMap.get(t.projectId) : undefined}
                colorKey
                showDate={showDate}
              />
            ))}
          </div>
        ))}
      </div>
    </section>
  );
}

/** Finished work, folded: the count is the news, the list is there to check or reopen. */
function ClosedSection({ tasks, projectMap }: { tasks: Entity[]; projectMap: Map<string, Project> }) {
  const [open, setOpen] = useState(false);
  if (tasks.length === 0) return null;
  const cancelled = tasks.filter((t) => t.status === "rejected").length;
  const done = tasks.length - cancelled;

  return (
    <section className="space-y-2">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="-mx-2 flex items-center gap-2 rounded-md px-2 py-1 text-sm text-kumo-subtle transition-colors hover:bg-kumo-tint hover:text-kumo-default"
      >
        <StatusCircle status={done > 0 ? "done" : "rejected"} />
        <span className="tabular-nums">
          {[done > 0 && `${done} done`, cancelled > 0 && `${cancelled} cancelled`].filter(Boolean).join(" · ")}
        </span>
        <CaretRightIcon size={12} className={`transition-transform ${open ? "rotate-90" : ""}`} />
      </button>
      {open && (
        <div className="panel enter-rise">
          {tasks.map((t) => (
            <TaskRow
              key={t.id}
              task={t}
              project={t.projectId ? projectMap.get(t.projectId) : undefined}
              colorKey
              showDate={false}
            />
          ))}
        </div>
      )}
    </section>
  );
}

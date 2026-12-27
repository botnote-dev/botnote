import { Button } from "@cloudflare/kumo/components/button";
import { PlusIcon } from "@phosphor-icons/react";
import { format, isToday } from "date-fns";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { useProjects, useTasksRange, useUpdateEntity } from "../../api/hooks";
import type { Entity, Project, VirtualOccurrence } from "../../api/types";
import { useModals } from "../../state/modals";
import { ClosedTasksToggle, GhostChips, TaskChip } from "./TaskChip";
import { sortTasks, type TaskSort } from "./sorting";
import {
  dayKey,
  dayProgress,
  daysBetween,
  groupTasksByDay,
  groupVirtualsByDay,
  KEEP_ORDER,
  partitionByStatus,
  projectLookup,
  viewRange
} from "./utils";

// Narrower than this a column cannot hold a readable title, so the week
// scrolls sideways instead of squeezing further.
const COLUMN_MIN_WIDTH = "8rem";

export function WeekView({
  anchor,
  projectIds,
  sort,
  onOpenDay
}: {
  anchor: Date;
  projectIds: string[] | null;
  sort: TaskSort;
  onOpenDay: (day: Date) => void;
}) {
  const range = viewRange("week", anchor);
  const days = daysBetween(range.from, range.to);
  const scroller = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const viewport = scroller.current;
    const day = viewport?.querySelector<HTMLElement>(`[data-day="${dayKey(anchor)}"]`);
    if (!viewport || !day) return;
    const reveal = () => {
      const bounds = viewport.getBoundingClientRect();
      const column = day.getBoundingClientRect();
      if (column.right > bounds.right) viewport.scrollLeft += column.right - bounds.right;
      else if (column.left < bounds.left) viewport.scrollLeft -= bounds.left - column.left;
    };
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [anchor]);

  const { data: tasksData } = useTasksRange({
    from: range.from.toISOString(),
    to: range.to.toISOString(),
    projectIds: projectIds ?? null,
    includeBacklog: false,
    // includeDone=true so each day cell can show "done/total" counts and the
    // chips list shows completed tasks (struck-through, à la Linear).
    includeDone: true,
    includeVirtualRecurrences: true
  });
  const { data: projects } = useProjects();
  const projectMap = useMemo(() => projectLookup(projects), [projects]);
  const byDay = useMemo(
    () => groupTasksByDay(sortTasks(tasksData?.scheduled ?? [], sort, projectMap)),
    [tasksData, sort, projectMap]
  );
  const virtualsByDay = useMemo(
    () => groupVirtualsByDay(tasksData?.virtualOccurrences ?? []),
    [tasksData]
  );

  return (
    <div ref={scroller} className="h-full overflow-x-auto overflow-y-hidden scrollbar-thin bg-kumo-canvas">
      <div
        className="grid h-full"
        style={{ gridTemplateColumns: `repeat(${days.length}, minmax(${COLUMN_MIN_WIDTH}, 1fr))` }}
      >
        {days.map((d) => (
          <DayCell
            key={d.toISOString()}
            day={d}
            tasks={byDay.get(dayKey(d)) ?? []}
            virtuals={virtualsByDay.get(dayKey(d)) ?? []}
            projectMap={projectMap}
            onOpenDay={onOpenDay}
          />
        ))}
      </div>
    </div>
  );
}

function DayCell({
  day,
  tasks,
  virtuals,
  projectMap,
  onOpenDay
}: {
  day: Date;
  tasks: Entity[];
  virtuals: VirtualOccurrence[];
  projectMap: Map<string, Project>;
  onOpenDay: (day: Date) => void;
}) {
  const today = isToday(day);
  const { open: openModal } = useModals();
  const update = useUpdateEntity();
  const [showClosed, setShowClosed] = useState(false);
  const [dropTarget, setDropTarget] = useState(false);

  // In progress first, then open; closed tasks fold into one row so the
  // remaining work stays visible.
  const { open, closed } = partitionByStatus(tasks, KEEP_ORDER);
  const progress = dayProgress(tasks);
  const dayName = format(day, "EEEE, MMMM d");

  function onDrop(e: React.DragEvent) {
    e.preventDefault();
    setDropTarget(false);
    const id = e.dataTransfer.getData("text/task-id");
    if (!id) return;
    const due = new Date(day);
    due.setHours(12, 0, 0, 0);
    update.mutate({ id, fields: { dueAt: due.toISOString() } });
  }

  return (
    <section
      aria-label={dayName}
      data-day={dayKey(day)}
      className={`@container min-w-0 min-h-0 border-r border-kumo-hairline last:border-r-0 flex flex-col group/col transition-colors ${
        dropTarget
          ? "bg-kumo-brand-tint ring-2 ring-inset ring-kumo-brand"
          : today
            ? "bg-kumo-brand-tint/25"
            : "bg-kumo-base"
      }`}
      onDragOver={(e) => {
        e.preventDefault();
        if (!dropTarget) setDropTarget(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropTarget(false);
      }}
      onDrop={onDrop}
    >
      <header
        className={`shrink-0 px-2.5 pt-1.5 pb-1 border-b border-kumo-hairline border-t-2 ${
          today ? "border-t-kumo-brand" : "border-t-transparent"
        }`}
      >
        <div className="flex items-center justify-between gap-1">
          <button
            type="button"
            onClick={() => onOpenDay(day)}
            title={`Open ${dayName} in Day view`}
            className="group/day flex min-w-0 items-baseline gap-1.5"
          >
            <span
              className={`text-xxs uppercase tracking-wider ${today ? "text-kumo-brand font-semibold" : "text-kumo-subtle"}`}
            >
              {format(day, "EEE")}
            </span>
            <span
              className={`text-sm tabular-nums font-semibold group-hover/day:text-kumo-link ${
                today ? "text-kumo-brand" : "text-kumo-default"
              }`}
            >
              {format(day, "d")}
            </span>
          </button>
          <Button
            variant="ghost"
            size="xs"
            shape="square"
            icon={<PlusIcon size={12} />}
            aria-label={`Add task on ${dayName}`}
            title="Add task"
            className="size-5 text-kumo-subtle opacity-0 group-hover/col:opacity-100 focus-visible:opacity-100 hover:text-kumo-brand"
            onClick={() => openModal({ kind: "quick-create" })}
          />
        </div>
        <div className="flex h-4 items-baseline gap-1.5 overflow-hidden whitespace-nowrap text-xxs tabular-nums" title={progress.detail}>
          {progress.planned > 0 ? (
            <span className={progress.complete ? "text-kumo-success font-medium" : "text-kumo-subtle"}>
              {progress.label}
            </span>
          ) : (
            <span className="text-kumo-placeholder">No tasks</span>
          )}
          {progress.overdue > 0 && (
            <span className="text-kumo-danger">
              {progress.overdue}
              <span className="hidden @[9.5rem]:inline"> overdue</span>
              <span className="@[9.5rem]:hidden"> late</span>
            </span>
          )}
        </div>
      </header>
      <div className="flex-1 min-h-0 overflow-y-auto scrollbar-thin space-y-0.5 p-1.5">
        {open.map((t) => (
          <TaskChip
            key={t.id}
            task={t}
            project={t.projectId ? projectMap.get(t.projectId) : undefined}
          />
        ))}
        <GhostChips virtuals={virtuals} projectMap={projectMap} />
        {closed.length > 0 && (
          <ClosedTasksToggle
            tasks={closed}
            expanded={showClosed}
            onToggle={() => setShowClosed(!showClosed)}
          />
        )}
        {showClosed &&
          closed.map((t) => (
            <TaskChip
              key={t.id}
              task={t}
              project={t.projectId ? projectMap.get(t.projectId) : undefined}
            />
          ))}
      </div>
    </section>
  );
}

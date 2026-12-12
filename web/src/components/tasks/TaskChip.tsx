import { CaretDownIcon, CheckCircleIcon } from "@phosphor-icons/react";
import { format } from "date-fns";
import type { Entity, Project, VirtualOccurrence } from "../../api/types";
import { useDrawer } from "../../hooks/useDrawer";
import { displayTitle, isUntitled } from "../../lib/entityTitle";
import { ParentChip, SubtaskProgress } from "./hierarchy";
import { PriorityIcon, RecurrenceIcon } from "./icons";
import { StatusPickerButton } from "./StatusPickerButton";
import { isRecurring, isTaskOverdue } from "./utils";

/**
 * GhostChip renders a dimmed, non-interactive preview of a future recurring
 * task occurrence that has not yet been materialized. It is intentionally
 * pointer-events-none and has no interactive affordances (no checkbox, no
 * click handler, no drag, no tabIndex) so users cannot interact with it.
 */
export function GhostChip({ virtual: v, project }: { virtual: VirtualOccurrence; project?: Project }) {
  const title = v.title && v.title.trim() ? v.title : "Untitled";
  return (
    <div
      aria-label={`Upcoming — will be created automatically: ${title}`}
      className="pointer-events-none w-full text-left flex items-center gap-1.5 pl-1 pr-1.5 py-1 rounded text-xs opacity-40 border border-dashed border-current"
    >
      <span
        className="w-[2px] self-stretch rounded-sm shrink-0"
        style={{ backgroundColor: project?.color ?? "var(--text-color-kumo-placeholder)" }}
      />
      <span className="truncate flex-1 min-w-0 text-kumo-default italic">{title}</span>
      <RecurrenceIcon size={11} className="text-kumo-subtle" />
    </div>
  );
}

/**
 * Renders a day's ghost occurrences: a single ghost keeps its own chip, but
 * several on the same day collapse into one "+N recurring" chip so recurring
 * series don't drown out the real tasks.
 */
export function GhostChips({
  virtuals,
  projectMap
}: {
  virtuals: VirtualOccurrence[];
  projectMap: Map<string, Project>;
}) {
  if (virtuals.length === 0) return null;
  if (virtuals.length === 1) {
    const v = virtuals[0]!;
    return <GhostChip virtual={v} project={v.projectId ? projectMap.get(v.projectId) : undefined} />;
  }
  const titles = virtuals
    .map((v) => (v.title && v.title.trim() ? v.title : "Untitled"))
    .join("\n");
  return (
    <div
      title={titles}
      aria-label={`${virtuals.length} upcoming recurring tasks: ${titles}`}
      className="w-full flex items-center gap-1.5 pl-1 pr-1.5 py-1 rounded text-xs opacity-40 border border-dashed border-current"
    >
      <RecurrenceIcon size={11} className="text-kumo-subtle shrink-0" />
      <span className="truncate flex-1 min-w-0 text-kumo-default italic">
        +{virtuals.length} recurring
      </span>
    </div>
  );
}

/** Tooltip lines for a chip: its ref and title, then everything the chip itself leaves out. */
function chipTooltip(task: Entity, project?: Project): string {
  const ref = project && task.sequenceId ? `${project.key}-${task.sequenceId}` : project?.key;
  const lines = [ref ? `${ref} · ${displayTitle(task)}` : displayTitle(task)];
  if (isTaskOverdue(task) && task.dueAt) lines.push(`Overdue · was due ${format(new Date(task.dueAt), "MMM d")}`);
  if (task.parent) lines.push(`Sub-task of ${task.parent.ref} · ${task.parent.title}`);
  if (task.subtasks) lines.push(`${task.subtasks.closed} of ${task.subtasks.total} sub-tasks closed`);
  return lines.join("\n");
}

/**
 * A calendar task chip. The title comes first and may wrap to two lines;
 * status, sub-task ring, recurrence and priority sit beside it, and the parent
 * of a sub-task shows on hover or focus. `compact` keeps only the project bar,
 * a one-line title and the ring, for month cells. An overdue chip has a
 * red title instead of a tinted background or an extra edge.
 */
export function TaskChip({
  task,
  project,
  compact = false
}: {
  task: Entity;
  project?: Project;
  compact?: boolean;
}) {
  const drawer = useDrawer();
  const overdue = isTaskOverdue(task);

  const titleTone =
    task.status === "done"
      ? "line-through text-kumo-subtle"
      : task.status === "rejected"
        ? "text-kumo-subtle"
        : isUntitled(task)
          ? "italic text-kumo-subtle"
          : "text-kumo-default";
  // Overdue shows in the title colour: an extra edge next to the project stripe read as a bracket.
  const tone = overdue ? "text-kumo-danger" : titleTone;

  return (
    <div
      role="button"
      tabIndex={0}
      draggable
      data-overdue={overdue || undefined}
      onDragStart={(e) => {
        e.dataTransfer.setData("text/task-id", task.id);
        e.dataTransfer.effectAllowed = "move";
        e.stopPropagation();
      }}
      onClick={() => drawer.open(task.id)}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key !== "Enter" && e.key !== " ") return;
        e.preventDefault();
        drawer.open(task.id);
      }}
      className={`group w-full text-left flex gap-1 pl-0.5 pr-1 rounded-sm text-xs hover:bg-kumo-fill focus-visible:bg-kumo-fill transition-colors cursor-grab active:cursor-grabbing ${
        compact ? "h-5 items-center" : "py-1"
      }`}
      title={chipTooltip(task, project)}
    >
      <span
        className="w-[2px] self-stretch rounded-sm shrink-0"
        style={{ backgroundColor: project?.color ?? "var(--text-color-kumo-placeholder)" }}
      />
      {compact ? (
        <>
          <span className={`truncate flex-1 min-w-0 ${tone}`}>{displayTitle(task)}</span>
          {task.subtasks && <SubtaskProgress counts={task.subtasks} ringOnly />}
        </>
      ) : (
        <div className="flex-1 min-w-0">
          <div className="flex items-start gap-1">
            <StatusPickerButton task={task} size={11} className="mt-[2.5px]" />
            <span className={`flex-1 min-w-0 line-clamp-2 break-words leading-4 ${tone}`}>
              {displayTitle(task)}
            </span>
            {(task.subtasks || isRecurring(task) || task.priority !== "none") && (
              <span className="mt-[2.5px] flex shrink-0 items-center gap-1">
                {task.subtasks && <SubtaskProgress counts={task.subtasks} ringOnly />}
                {isRecurring(task) && (
                  <span className="text-kumo-subtle" title="Repeats" role="img" aria-label="Repeats">
                    <RecurrenceIcon size={11} />
                  </span>
                )}
                {task.priority !== "none" && <PriorityIcon priority={task.priority} size={11} />}
              </span>
            )}
          </div>
          {task.parent && (
            <ParentChip
              parent={task.parent}
              variant="line"
              className="mt-0.5 hidden pl-[15px] group-hover:flex group-focus-within:flex"
            />
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Folds a day's closed tasks into one "N done" row; expanding it lists them
 * under the open ones.
 */
export function ClosedTasksToggle({
  tasks,
  expanded,
  onToggle
}: {
  tasks: Entity[];
  expanded: boolean;
  onToggle: () => void;
}) {
  const rejected = tasks.filter((t) => t.status === "rejected").length;
  const done = tasks.length - rejected;
  const detail = [`${done} done`, rejected > 0 && `${rejected} cancelled`].filter(Boolean).join(" · ");
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={expanded}
      title={detail}
      className="w-full flex items-center gap-1.5 px-1.5 py-1 rounded text-xxs text-kumo-subtle hover:bg-kumo-fill hover:text-kumo-default transition-colors"
    >
      <CheckCircleIcon size={12} weight="fill" className="shrink-0 text-kumo-success" />
      <span className="flex-1 text-left tabular-nums">
        {rejected > 0 ? `${tasks.length} closed` : `${done} done`}
      </span>
      <CaretDownIcon size={10} className={`shrink-0 transition-transform ${expanded ? "" : "-rotate-90"}`} />
    </button>
  );
}

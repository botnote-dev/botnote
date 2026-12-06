import { exactTime } from "../../lib/time";
import { AssigneeButton } from "../tasks/Assignee";
import { Button } from "@cloudflare/kumo/components/button";
import { CaretLeftIcon, CaretRightIcon, PlusIcon } from "@phosphor-icons/react";
import { format } from "date-fns";
import { useState } from "react";
import { useUpdateEntity } from "../../api/hooks";
import type { Entity, Project } from "../../api/types";
import { useDrawer } from "../../hooks/useDrawer";
import { displayTitle, isUntitled } from "../../lib/entityTitle";
import { TagChip } from "../TagChip";
import { ParentChip, SubtaskProgress } from "../tasks/hierarchy";
import { PriorityIcon, RecurrenceIcon, StatusCircle } from "../tasks/icons";
import { isRecurring, isTaskOverdue } from "../tasks/utils";
import { StatusPickerButton } from "../tasks/StatusPickerButton";
import { useModals } from "../../state/modals";
import {
  groupByColumn,
  isCollapsed,
  TASK_COLUMNS,
  type CollapsedColumns,
  type ColumnStatus
} from "./taskColumns";

export function KanbanBoard({
  tasks,
  project,
  collapsed,
  onToggleColumn
}: {
  tasks: Entity[];
  project: Project;
  collapsed: CollapsedColumns;
  onToggleColumn: (status: ColumnStatus) => void;
}) {
  const update = useUpdateEntity();
  const { open } = useModals();
  const byStatus = groupByColumn(tasks);

  return (
    <div className="h-full overflow-x-auto overflow-y-hidden scrollbar-thin">
      <div className="h-full flex gap-3 p-3 min-w-max md:min-w-0">
        {TASK_COLUMNS.map((col) => (
          <KanbanColumn
            key={col.status}
            status={col.status}
            label={col.label}
            tasks={byStatus[col.status]}
            project={project}
            collapsed={isCollapsed(collapsed, col.status)}
            onToggle={col.finished ? () => onToggleColumn(col.status) : undefined}
            onDropTask={(id) => update.mutate({ id, fields: { status: col.status } })}
            onAdd={() => open({ kind: "quick-create", projectId: project.id })}
            initialLimit={col.status === "done" ? 8 : undefined}
          />
        ))}
      </div>
    </div>
  );
}

function KanbanColumn({
  status,
  label,
  tasks,
  project,
  collapsed,
  onToggle,
  onDropTask,
  onAdd,
  initialLimit
}: {
  status: string;
  label: string;
  tasks: Entity[];
  project: Project;
  collapsed: boolean;
  /** Absent on columns that cannot fold. */
  onToggle?: () => void;
  onDropTask: (id: string) => void;
  onAdd: () => void;
  initialLimit?: number;
}) {
  const [over, setOver] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const limited = initialLimit != null && !showAll ? tasks.slice(0, initialLimit) : tasks;
  const hiddenCount = tasks.length - limited.length;
  const dropProps = {
    onDragOver: (e: React.DragEvent) => {
      e.preventDefault();
      if (!over) setOver(true);
    },
    onDragLeave: (e: React.DragEvent) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false);
    },
    onDrop: (e: React.DragEvent) => {
      e.preventDefault();
      setOver(false);
      const id = e.dataTransfer.getData("text/task-id");
      if (id && !tasks.some((t) => t.id === id)) onDropTask(id);
    }
  };
  const surface = over ? "border-kumo-brand bg-kumo-brand-tint/40" : "border-kumo-line bg-kumo-recessed";

  if (collapsed && onToggle) {
    return (
      <button
        type="button"
        data-column={status}
        aria-expanded={false}
        aria-label={`Expand ${label} (${tasks.length})`}
        title={`${tasks.length} ${label.toLowerCase()} · click to expand, or drop a task here`}
        onClick={onToggle}
        className={`group w-11 shrink-0 flex flex-col items-center gap-2 rounded-lg border py-2.5 transition-colors hover:border-kumo-brand ${surface}`}
        {...dropProps}
      >
        <StatusCircle status={status} size={12} />
        <span className="text-xxs tabular-nums text-kumo-subtle">{tasks.length}</span>
        <span className="text-xs font-semibold text-kumo-subtle [writing-mode:vertical-rl] group-hover:text-kumo-default">
          {label}
        </span>
        <CaretRightIcon size={12} className="mt-auto text-kumo-placeholder group-hover:text-kumo-default" />
      </button>
    );
  }

  return (
    <div
      data-column={status}
      className={`w-72 shrink-0 md:w-auto md:min-w-64 md:max-w-[30rem] md:flex-1 md:shrink flex flex-col rounded-lg border ${surface} transition-colors`}
      {...dropProps}
    >
      <div className="px-3 h-9 flex items-center justify-between border-b border-kumo-line">
        <div className="flex items-center gap-2">
          <StatusCircle status={status} size={12} />
          <span className="text-xs font-semibold text-kumo-default">{label}</span>
          <span
            className="text-xxs text-kumo-subtle tabular-nums"
            title={`${tasks.length} ${label.toLowerCase()}`}
          >
            {tasks.length}
          </span>
        </div>
        <div className="flex items-center gap-0.5">
          <Button
            variant="ghost"
            size="xs"
            shape="square"
            icon={<PlusIcon size={12} />}
            aria-label={`Add ${label} task`}
            title="Add task"
            className="size-5 text-kumo-subtle hover:text-kumo-brand"
            onClick={onAdd}
          />
          {onToggle && (
            <Button
              variant="ghost"
              size="xs"
              shape="square"
              icon={<CaretLeftIcon size={12} />}
              aria-label={`Collapse ${label}`}
              aria-expanded
              title={`Collapse ${label}`}
              className="size-5 text-kumo-subtle hover:text-kumo-default"
              onClick={onToggle}
            />
          )}
        </div>
      </div>
      <div className="flex-1 overflow-y-auto scrollbar-thin p-2 space-y-1.5">
        {tasks.length === 0 ? (
          <div className="text-xxs text-kumo-placeholder text-center py-4">No tasks</div>
        ) : (
          <>
            {limited.map((t) => (
              <KanbanCard key={t.id} task={t} project={project} />
            ))}
            {hiddenCount > 0 && (
              <Button
                variant="ghost"
                size="xs"
                className="w-full justify-center text-kumo-subtle"
                onClick={() => setShowAll(true)}
              >
                Show all {tasks.length}
              </Button>
            )}
            {showAll && initialLimit != null && tasks.length > initialLimit && (
              <Button
                variant="ghost"
                size="xs"
                className="w-full justify-center text-kumo-subtle"
                onClick={() => setShowAll(false)}
              >
                Show latest {initialLimit}
              </Button>
            )}
          </>
        )}
      </div>
    </div>
  );
}

function KanbanCard({ task, project }: { task: Entity; project: Project }) {
  const drawer = useDrawer();
  const overdue = isTaskOverdue(task);
  const idLabel = task.sequenceId ? `${project.key}-${task.sequenceId}` : null;
  const visibleDate = task.status === "done" ? (task.completedAt ?? task.updatedAt) : task.dueAt;
  const visibleDateLabel = task.status === "done" ? "Completed" : "Due";

  return (
    <div
      draggable
      onDragStart={(e) => {
        e.dataTransfer.setData("text/task-id", task.id);
        e.dataTransfer.effectAllowed = "move";
      }}
      onClick={() => drawer.open(task.id)}
      className="group bg-kumo-base border border-kumo-line rounded-lg p-2.5 shadow-xs cursor-grab active:cursor-grabbing hover:border-kumo-brand transition-colors"
    >
      {task.parent && <ParentChip parent={task.parent} variant="line" className="mb-1" />}
      <div className="flex items-start gap-1.5">
        <StatusPickerButton task={task} size={13} className="mt-0.5" />
        <span
          className={`flex-1 min-w-0 text-sm leading-snug ${
            // No strikethrough here: the Done column already says it, and a
            // whole column of struck text is unreadable.
            task.status === "done" || task.status === "rejected"
              ? "text-kumo-subtle"
              : isUntitled(task)
                ? "italic text-kumo-subtle"
                : "text-kumo-default"
          }`}
        >
          {displayTitle(task)}
        </span>
        {isRecurring(task) && (
          <RecurrenceIcon size={11} className="text-kumo-subtle mt-0.5" />
        )}
        <PriorityIcon priority={task.priority} size={11} />
      </div>
      {/* Key and date never wrap or shrink; long tags ellipsize instead. */}
      <div className="mt-1.5 flex items-center gap-2 overflow-hidden text-xxs text-kumo-subtle">
        {idLabel && (
          <span className="font-mono tabular-nums shrink-0 whitespace-nowrap">{idLabel}</span>
        )}
        {visibleDate && (
          <span
            className={`tabular-nums shrink-0 whitespace-nowrap ${
              overdue ? "text-kumo-danger font-medium" : ""
            }`}
            title={`${visibleDateLabel} ${exactTime(visibleDate)}`}
          >
            {format(new Date(visibleDate), "MMM d")}
          </span>
        )}
        {task.subtasks && <SubtaskProgress counts={task.subtasks} />}
        {task.tags.slice(0, 2).map((t) => (
          <TagChip key={t} tag={t} className="py-0 text-[10px]" />
        ))}
        <AssigneeButton task={task} size={16} className="ml-auto" />
      </div>
    </div>
  );
}

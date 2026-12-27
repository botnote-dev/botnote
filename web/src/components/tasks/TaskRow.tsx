import { Badge } from "@cloudflare/kumo/components/badge";
import { DropdownMenu } from "@cloudflare/kumo/components/dropdown";
import { TrashIcon } from "../../icons";
import { format } from "date-fns";
import { useUpdateEntity } from "../../api/hooks";
import type { Entity, Priority, Project } from "../../api/types";
import { useDrawer } from "../../hooks/useDrawer";
import { useUndoableDelete } from "../../hooks/useUndoableDelete";
import { displayTitle, isUntitled } from "../../lib/entityTitle";
import { projectInk } from "../ProjectIcon";
import { TagChip } from "../TagChip";
import { AssigneeButton } from "./Assignee";
import { ParentChip, SubtaskProgress } from "./hierarchy";
import { PriorityIcon, PRIORITY_LABEL, RecurrenceIcon } from "./icons";
import { StatusPickerButton } from "./StatusPickerButton";
import { isRecurring, isTaskOverdue } from "./utils";
import { exactTime } from "../../lib/time";

const PRIORITY_OPTIONS: Priority[] = ["urgent", "high", "medium", "low", "none"];

/**
 * One task as a list row. From `sm` up it is a single line. Below that the
 * title takes the first line at full width and key, date, priority and the
 * rest move to a second line. `compact` (the Backlog rail) is always one line.
 */
export function TaskRow({
  task,
  project,
  showProject = true,
  compact = false,
  draggable = false,
  showDate = true,
  colorKey = false
}: {
  task: Entity;
  project?: Project;
  showProject?: boolean;
  compact?: boolean;
  draggable?: boolean;
  /** Off where the heading already says the day, so the column does not repeat it. */
  showDate?: boolean;
  /** The key in its project's colour, for lists that mix projects. */
  colorKey?: boolean;
}) {
  const drawer = useDrawer();
  const update = useUpdateEntity();
  const deleteWithUndo = useUndoableDelete();

  const idLabel = project && task.sequenceId ? `${project.key}-${task.sequenceId}` : null;
  const overdue = isTaskOverdue(task);
  const recurring = isRecurring(task);
  const visibleDate = task.status === "done" ? (task.completedAt ?? task.updatedAt) : task.dueAt;
  const visibleDateLabel = task.status === "done" ? "Completed" : "Due";
  const blocked = task.blockedBy && task.blockedBy.length > 0 && task.status !== "done";

  const titleTone =
    task.status === "done"
      ? "text-kumo-subtle line-through"
      : task.status === "rejected"
        ? "text-kumo-subtle"
        : isUntitled(task)
          ? "text-kumo-subtle italic"
          : "text-kumo-default";

  return (
    <div
      draggable={draggable || undefined}
      onDragStart={
        draggable
          ? (e) => {
              e.dataTransfer.setData("text/task-id", task.id);
              e.dataTransfer.effectAllowed = "move";
            }
          : undefined
      }
      className={`group flex cursor-pointer gap-2 rounded-md px-2 transition-colors hover:bg-kumo-tint ${
        compact
          ? "h-7 items-center text-xs"
          : "items-start py-2 text-sm sm:h-9 sm:items-center sm:py-0"
      } ${draggable ? "active:cursor-grabbing" : ""}`}
      onClick={() => drawer.open(task.id)}
    >
      <StatusPickerButton task={task} className={compact ? "" : "max-sm:mt-px"} />

      <div className={compact ? "contents" : "min-w-0 flex-1 sm:contents"}>
        <span className={`flex min-w-0 items-center gap-2 sm:order-2 ${compact ? "flex-1" : "sm:flex-1"}`}>
          <span className={`min-w-0 truncate ${titleTone}`}>{displayTitle(task)}</span>
          {!compact && task.subtasks && (
            <span className="hidden sm:contents">
              <SubtaskProgress counts={task.subtasks} />
            </span>
          )}
        </span>

        <div
          className={
            compact
              ? "contents"
              : "mt-0.5 flex h-5 min-w-0 items-center gap-2 overflow-hidden sm:contents"
          }
        >
          {!compact && (
            <span
              title={idLabel ? `${idLabel} · ${project?.name}` : undefined}
              style={colorKey && project ? { color: projectInk(project.color) } : undefined}
              className="shrink-0 truncate font-mono text-2xs tabular-nums text-kumo-subtle max-sm:empty:hidden sm:order-1 sm:w-[10ch]">
              {idLabel}
            </span>
          )}

          {showDate && visibleDate && (
            <span
              className={`text-2xs tabular-nums shrink-0 sm:order-6 ${compact ? "" : "sm:w-12"} ${overdue ? "text-kumo-danger font-medium" : "text-kumo-subtle"}`}
              title={`${visibleDateLabel} ${exactTime(visibleDate)}`}
            >
              {format(new Date(visibleDate), "MMM d")}
            </span>
          )}
          {showDate && !visibleDate && !compact && <span aria-hidden className="hidden w-12 shrink-0 sm:order-6 sm:block" />}

          <DropdownMenu>
            <DropdownMenu.Trigger
              render={
                <button
                  className="shrink-0 p-0.5 -m-0.5 rounded hover:bg-kumo-fill sm:order-7"
                  onClick={(e) => e.stopPropagation()}
                  title={`Priority: ${PRIORITY_LABEL[task.priority]}`}
                  aria-label={`Priority: ${PRIORITY_LABEL[task.priority]}`}
                >
                  <PriorityIcon priority={task.priority} />
                </button>
              }
            />
            <DropdownMenu.Content align="end" onClick={(e) => e.stopPropagation()}>
              <DropdownMenu.RadioGroup
                value={task.priority}
                onValueChange={(p) => {
                  if (p === task.priority) return;
                  update.mutate({ id: task.id, fields: { priority: p as Priority } });
                }}
              >
                {PRIORITY_OPTIONS.map((p) => (
                  <DropdownMenu.RadioItem key={p} value={p} closeOnClick className="gap-2">
                    <PriorityIcon priority={p} size={12} />
                    <span>{PRIORITY_LABEL[p]}</span>
                    <DropdownMenu.RadioItemIndicator />
                  </DropdownMenu.RadioItem>
                ))}
              </DropdownMenu.RadioGroup>
            </DropdownMenu.Content>
          </DropdownMenu>

          {!compact && task.subtasks && (
            <span className="contents sm:hidden">
              <SubtaskProgress counts={task.subtasks} />
            </span>
          )}

          {blocked && (
            <Badge variant="warning" className="shrink-0 px-1.5 py-0 text-2xs sm:order-4">
              <span title={`Blocked by ${task.blockedBy!.map((b) => `${b.ref} ${b.title}`).join(", ")}`}>
                blocked
              </span>
            </Badge>
          )}

          {recurring && (
            <span className="shrink-0 text-kumo-subtle sm:order-4" title="Repeats" role="img" aria-label="Repeats">
              <RecurrenceIcon size={12} />
            </span>
          )}

          {/* Compact rows (backlog rail) give every pixel to the title. */}
          {!compact && task.parent && <ParentChip parent={task.parent} className="sm:order-3" />}

          {!compact &&
            task.tags[0] && (
              // One tag, so the title keeps the row; the tooltip has them all. It darkens on
              // hover, or it would vanish into the row's own hover colour.
              <TagChip tag={task.tags[0]} title={task.tags.join(", ")} className="max-w-24 group-hover:bg-kumo-fill dark:group-hover:bg-kumo-interact sm:order-3" />
            )}

          {showProject && project && compact && (
            <span className="font-mono text-2xs text-kumo-subtle shrink-0 sm:order-3">{project.key}</span>
          )}

          {!compact && <AssigneeButton task={task} size={16} className="ml-auto sm:order-5 sm:ml-0" />}
        </div>
      </div>

      {/* Ordered beside the title, so its hidden width reads as the title's own
          slack and the last column stays flush with the edge of the list. */}
      <button
        type="button"
        className={`shrink-0 p-1 -m-1 rounded text-kumo-subtle opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 hover:bg-kumo-danger-tint hover:text-kumo-danger sm:order-2 ${
          // Touch screens have no hover, so the button would be an invisible
          // target eating title width; deleting stays available in the drawer.
          compact ? "" : "hidden sm:block"
        }`}
        onClick={(e) => {
          e.stopPropagation();
          deleteWithUndo(task);
        }}
        title="Delete"
        aria-label="Delete task"
      >
        <TrashIcon size={12} />
      </button>
    </div>
  );
}

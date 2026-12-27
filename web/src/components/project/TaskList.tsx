import { Button } from "@cloudflare/kumo/components/button";
import { CaretDownIcon, PlusIcon } from "../../icons";
import type { Entity, Project } from "../../api/types";
import { useModals } from "../../state/modals";
import { StatusCircle } from "../tasks/icons";
import { TaskRow } from "../tasks/TaskRow";
import {
  groupByColumn,
  isCollapsed,
  TASK_COLUMNS,
  type CollapsedColumns,
  type ColumnStatus
} from "./taskColumns";

/** A project's tasks as one list grouped by status; every group folds, finished ones start folded. */
export function TaskList({
  tasks,
  project,
  collapsed,
  onToggleGroup
}: {
  tasks: Entity[];
  project: Project;
  collapsed: CollapsedColumns;
  onToggleGroup: (status: ColumnStatus) => void;
}) {
  const { open } = useModals();
  const byStatus = groupByColumn(tasks);

  return (
    <div className="h-full overflow-y-auto scrollbar-thin">
      <div className="mx-auto max-w-4xl space-y-3 px-3 py-3 sm:px-4 sm:py-4">
        {TASK_COLUMNS.map((col) => {
          const rows = byStatus[col.status];
          const folded = isCollapsed(collapsed, col.status);
          const panelId = `project-tasks-${col.status}`;
          return (
            <section
              key={col.status}
              aria-label={col.label}
              className="panel"
            >
              <div className="flex h-8 items-center pr-1">
                <button
                  type="button"
                  aria-expanded={!folded}
                  aria-controls={panelId}
                  onClick={() => onToggleGroup(col.status)}
                  className="flex h-full min-w-0 flex-1 items-center gap-2 rounded-md px-2 text-left transition-colors hover:bg-kumo-tint"
                >
                  {/* The chevron and the circle stand over the circle and key columns of the rows. */}
                  <span className="grid size-3.5 shrink-0 place-items-center">
                    <CaretDownIcon
                      size={12}
                      className={`text-kumo-subtle transition-transform ${folded ? "-rotate-90" : ""}`}
                    />
                  </span>
                  <StatusCircle status={col.status} />
                  <span className="text-xs font-semibold text-kumo-default">{col.label}</span>
                  <span
                    className="text-xs tabular-nums text-kumo-subtle"
                    title={`${rows.length} ${col.label.toLowerCase()}`}
                  >
                    {rows.length}
                  </span>
                </button>
                {!col.finished && (
                  <Button
                    variant="ghost"
                    size="xs"
                    shape="square"
                    icon={<PlusIcon size={12} />}
                    aria-label={`Add ${col.label} task`}
                    title="Add task"
                    className="size-5 text-kumo-subtle hover:text-kumo-brand"
                    onClick={() => open({ kind: "quick-create", projectId: project.id })}
                  />
                )}
              </div>
              {!folded && (
                <div id={panelId} className="enter-rise mt-0.5">
                  {rows.length === 0 ? (
                    <div className="px-2 py-2 text-xs text-kumo-placeholder">No tasks</div>
                  ) : (
                    rows.map((t) => <TaskRow key={t.id} task={t} project={project} showProject={false} />)
                  )}
                </div>
              )}
            </section>
          );
        })}
      </div>
    </div>
  );
}

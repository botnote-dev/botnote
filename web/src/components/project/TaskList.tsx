import { Button } from "@cloudflare/kumo/components/button";
import { CaretDownIcon, PlusIcon } from "@phosphor-icons/react";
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
              className="overflow-hidden rounded-lg border border-kumo-line bg-kumo-base"
            >
              <div className={`flex h-9 items-center bg-kumo-tint/40 pr-2 ${folded ? "" : "border-b border-kumo-hairline"}`}>
                <button
                  type="button"
                  aria-expanded={!folded}
                  aria-controls={panelId}
                  onClick={() => onToggleGroup(col.status)}
                  className="flex h-full min-w-0 flex-1 items-center gap-2 px-3 text-left hover:bg-kumo-tint"
                >
                  <CaretDownIcon
                    size={10}
                    className={`shrink-0 text-kumo-subtle transition-transform ${folded ? "-rotate-90" : ""}`}
                  />
                  <StatusCircle status={col.status} size={12} />
                  <span className="text-xs font-semibold text-kumo-default">{col.label}</span>
                  <span
                    className="text-xxs tabular-nums text-kumo-subtle"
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
                <div id={panelId} className="[&>*:last-child]:border-b-0">
                  {rows.length === 0 ? (
                    <div className="px-3 py-3 text-xs text-kumo-placeholder">No tasks</div>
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

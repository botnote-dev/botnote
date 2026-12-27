import type { ReactNode } from "react";
import type { Project } from "../api/types";
import { ProjectIcon, ProjectKey } from "./ProjectIcon";

/**
 * The line above a project's tasks. It repeats the first columns of TaskRow
 * (14px mark, key, title), so mark, key and name each sit on one edge with the
 * rows below. `compact` matches the one-line rail rows, which have no key column.
 */
export function ProjectGroupHeader({
  project,
  label = "No project",
  count,
  compact = false,
  className = ""
}: {
  project?: Project;
  /** Shown when the group is not a project. */
  label?: ReactNode;
  count: number;
  compact?: boolean;
  className?: string;
}) {
  return (
    <div className={`flex h-7 items-center gap-2 px-2 text-2xs ${className}`}>
      {project ? (
        <>
          <span className="grid size-3.5 shrink-0 place-items-center">
            <ProjectIcon color={project.color} icon={project.icon} size={12} />
          </span>
          <ProjectKey project={project} className={`shrink-0 ${compact ? "" : "sm:w-[10ch]"}`} />
          <span className="truncate text-kumo-subtle">{project.name}</span>
        </>
      ) : (
        <span className="truncate text-kumo-subtle">{label}</span>
      )}
      <span className="ml-auto tabular-nums text-kumo-placeholder" title={`${count} ${count === 1 ? "task" : "tasks"}`}>
        {count}
      </span>
    </div>
  );
}

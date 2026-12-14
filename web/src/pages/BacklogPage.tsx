import { TrayIcon } from "@phosphor-icons/react";
import { useMemo } from "react";
import type { Entity, Project } from "../api/types";
import { useProjects, useTasksRange } from "../api/hooks";
import { ProjectIcon, ProjectKey } from "../components/ProjectIcon";
import { AssigneeFilter } from "../components/tasks/AssigneeFilter";
import { TaskRow } from "../components/tasks/TaskRow";
import { projectLookup } from "../components/tasks/utils";
import { useModals } from "../state/modals";
import { usePageTitle } from "../lib/pageTitle";

const PRIORITY_ORDER: Record<string, number> = {
  urgent: 0,
  high: 1,
  medium: 2,
  low: 3,
  none: 4
};

export function BacklogPage() {
  usePageTitle("Backlog");
  const { data: tasksData, isLoading } = useTasksRange({
    includeBacklog: true,
    includeDone: false
  });
  const { data: projects } = useProjects();
  const projectMap = useMemo(() => projectLookup(projects), [projects]);
  const { open: openModal } = useModals();

  const groups = useMemo(() => groupBacklogTasks(tasksData?.backlog ?? [], projectMap), [
    tasksData,
    projectMap
  ]);
  const totalCount = groups.reduce((sum, group) => sum + group.tasks.length, 0);

  return (
    <div className="h-full overflow-y-auto scrollbar-thin">
      <div className="page-frame max-w-3xl space-y-4">
        <header className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <TrayIcon size={18} className="text-kumo-brand" />
          <h1 className="text-xl font-semibold">Backlog</h1>
          <span className="order-last w-full text-xs text-kumo-subtle sm:order-none sm:w-auto">Tasks without a due date</span>
          <div className="ml-auto"><AssigneeFilter /></div>
        </header>

        {isLoading ? (
          <div className="text-sm text-kumo-subtle">Loading…</div>
        ) : totalCount === 0 ? (
          <div className="border border-dashed border-kumo-line rounded-md p-8 text-center">
            <div className="text-sm text-kumo-subtle">Backlog empty.</div>
            {projects && projects.length > 0 && (
              <button
                className="mt-2 text-xs text-kumo-brand hover:underline"
                onClick={() => openModal({ kind: "quick-create" })}
              >
                + capture something
              </button>
            )}
          </div>
        ) : (
          <div className="space-y-3">
            {groups.map(({ projectId, project, tasks }) => (
              <section
                key={projectId ?? "_none"}
                className="border border-kumo-line rounded-md bg-kumo-base overflow-hidden"
              >
                <div className="px-3 py-1.5 border-b border-kumo-hairline bg-kumo-tint/40 flex items-center gap-1.5 text-xxs">
                  {project ? (
                    <>
                      <ProjectIcon color={project.color} icon={project.icon} size={10} />
                      <ProjectKey project={project} className="shrink-0" />
                      <span className="text-kumo-subtle truncate">{project.name}</span>
                    </>
                  ) : (
                    <span className="text-kumo-placeholder">no project</span>
                  )}
                  <span className="text-kumo-placeholder ml-auto tabular-nums">{tasks.length}</span>
                </div>
                {tasks.map((task) => (
                  <TaskRow
                    key={task.id}
                    task={task}
                    project={task.projectId ? projectMap.get(task.projectId) : undefined}
                  />
                ))}
              </section>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function groupBacklogTasks(tasks: Entity[], projectMap: Map<string, Project>) {
  const grouped = new Map<string | null, Entity[]>();
  for (const task of tasks) {
    const projectId = task.projectId ?? null;
    if (!grouped.has(projectId)) grouped.set(projectId, []);
    grouped.get(projectId)!.push(task);
  }

  return Array.from(grouped.entries())
    .map(([projectId, rows]) => ({
      projectId,
      project: projectId ? projectMap.get(projectId) : undefined,
      tasks: rows.slice().sort(compareBacklogTasks)
    }))
    .sort((a, b) => {
      if (!a.project && !b.project) return 0;
      if (!a.project) return 1;
      if (!b.project) return -1;
      return a.project.key.localeCompare(b.project.key);
    });
}

function compareBacklogTasks(a: Entity, b: Entity): number {
  const priorityDiff = (PRIORITY_ORDER[a.priority] ?? 5) - (PRIORITY_ORDER[b.priority] ?? 5);
  if (priorityDiff !== 0) return priorityDiff;
  return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
}

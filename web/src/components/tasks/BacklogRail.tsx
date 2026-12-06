import { Badge } from "@cloudflare/kumo/components/badge";
import { Button } from "@cloudflare/kumo/components/button";
import { ArrowLineRightIcon, TrayIcon } from "@phosphor-icons/react";
import { useMemo, useState } from "react";
import { useProjects, useTasksRange, useUpdateEntity } from "../../api/hooks";
import type { Entity, Project } from "../../api/types";
import { TaskRow } from "./TaskRow";
import { sortTasks, type TaskSort } from "./sorting";
import { projectLookup } from "./utils";

export function BacklogRail({
  projectIds,
  sort,
  collapsed,
  onToggle
}: {
  projectIds: string[] | null;
  sort: TaskSort;
  collapsed: boolean;
  onToggle: () => void;
}) {
  const { data: tasksData } = useTasksRange({
    projectIds: projectIds ?? null,
    includeBacklog: true,
    includeDone: false
  });
  const { data: projects } = useProjects();
  const projectMap = useMemo(() => projectLookup(projects), [projects]);
  const backlogTasks = (tasksData?.backlog ?? []).filter((t) => t.status !== "rejected");

  // Group by project so rows don't need per-row project keys.
  const groups = useMemo(() => {
    const byProject = new Map<string | null, Entity[]>();
    for (const t of backlogTasks) {
      const key = t.projectId ?? null;
      const list = byProject.get(key);
      if (list) list.push(t);
      else byProject.set(key, [t]);
    }
    const entries: { project: Project | undefined; tasks: Entity[] }[] = [];
    for (const [pid, tasks] of byProject) {
      entries.push({ project: pid ? projectMap.get(pid) : undefined, tasks: sortTasks(tasks, sort, projectMap) });
    }
    entries.sort((a, b) => {
      if (!a.project) return 1;
      if (!b.project) return -1;
      return a.project.key.localeCompare(b.project.key);
    });
    return entries;
  }, [backlogTasks, projectMap, sort]);

  // Dropping a task here takes its due date away, which is what puts it in the Backlog.
  const update = useUpdateEntity();
  const [dropTarget, setDropTarget] = useState(false);
  const dropProps = {
    onDragOver: (e: React.DragEvent) => {
      e.preventDefault();
      if (!dropTarget) setDropTarget(true);
    },
    onDragLeave: (e: React.DragEvent) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropTarget(false);
    },
    onDrop: (e: React.DragEvent) => {
      e.preventDefault();
      setDropTarget(false);
      const id = e.dataTransfer.getData("text/task-id");
      if (!id || backlogTasks.some((t) => t.id === id)) return;
      update.mutate({ id, fields: { dueAt: null } });
    }
  };

  if (collapsed) {
    return (
      <button
        type="button"
        className={`group flex w-9 shrink-0 flex-col items-center gap-2 border-l border-kumo-line pt-2.5 transition-colors hover:bg-kumo-fill ${
          dropTarget ? "bg-kumo-brand-tint ring-2 ring-inset ring-kumo-brand" : "bg-kumo-tint"
        }`}
        onClick={onToggle}
        {...dropProps}
        title="Expand Backlog (tasks without a due date)"
        aria-label={`Expand Backlog (${backlogTasks.length})`}
      >
        <TrayIcon size={16} className="text-kumo-subtle group-hover:text-kumo-default" />
        {backlogTasks.length > 0 && (
          <Badge variant="outline" className="px-1.5 py-0 text-[10px] tabular-nums">
            {backlogTasks.length}
          </Badge>
        )}
      </button>
    );
  }

  return (
    <aside
      aria-label="Backlog"
      className={`shrink-0 w-72 border-l border-kumo-line flex flex-col transition-colors ${
        dropTarget ? "bg-kumo-brand-tint ring-2 ring-inset ring-kumo-brand" : "bg-kumo-base"
      }`}
      {...dropProps}
    >
      <div className="px-3 h-9 flex items-center justify-between border-b border-kumo-hairline">
        <div className="flex items-center gap-2 text-kumo-subtle">
          <TrayIcon size={14} />
          <h2 className="text-xs font-semibold text-kumo-default">Backlog</h2>
          <span
            className="text-xxs text-kumo-subtle tabular-nums"
            title={`${backlogTasks.length} tasks without a due date`}
          >
            {backlogTasks.length}
          </span>
        </div>
        <Button
          variant="ghost"
          size="sm"
          shape="square"
          icon={<ArrowLineRightIcon size={14} />}
          aria-label="Collapse Backlog"
          className="text-kumo-subtle"
          onClick={onToggle}
        />
      </div>
      <div className="flex-1 overflow-y-auto scrollbar-thin">
        {backlogTasks.length === 0 ? (
          <div className="text-xs text-kumo-subtle text-center py-8 px-4">
            No tasks without due date.
            <div className="text-kumo-placeholder mt-1">Tasks without due date appear here.</div>
          </div>
        ) : (
          groups.map(({ project, tasks }) => (
            <div key={project?.id ?? "none"}>
              <div className="sticky top-0 z-10 flex items-center gap-1.5 px-3 py-1 bg-kumo-tint border-b border-kumo-hairline">
                <span
                  className="font-mono text-xxs font-medium tabular-nums"
                  style={project ? { color: project.color } : undefined}
                >
                  {project?.key ?? "—"}
                </span>
                <span className="text-xxs text-kumo-subtle truncate">
                  {project?.name ?? "No project"}
                </span>
                <span className="ml-auto text-xxs text-kumo-placeholder tabular-nums" title={`${tasks.length} tasks`}>{tasks.length}</span>
              </div>
              {tasks.map((t) => (
                <TaskRow key={t.id} task={t} project={project} showProject={false} compact draggable />
              ))}
            </div>
          ))
        )}
      </div>
    </aside>
  );
}

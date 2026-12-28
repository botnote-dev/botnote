import {
  CaretDownIcon,
  CaretRightIcon,
  SquaresFourIcon,
  KanbanIcon
} from "../icons";
import { Link } from "react-router-dom";
import { useProjects, useRecent, useTasksRange } from "../api/hooks";
import type { Project, ProjectStatus } from "../api/types";
import { EmptyState } from "../components/EmptyState";
import { KindBadge } from "../components/KindBadge";
import { ProjectIcon } from "../components/ProjectIcon";
import { Timestamp } from "../components/Timestamp";
import { useDrawer } from "../hooks/useDrawer";
import { useIsMobile } from "../hooks/useIsMobile";
import { usePersistedState } from "../hooks/usePersistedState";
import { isTaskOverdue } from "../components/tasks/utils";
import { displayTitle, isUntitled } from "../lib/entityTitle";
import { actorText } from "../lib/actor";
import { PROJECT_STATUS_GROUPS, PROJECT_STATUS_LABEL } from "../lib/projectStatus";
import { usePageTitle } from "../lib/pageTitle";

const DEFAULT_COLLAPSED_GROUPS: Partial<Record<ProjectStatus, boolean>> = {
  archived: true
};

export function OverviewPage() {
  const mobile = useIsMobile();
  usePageTitle("Overview");
  const { data: projects } = useProjects({ includeArchived: true });
  const { data: recent } = useRecent({ limit: 20 });
  // One workspace-wide query feeds every card's open/overdue counts.
  const { data: openTasks } = useTasksRange({ includeBacklog: true, includeDone: false }, { everyone: true });
  const drawer = useDrawer();

  const counts = new Map<string, { open: number; overdue: number }>();
  if (openTasks) {
    const now = new Date();
    const all = [...openTasks.scheduled, ...openTasks.overdue, ...openTasks.backlog];
    for (const t of all) {
      if (!t.projectId || t.status === "rejected") continue;
      const c = counts.get(t.projectId) ?? { open: 0, overdue: 0 };
      c.open += 1;
      if (isTaskOverdue(t, now)) c.overdue += 1;
      counts.set(t.projectId, c);
    }
  }
  const [collapsedGroups, setCollapsedGroups] = usePersistedState<Partial<Record<ProjectStatus, boolean>>>(
    "botnote.workspace.projectGroups.collapsed",
    DEFAULT_COLLAPSED_GROUPS
  );
  const projectGroups = PROJECT_STATUS_GROUPS.map((status) => ({
    status,
    projects: (projects ?? []).filter((p) => p.status === status)
  })).filter((group) => group.projects.length > 0);
  const groupCollapsed = (status: ProjectStatus) =>
    collapsedGroups[status] ?? DEFAULT_COLLAPSED_GROUPS[status] ?? false;
  const toggleGroup = (status: ProjectStatus) => {
    const collapsed = groupCollapsed(status);
    setCollapsedGroups({ ...collapsedGroups, [status]: !collapsed });
  };

  return (
    <div className="h-full overflow-y-auto scrollbar-thin">
      <div className="page-frame max-w-5xl space-y-8">
        <header>
          <h1 className="flex items-center gap-3 text-xl font-semibold">
            <SquaresFourIcon size={18} className="text-kumo-brand" /> Overview
          </h1>
        </header>

        <section className="space-y-5">
          <div className="mb-3 flex items-baseline gap-2">
            <h2 className="text-lg font-semibold text-kumo-default">Projects</h2>
            <span className="text-2xs tabular-nums text-kumo-placeholder">{projects?.length ?? 0}</span>
          </div>
          {projects && projects.length === 0 ? (
            <EmptyState icon={KanbanIcon} title="No projects yet.">
              Create one with the + next to Projects in the sidebar.
            </EmptyState>
          ) : (
            projectGroups.map((group) => (
              <ProjectGroup
                key={group.status}
                status={group.status}
                projects={group.projects}
                counts={counts}
                collapsed={groupCollapsed(group.status)}
                onToggle={() => toggleGroup(group.status)}
              />
            ))
          )}
        </section>

        <section>
          <div className="flex items-center gap-2 mb-3 text-kumo-subtle">
            <h2 className="text-lg font-semibold text-kumo-default">Recent activity</h2>
          </div>
          {recent && recent.length === 0 ? (
            <div className="text-sm text-kumo-subtle">Nothing yet.</div>
          ) : (
            <div className="panel">
              {recent?.map((e) => {
                const project = projects?.find((p) => p.id === e.projectId);
                return (
                  <button
                    key={e.id}
                    type="button"
                    onClick={() => drawer.open(e.id)}
                    className="w-full text-left flex items-center gap-3 rounded-md px-2 py-2 hover:bg-kumo-tint transition-colors"
                  >
                    <span className="w-7 shrink-0 sm:w-28">
                      <KindBadge kind={e.kind} compact={mobile} />
                    </span>
                    <div className="flex-1 min-w-0">
                      <div
                        className={`text-sm truncate ${
                          e.kind !== "note" && isUntitled(e) ? "text-kumo-subtle italic" : "text-kumo-default"
                        }`}
                      >
                        {displayTitle(e)}
                      </div>
                      <div className="text-2xs text-kumo-subtle mt-0.5">
                        {project ? project.key : "—"} · <Timestamp value={e.createdAt} /> ·{" "}
                        <span>{actorText(e)}</span>
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

function ProjectGroup({
  status,
  projects,
  counts,
  collapsed,
  onToggle
}: {
  status: ProjectStatus;
  projects: Project[];
  counts: Map<string, { open: number; overdue: number }>;
  collapsed: boolean;
  onToggle: () => void;
}) {
  return (
    <div>
      <button
        type="button"
        className="flex items-center gap-1.5 mb-2 text-kumo-subtle hover:text-kumo-default"
        onClick={onToggle}
        aria-expanded={!collapsed}
        title={`${collapsed ? "Expand" : "Collapse"} ${PROJECT_STATUS_LABEL[status]}`}
      >
        {collapsed ? <CaretRightIcon size={12} /> : <CaretDownIcon size={12} />}
        <span className="text-2xs font-medium tabular-nums">
          {PROJECT_STATUS_LABEL[status]} <span className="text-kumo-placeholder">{projects.length}</span>
        </span>
      </button>
      {!collapsed && (
        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,18rem),1fr))] gap-3">
          {projects.map((p) => (
            <ProjectCard key={p.id} project={p} counts={counts.get(p.id)} />
          ))}
        </div>
      )}
    </div>
  );
}

function ProjectCard({ project, counts }: { project: Project; counts?: { open: number; overdue: number } }) {
  return (
    <Link
      to={`/p/${project.key}`}
      className="flex min-w-0 flex-col rounded-xl border border-kumo-line bg-kumo-base p-4 transition-shadow hover:shadow-md"
    >
      <div className="flex items-center gap-1.5">
        <ProjectIcon color={project.color} icon={project.icon} size={12} />
        <span className="truncate text-sm font-semibold" title={project.name}>
          {project.name}
        </span>
        <span className="ml-auto max-w-[30%] shrink-0 truncate font-mono text-2xs text-kumo-subtle" title={project.key}>
          {project.key}
        </span>
      </div>
      {project.description && (
        <div className="mt-1.5 truncate text-xs text-kumo-subtle">{project.description}</div>
      )}
      <div className="mt-auto flex items-baseline justify-between gap-2 pt-3">
        <div className="flex flex-wrap gap-x-2 text-xs tabular-nums">
          <span>{counts?.open ?? 0} open</span>
          {counts && counts.overdue > 0 && (
            <span className="text-kumo-danger font-medium">{counts.overdue} overdue</span>
          )}
        </div>
        <Timestamp value={project.updatedAt} className="shrink-0 text-2xs text-kumo-subtle" />
      </div>
    </Link>
  );
}

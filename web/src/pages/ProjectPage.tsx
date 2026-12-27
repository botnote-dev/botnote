import { Badge } from "@cloudflare/kumo/components/badge";
import { Button } from "@cloudflare/kumo/components/button";
import { Tabs } from "@cloudflare/kumo/components/tabs";
import {
  BrainIcon,
  CheckSquareIcon,
  KanbanIcon,
  ListIcon,
  LockIcon,
  SlidersHorizontalIcon,
  UsersIcon
} from "@phosphor-icons/react";
import { useMemo } from "react";
import { useParams, useSearchParams } from "react-router-dom";
import { useMe, useProjectByKey, useProjectTasks } from "../api/hooks";
import { AssigneeFilter } from "../components/tasks/AssigneeFilter";
import { useAssigneeFilter } from "../state/assigneeFilter";
import { KanbanBoard } from "../components/project/KanbanBoard";
import { NotesList } from "../components/project/NotesList";
import { TaskList } from "../components/project/TaskList";
import {
  isCollapsed,
  readProjectView,
  writeProjectView,
  type CollapsedColumns,
  type ColumnStatus,
  type ProjectTaskView
} from "../components/project/taskColumns";
import { useIsMobile } from "../hooks/useIsMobile";
import { usePersistedState } from "../hooks/usePersistedState";
import { ProjectIcon, ProjectKey } from "../components/ProjectIcon";
import { PROJECT_STATUS_LABEL } from "../lib/projectStatus";
import { useModals } from "../state/modals";
import { usePageTitle } from "../lib/pageTitle";

type Tab = "tasks" | "notes";

export function ProjectPage() {
  const { key } = useParams<{ key: string }>();
  const [search, setSearch] = useSearchParams();
  const tab = (search.get("tab") as Tab) || "tasks";
  const isMobile = useIsMobile();
  const view = readProjectView(search, isMobile);
  const [collapsed, setCollapsed] = usePersistedState<CollapsedColumns>(
    "botnote.project.collapsedColumns",
    {}
  );
  const toggleColumn = (status: ColumnStatus) =>
    setCollapsed({ ...collapsed, [status]: !isCollapsed(collapsed, status) });

  const { data: project, isError } = useProjectByKey(key);
  usePageTitle(project ? `${project.key} ${project.name}` : key);
  const { data: tasks } = useProjectTasks(project?.id);
  const { open: openModal } = useModals();
  const { data: me } = useMe();
  const whose = useAssigneeFilter();
  // A private project holds one person's tasks; there is nothing to pick.
  const canFilter = whose.available && project?.visibility === "shared";
  const shownTasks = useMemo(
    () => (canFilter ? (tasks ?? []).filter(whose.matches) : (tasks ?? [])),
    [tasks, canFilter, whose]
  );

  const counts = useMemo(() => {
    const t = shownTasks;
    return {
      open: t.filter((x) => x.status === "open").length,
      in_progress: t.filter((x) => x.status === "in_progress").length,
      done: t.filter((x) => x.status === "done").length,
      tasks: t.length
    };
  }, [shownTasks]);

  if (!project) {
    return (
      <div className="p-6 text-sm text-kumo-subtle">
        {isError ? "This project does not exist, or it is private to someone else." : "Loading project…"}
      </div>
    );
  }

  const setTab = (t: Tab) => {
    if (t === "tasks") {
      search.delete("tab");
    } else {
      search.set("tab", t);
    }
    setSearch(search, { replace: true });
  };

  // Board and list are places to go back to, so the switch adds a history entry.
  const setView = (v: ProjectTaskView) => setSearch((prev) => writeProjectView(prev, v, isMobile));

  return (
    <div className="@container flex h-full flex-col">
      <div className="grid shrink-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 border-b border-kumo-line bg-kumo-base px-3 py-2 @4xl:grid-cols-[minmax(0,1fr)_auto_auto]">
        <div className="flex min-w-0 items-center gap-2 max-@xl:col-span-2">
          <ProjectIcon color={project.color} icon={project.icon} size={14} />
          <ProjectKey project={project} className="max-w-[10ch] shrink-0 text-xs" />
          <h1 className="min-w-0 truncate text-xl font-semibold text-kumo-default" title={project.name}>
            {project.name}
          </h1>
          {project.description && (
            <span className="hidden max-w-[32cqw] truncate text-xs text-kumo-subtle @6xl:inline">
              {project.description}
            </span>
          )}
          <Badge variant="secondary" className="hidden bg-kumo-tint font-normal text-kumo-subtle @5xl:inline-flex">
            {PROJECT_STATUS_LABEL[project.status]}
          </Badge>
          {me && (
            <Badge variant="secondary" className="hidden items-center gap-1 bg-kumo-tint font-normal text-kumo-subtle @5xl:inline-flex">
              {project.visibility === "shared" ? <UsersIcon size={11} /> : <LockIcon size={11} />}
              {project.visibility === "shared" ? "Shared" : "Private"}
            </Badge>
          )}
          <Button
            variant="ghost"
            size="sm"
            shape="square"
            icon={<SlidersHorizontalIcon size={14} />}
            title="Project settings"
            className="text-kumo-subtle"
            onClick={() => openModal({ kind: "edit-project", projectId: project.id })}
          />
        </div>
        {tab === "tasks" && (
          <div className="col-span-2 row-start-3 flex flex-wrap items-center gap-2 @xl:row-start-2 @4xl:col-span-1 @4xl:col-start-2 @4xl:row-start-1">
            {canFilter && <AssigneeFilter />}
            <Tabs
              variant="segmented"
              size="sm"
              value={view}
              onValueChange={(v) => setView(v as ProjectTaskView)}
              tabs={[
                {
                  value: "board",
                  label: (
                    <span className="inline-flex items-center gap-1" title="Board: one column per status">
                      <KanbanIcon size={12} />
                      <span>Board</span>
                    </span>
                  )
                },
                {
                  value: "list",
                  label: (
                    <span className="inline-flex items-center gap-1" title="List: tasks grouped by status">
                      <ListIcon size={12} />
                      <span>List</span>
                    </span>
                  )
                }
              ]}
            />
          </div>
        )}
        <div className="col-span-2 row-start-2 flex @xl:col-span-1 @xl:col-start-2 @xl:row-start-1 @4xl:col-start-3">
          <Tabs
            variant="segmented"
            size="sm"
            value={tab === "notes" ? "notes" : "tasks"}
            onValueChange={(v) => setTab(v as Tab)}
            tabs={[
              {
                value: "tasks",
                label: (
                  <span className="inline-flex items-center gap-1">
                    <CheckSquareIcon size={12} />
                    Tasks
                    <span className="tabular-nums text-kumo-subtle">{counts.tasks}</span>
                  </span>
                )
              },
              {
                value: "notes",
                label: (
                  <span className="inline-flex items-center gap-1">
                    <BrainIcon size={12} />
                    Memory
                  </span>
                )
              }
            ]}
          />
        </div>
      </div>

      <div className="flex-1 min-h-0 overflow-hidden">
        {tab === "tasks" && view === "board" && (
          <KanbanBoard
            tasks={shownTasks}
            project={project}
            collapsed={collapsed}
            onToggleColumn={toggleColumn}
          />
        )}
        {tab === "tasks" && view === "list" && (
          <TaskList tasks={shownTasks} project={project} collapsed={collapsed} onToggleGroup={toggleColumn} />
        )}
        {tab === "notes" && <NotesList project={project} />}
      </div>
    </div>
  );
}

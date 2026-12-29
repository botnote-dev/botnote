import {
  closestCenter,
  DndContext,
  KeyboardSensor,
  MouseSensor,
  TouchSensor,
  useSensor,
  useSensors,
  type Announcements,
  type DragEndEvent,
  type Modifier,
  type UniqueIdentifier
} from "@dnd-kit/core";
import {
  arrayMove,
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { Button } from "@cloudflare/kumo/components/button";
import { DropdownMenu } from "@cloudflare/kumo/components/dropdown";
import { Sidebar, useSidebar } from "@cloudflare/kumo/components/sidebar";
import { cn } from "@cloudflare/kumo/utils";
import {
  CalendarBlankIcon,
  GearSixIcon,
  PlusIcon,
  SortAscendingIcon,
  SquaresFourIcon,
  SunHorizonIcon,
  TrashIcon,
  TargetIcon,
  TrayArrowDownIcon,
  TrayIcon,
  UsersIcon,
  type Icon
} from "../icons";
import { useEffect, useMemo, type ComponentProps, type ReactNode } from "react";
import { useLocation, useParams } from "react-router-dom";
import {
  useMe,
  useNotificationCount,
  useProjects,
  useTrash,
  useUpdateProjectOrder
} from "../api/hooks";
import type { Project, ProjectSort, ProjectStatus } from "../api/types";
import { usePersistedState } from "../hooks/usePersistedState";
import { badgeText } from "../lib/inbox";
import { displayedOrder, projectSortOf } from "../lib/projectOrder";
import { PROJECT_STATUS_GROUPS, PROJECT_STATUS_LABEL } from "../lib/projectStatus";
import { useModals } from "../state/modals";
import { useToasts } from "../state/toasts";
import { BrandLink } from "./BrandLink";
import { ProjectIcon, ProjectKey } from "./ProjectIcon";

const SORT_LABEL: Record<ProjectSort, string> = {
  key: "Key (A→Z)",
  name: "Name (A→Z)",
  recent: "Recently active",
  manual: "Manual (drag to reorder)"
};
const DEFAULT_COLLAPSED_GROUPS: Partial<Record<ProjectStatus, boolean>> = {
  archived: true
};

const ACTIVE_ITEM =
  "data-[active]:bg-kumo-brand-tint data-[active]:text-kumo-link [&[data-active]_svg]:opacity-100";

const verticalOnly: Modifier = ({ transform }) => ({ ...transform, x: 0 });

export function ProjectsSidebar() {
  const { open } = useModals();
  const { key: activeKey } = useParams<{ key: string }>();
  const location = useLocation();
  const { setOpenMobile } = useSidebar();
  const [collapsedGroups, setCollapsedGroups] = usePersistedState<
    Partial<Record<ProjectStatus, boolean>>
  >("botnote.sidebar.projectGroups.collapsed", DEFAULT_COLLAPSED_GROUPS);
  const { data: projects, isLoading } = useProjects({ includeArchived: true });
  const { data: trash } = useTrash(200);
  const trashCount = trash?.length ?? 0;

  useEffect(() => {
    setOpenMobile(false);
  }, [location.pathname, location.search, setOpenMobile]);

  const groupedProjects = useMemo(() => {
    const all = projects ?? [];
    return new Map(
      PROJECT_STATUS_GROUPS.map((status) => [status, all.filter((p) => p.status === status)])
    );
  }, [projects]);
  const projectCount = projects?.length ?? 0;
  // The Inbox belongs to a person; an instance without accounts has none.
  const { data: me } = useMe();
  const sort = projectSortOf(me);
  const updateOrder = useUpdateProjectOrder();
  const { show } = useToasts();
  const saveOrder = (input: { sort?: ProjectSort; order?: string[] }) =>
    updateOrder.mutate(input, {
      onError: () => show({ message: "Could not save the project order. Try again." })
    });
  const chooseSort = (next: ProjectSort) => {
    // The first manual order starts from what is on screen.
    const firstTime = next === "manual" && !me?.projectOrder?.length;
    saveOrder(firstTime ? { sort: next, order: displayedOrder(projects ?? []) } : { sort: next });
  };
  const moveProject = (id: string, overId: string) => {
    const order = displayedOrder(projects ?? []);
    saveOrder({ order: arrayMove(order, order.indexOf(id), order.indexOf(overId)) });
  };
  const { data: inbox } = useNotificationCount(Boolean(me));
  const unreadBadge = badgeText(inbox?.unread ?? 0);
  const groupCollapsed = (status: ProjectStatus) =>
    collapsedGroups[status] ?? DEFAULT_COLLAPSED_GROUPS[status] ?? false;
  const isActive = (to: string, end = false) =>
    end
      ? location.pathname === to
      : location.pathname === to || location.pathname.startsWith(`${to}/`);

  return (
    <Sidebar>
      <Sidebar.Header className="h-12 px-6">
        <BrandLink />
      </Sidebar.Header>

      <Sidebar.Content>
        <Sidebar.Group>
          <Sidebar.Menu>
            {me && (
              <NavItem to="/inbox" icon={TrayArrowDownIcon} label="Inbox" active={isActive("/inbox")}>
                {unreadBadge && (
                  <span
                    aria-label={`${inbox?.unread} unread${inbox?.decisions ? `, ${inbox.decisions} waiting for your decision` : ""}`}
                    className={cn(
                      "ml-auto rounded-full px-1.5 text-2xs font-medium tabular-nums leading-4",
                      inbox?.decisions
                        ? "bg-kumo-warning-tint text-kumo-warning"
                        : "bg-kumo-brand-tint text-kumo-link"
                    )}
                  >
                    {unreadBadge}
                  </span>
                )}
              </NavItem>
            )}
            <NavItem
              to="/today"
              icon={SunHorizonIcon}
              label="Today"
              active={isActive("/today")}
            />
            <NavItem
              to="/"
              icon={CalendarBlankIcon}
              label="Tasks"
              active={isActive("/", true)}
            />
            <NavItem
              to="/backlog"
              icon={TrayIcon}
              label="Backlog"
              active={isActive("/backlog")}
            />
            <NavItem
              to="/okr"
              icon={TargetIcon}
              label="OKR"
              active={isActive("/okr")}
            />
            <NavItem
              to="/overview"
              icon={SquaresFourIcon}
              label="Overview"
              active={isActive("/overview")}
            />
          </Sidebar.Menu>
        </Sidebar.Group>

        <Sidebar.Group>
          <div className="mt-4 mb-1 flex items-center justify-between pl-3">
            <span className="text-sm font-medium text-kumo-subtle">Projects</span>
            <div className="flex items-center">
              <DropdownMenu>
                <DropdownMenu.Trigger
                  render={
                    <Button
                      variant="ghost"
                      size="sm"
                      shape="square"
                      icon={<SortAscendingIcon size={14} />}
                      aria-label={`Sort projects: ${SORT_LABEL[sort]}`}
                      className="text-kumo-subtle"
                    />
                  }
                />
                <DropdownMenu.Content align="end">
                  <DropdownMenu.RadioGroup
                    value={sort}
                    onValueChange={(s) => chooseSort(s as ProjectSort)}
                  >
                    {(Object.keys(SORT_LABEL) as ProjectSort[]).map((s) => (
                      <DropdownMenu.RadioItem key={s} value={s} closeOnClick>
                        <span>{SORT_LABEL[s]}</span>
                        <DropdownMenu.RadioItemIndicator />
                      </DropdownMenu.RadioItem>
                    ))}
                  </DropdownMenu.RadioGroup>
                </DropdownMenu.Content>
              </DropdownMenu>
              <Button
                variant="ghost"
                size="sm"
                shape="square"
                icon={<PlusIcon size={14} />}
                title="New project"
                className="text-kumo-subtle"
                onClick={() => open({ kind: "new-project" })}
              />
            </div>
          </div>

          <Sidebar.Menu>
            {isLoading && <li className="px-3 py-1 text-sm text-kumo-placeholder">Loading…</li>}
            {!isLoading && projectCount === 0 && (
              <Sidebar.MenuButton
                size="sm"
                className="pl-3 text-kumo-subtle"
                onClick={() => open({ kind: "new-project" })}
              >
                No projects yet.
                <span className="text-kumo-link">Create →</span>
              </Sidebar.MenuButton>
            )}
            {!isLoading &&
              PROJECT_STATUS_GROUPS.map((status) => {
                const group = groupedProjects.get(status) ?? [];
                if (group.length === 0) return null;
                return (
                  <Sidebar.MenuItem key={status}>
                    <Sidebar.Collapsible
                      open={!groupCollapsed(status)}
                      onOpenChange={(isOpen) =>
                        setCollapsedGroups({ ...collapsedGroups, [status]: !isOpen })
                      }
                    >
                      <Sidebar.CollapsibleTrigger
                        render={
                          <Sidebar.MenuButton size="sm" className="pl-3 text-xs font-medium text-kumo-subtle">
                            {PROJECT_STATUS_LABEL[status]}
                            <span className="ml-auto tabular-nums text-kumo-placeholder">{group.length}</span>
                            <Sidebar.MenuChevron className="ml-0" />
                          </Sidebar.MenuButton>
                        }
                      />
                      <Sidebar.CollapsibleContent>
                        <Sidebar.Menu>
                          {sort === "manual" ? (
                            <SortableProjects
                              projects={group}
                              activeKey={activeKey}
                              onMove={moveProject}
                            />
                          ) : (
                            group.map((p) => (
                              <ProjectItem key={p.id} project={p} active={activeKey === p.key} />
                            ))
                          )}
                        </Sidebar.Menu>
                      </Sidebar.CollapsibleContent>
                    </Sidebar.Collapsible>
                  </Sidebar.MenuItem>
                );
              })}
          </Sidebar.Menu>
        </Sidebar.Group>
      </Sidebar.Content>

      <div className="shrink-0 px-3.5 py-2">
        <Sidebar.Menu>
          <NavItem to="/trash" icon={TrashIcon} label="Trash" active={isActive("/trash")}>
            {trashCount > 0 && (
              <span className="ml-auto text-xs tabular-nums text-kumo-subtle">{trashCount}</span>
            )}
          </NavItem>
          <NavItem to="/settings" icon={GearSixIcon} label="Settings" active={isActive("/settings")} />
        </Sidebar.Menu>
      </div>
    </Sidebar>
  );
}

function NavItem({
  to,
  icon,
  label,
  active,
  children
}: {
  to: string;
  icon: Icon;
  label: string;
  active: boolean;
  children?: ReactNode;
}) {
  return (
    <Sidebar.MenuButton href={to} icon={icon} active={active} className={ACTIVE_ITEM}>
      {label}
      {children}
    </Sidebar.MenuButton>
  );
}

const preventDefault = (e: Event) => e.preventDefault();

/**
 * Letting go of a dragged link is also a click on it. dnd-kit hides that click
 * from React, so the router cannot cancel it and the browser would follow the link.
 */
function holdLinkClicks() {
  window.addEventListener("click", preventDefault, true);
}
function releaseLinkClicks() {
  setTimeout(() => window.removeEventListener("click", preventDefault, true), 50);
}

/** One status section. A project moves within its section; its status is not changed by dragging. */
function SortableProjects({
  projects,
  activeKey,
  onMove
}: {
  projects: Project[];
  activeKey: string | undefined;
  onMove: (id: string, overId: string) => void;
}) {
  const sensors = useSensors(
    // A plain click must still open the project, and a swipe must still scroll.
    useSensor(MouseSensor, { activationConstraint: { distance: 5 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 250, tolerance: 5 } }),
    // Enter stays with the link.
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
      keyboardCodes: { start: ["Space"], cancel: ["Escape"], end: ["Space", "Enter"] }
    })
  );
  const nameOf = (id: UniqueIdentifier) => projects.find((p) => p.id === id)?.name ?? "project";
  const placeOf = (id: UniqueIdentifier) =>
    `position ${projects.findIndex((p) => p.id === id) + 1} of ${projects.length}`;
  const announcements: Announcements = {
    onDragStart: ({ active }) => `Picked up ${nameOf(active.id)}, ${placeOf(active.id)}.`,
    onDragOver: ({ active, over }) =>
      over ? `${nameOf(active.id)} moved to ${placeOf(over.id)}.` : undefined,
    onDragEnd: ({ active, over }) =>
      over ? `${nameOf(active.id)} dropped at ${placeOf(over.id)}.` : undefined,
    onDragCancel: ({ active }) => `${nameOf(active.id)} went back to its place.`
  };
  useEffect(() => releaseLinkClicks, []);
  const onDragEnd = ({ active, over }: DragEndEvent) => {
    releaseLinkClicks();
    if (over && active.id !== over.id) onMove(String(active.id), String(over.id));
  };
  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      modifiers={[verticalOnly]}
      accessibility={{ announcements }}
      onDragStart={holdLinkClicks}
      onDragCancel={releaseLinkClicks}
      onDragEnd={onDragEnd}
    >
      <SortableContext items={projects.map((p) => p.id)} strategy={verticalListSortingStrategy}>
        {projects.map((p) => (
          <SortableProjectItem key={p.id} project={p} active={activeKey === p.key} />
        ))}
      </SortableContext>
    </DndContext>
  );
}

function SortableProjectItem({ project, active }: { project: Project; active: boolean }) {
  const { setNodeRef, listeners, transform, transition, isDragging } = useSortable({
    id: project.id
  });
  return (
    <ProjectItem
      project={project}
      active={active}
      itemProps={{
        ref: setNodeRef,
        ...listeners,
        // The browser's own link drag would start first and cancel ours.
        onDragStart: (e) => e.preventDefault(),
        style: { transform: CSS.Translate.toString(transform), transition },
        className: cn(
          "[-webkit-touch-callout:none]",
          isDragging && "z-10 cursor-grabbing rounded-md bg-kumo-base shadow-md [&_a]:cursor-grabbing"
        )
      }}
    />
  );
}

function ProjectItem({
  project,
  active,
  itemProps
}: {
  project: Project;
  active: boolean;
  itemProps?: ComponentProps<typeof Sidebar.MenuItem>;
}) {
  const archived = project.status === "archived";
  return (
    <Sidebar.MenuItem {...itemProps}>
      <Sidebar.MenuButton
        size="sm"
        href={`/p/${project.key}`}
        active={active}
        icon={<ProjectIcon color={project.color} icon={project.icon} size={14} />}
        title={archived ? `${project.name} (archived)` : project.name}
        className={cn(ACTIVE_ITEM, "pl-3")}
      >
        <span className="flex min-w-0 flex-1 items-baseline gap-3">
          <ProjectKey project={project} className="w-[5ch] shrink-0 text-2xs" />
          <span className="min-w-0 flex-1 truncate text-xs text-kumo-subtle" title={project.name}>{project.name}</span>
        </span>
        {project.visibility === "shared" && (
          <UsersIcon size={11} className="ml-auto shrink-0 text-kumo-placeholder" aria-label="Shared" />
        )}
      </Sidebar.MenuButton>
    </Sidebar.MenuItem>
  );
}

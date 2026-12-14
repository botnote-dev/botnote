import { parseISO } from "date-fns";
import { useCallback, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useProjects } from "../api/hooks";
import { BacklogRail } from "../components/tasks/BacklogRail";
import { DayView } from "../components/tasks/DayView";
import { MonthView } from "../components/tasks/MonthView";
import { TasksHeader } from "../components/tasks/TasksHeader";
import { WeekView } from "../components/tasks/WeekView";
import type { TaskSort } from "../components/tasks/sorting";
import { readTasksUrl, writeTasksUrl, type TasksUrlState } from "../components/tasks/urlState";
import { dayKey, type CalendarView } from "../components/tasks/utils";
import { useIsMobile } from "../hooks/useIsMobile";
import { usePersistedState } from "../hooks/usePersistedState";
import { usePageTitle } from "../lib/pageTitle";

// Seven day columns and month cells need the width more than the Backlog
// does, so its rail starts collapsed there; each view then remembers the last
// choice. Collapsed, the rail still takes a dropped task.
const RAIL_COLLAPSED_DEFAULT: Record<CalendarView, boolean> = {
  day: false,
  week: true,
  month: true
};

export function TasksPage() {
  usePageTitle("Tasks");
  const isMobile = useIsMobile();
  const [search, setSearch] = useSearchParams();
  const { data: projects } = useProjects();
  const [railCollapsed, setRailCollapsed] = usePersistedState<Partial<Record<CalendarView, boolean>>>(
    "botnote.tasks.inboxCollapsed",
    {}
  );
  const [sort, setSort] = usePersistedState<TaskSort>("botnote.tasks.sort", "status");
  const [mobileRailCollapsed, setMobileRailCollapsed] = useState(true);

  const url = readTasksUrl(search, new Date());
  const { view } = url;
  // Rebuilt per day, not per render, so the views see a stable Date.
  const anchorDay = dayKey(url.anchor);
  const anchor = useMemo(() => parseISO(anchorDay), [anchorDay]);

  const projectKeys = url.projectKeys?.join(",") ?? "";
  const projectIds = useMemo(() => {
    if (!projectKeys || !projects) return null;
    const keys = projectKeys.split(",");
    const ids = projects.filter((p) => keys.includes(p.key)).map((p) => p.id);
    return ids.length > 0 ? ids : null;
  }, [projectKeys, projects]);

  // Views and dates are places to go back to; a filter only refines the one you are on.
  const navigate = useCallback(
    (patch: Partial<TasksUrlState>, replace = false) =>
      setSearch((prev) => writeTasksUrl(prev, patch, new Date()), { replace }),
    [setSearch]
  );
  const setView = (v: CalendarView) => navigate({ view: v });
  const setAnchor = (d: Date) => navigate({ anchor: d });
  const setProjectIds = (ids: string[] | null) =>
    navigate(
      { projectKeys: ids && (projects ?? []).filter((p) => ids.includes(p.id)).map((p) => p.key) },
      true
    );

  // Multi-column calendars don't fit narrow screens; force the day view there.
  const effectiveView: CalendarView = isMobile ? "day" : view;
  const backlogCollapsed = isMobile
    ? mobileRailCollapsed
    : (railCollapsed[effectiveView] ?? RAIL_COLLAPSED_DEFAULT[effectiveView]);
  const toggleBacklog = () => {
    if (isMobile) setMobileRailCollapsed(!mobileRailCollapsed);
    else setRailCollapsed({ ...railCollapsed, [effectiveView]: !backlogCollapsed });
  };
  const openDay = (day: Date) => navigate({ anchor: day, view: "day" });

  return (
    <div className="h-full flex flex-col">
      <TasksHeader
        view={effectiveView}
        setView={setView}
        anchor={anchor}
        setAnchor={setAnchor}
        projectIds={projectIds}
        setProjectIds={setProjectIds}
        sort={sort}
        setSort={setSort}
      />
      <div className="relative flex min-h-0 flex-1">
        <div className="flex-1 min-w-0 overflow-hidden bg-kumo-canvas">
          {effectiveView === "day" && <DayView anchor={anchor} projectIds={projectIds} sort={sort} />}
          {effectiveView === "week" && <WeekView anchor={anchor} projectIds={projectIds} sort={sort} onOpenDay={openDay} />}
          {effectiveView === "month" && <MonthView anchor={anchor} projectIds={projectIds} sort={sort} onOpenDay={openDay} />}
        </div>
        <BacklogRail
          projectIds={projectIds}
          sort={sort}
          collapsed={backlogCollapsed}
          onToggle={toggleBacklog}
        />
      </div>
    </div>
  );
}

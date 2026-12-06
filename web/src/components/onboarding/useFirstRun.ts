import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { api } from "../../api/client";
import { useMe, useUpdateWorkspaceSettings, useWorkspaceSettings } from "../../api/hooks";
import type { RecentInput } from "../../api/types";

const WATCH_INTERVAL = 4_000;
const CONNECTED_INTERVAL = 30_000;
const ANY_TASK: RecentInput = { kinds: ["task"], limit: 1 };

/**
 * Whether the instance holds no project and no task the caller can see.
 * While that is so the two lists are re-read every few seconds, so the page
 * notices the agent's first write. Both use the keys the rest of the app
 * reads, and stop polling once there is something.
 */
export function useFirstRun(): { loading: boolean; empty: boolean } {
  const projects = useQuery({
    queryKey: ["projects", false],
    queryFn: () => api.listProjects({ includeArchived: false }),
    refetchInterval: (query) => (query.state.data?.length === 0 ? WATCH_INTERVAL : false)
  });
  const tasks = useQuery({
    queryKey: ["recent", ANY_TASK],
    queryFn: () => api.recent(ANY_TASK),
    refetchInterval: (query) => (query.state.data?.length === 0 ? WATCH_INTERVAL : false)
  });
  return {
    loading: projects.data === undefined || tasks.data === undefined,
    empty: projects.data?.length === 0 && tasks.data?.length === 0
  };
}

export function useAgentStatus() {
  return useQuery({
    queryKey: ["setup-status"],
    queryFn: api.setupStatus,
    refetchInterval: (query) => (query.state.data?.agentSeenAt ? CONNECTED_INTERVAL : WATCH_INTERVAL)
  });
}

function browserTimezone(): string | null {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || null;
  } catch {
    return null;
  }
}

/**
 * A fresh instance runs on UTC because nobody chose a zone. The first person
 * to open it is the best hint there is, so their browser's zone is saved once.
 * A zone anyone saved, UTC included, is never touched.
 */
export function useBrowserTimezoneDefault(enabled: boolean): void {
  const { data: settings } = useWorkspaceSettings();
  const { data: me, isSuccess: meKnown } = useMe();
  const { mutate } = useUpdateWorkspaceSettings();
  const attempted = useRef(false);
  const unset = settings?.timezoneSet === false;
  const current = settings?.timezone;
  const mayChange = meKnown && (!me || me.role !== "member");

  useEffect(() => {
    if (!enabled || !unset || !mayChange || attempted.current) return;
    const zone = browserTimezone();
    if (!zone || zone === current) return;
    attempted.current = true;
    mutate({ timezone: zone });
  }, [enabled, unset, mayChange, current, mutate]);
}

export { browserTimezone };

import type { ProjectStatus, ProjectVisibility } from "../api/types";

export const PROJECT_STATUS_LABEL: Record<ProjectStatus, string> = {
  planned: "Planned",
  active: "Active",
  watching: "Watching",
  paused: "Paused",
  archived: "Archived"
};

export const PROJECT_STATUS_HELP: Record<ProjectStatus, string> = {
  planned: "Committed, not started",
  active: "Currently being built",
  watching: "Built, in maintenance",
  paused: "Intentionally on hold",
  archived: "Hidden from active work"
};

export const PROJECT_STATUS_GROUPS: ProjectStatus[] = [
  "planned",
  "active",
  "watching",
  "paused",
  "archived"
];

export const PROJECT_STATUS_OPTIONS = PROJECT_STATUS_GROUPS.map((status) => ({
  value: status,
  label: PROJECT_STATUS_LABEL[status],
  hint: PROJECT_STATUS_HELP[status]
}));

export function projectVisibilityOptions(
  privateTo: string
): Array<{ value: ProjectVisibility; label: string; hint: string }> {
  return [
    { value: "private", label: "Private", hint: privateTo },
    { value: "shared", label: "Shared", hint: "everyone on this botnote" }
  ];
}

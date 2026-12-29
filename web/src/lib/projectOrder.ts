import type { AccountUser } from "../api/client";
import type { Project, ProjectSort } from "../api/types";
import { PROJECT_STATUS_GROUPS } from "./projectStatus";

/** Where the choice lived before it moved to the account; read until the person picks again. */
const LEGACY_SORT_KEY = "botnote.projectSort";

function legacySort(): ProjectSort | null {
  try {
    const stored: unknown = JSON.parse(window.localStorage.getItem(LEGACY_SORT_KEY) ?? "null");
    return stored === "key" || stored === "name" || stored === "recent" ? stored : null;
  } catch {
    return null;
  }
}

export function projectSortOf(me: AccountUser | null | undefined): ProjectSort {
  return me?.projectSort ?? legacySort() ?? "key";
}

const statusRank = (p: Project) => PROJECT_STATUS_GROUPS.indexOf(p.status);

/**
 * The one order every list of projects uses. The manual order reads like the
 * sidebar from top to bottom: status sections first, then the person's own
 * order, with projects they have not placed yet last.
 */
export function orderProjects(
  projects: Project[],
  sort: ProjectSort,
  manualOrder: readonly string[]
): Project[] {
  const byKey = (a: Project, b: Project) => a.key.localeCompare(b.key);
  const copy = [...projects];
  if (sort === "key") return copy.sort(byKey);
  if (sort === "name") return copy.sort((a, b) => a.name.localeCompare(b.name) || byKey(a, b));
  if (sort === "recent") {
    return copy.sort((a, b) => +new Date(b.updatedAt) - +new Date(a.updatedAt) || byKey(a, b));
  }
  const place = new Map(manualOrder.map((id, i) => [id, i]));
  const placeOf = (p: Project) => place.get(p.id) ?? manualOrder.length;
  return copy.sort(
    (a, b) => statusRank(a) - statusRank(b) || placeOf(a) - placeOf(b) || byKey(a, b)
  );
}

/** Project ids as the sidebar shows them, sections included. */
export function displayedOrder(ordered: Project[]): string[] {
  return ordered
    .slice()
    .sort((a, b) => statusRank(a) - statusRank(b))
    .map((p) => p.id);
}

/**
 * Compare two project ids by their place in a lookup built from an ordered
 * list. No project, or one that is not in the lookup, comes last.
 */
export function compareByProject(
  projectMap: ReadonlyMap<string, Project>
): (a: string | null | undefined, b: string | null | undefined) => number {
  const rank = new Map([...projectMap.keys()].map((id, i) => [id, i]));
  const rankOf = (id: string | null | undefined) => (id ? rank.get(id) : undefined) ?? rank.size;
  return (a, b) => rankOf(a) - rankOf(b);
}

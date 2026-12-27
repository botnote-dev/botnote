import { Button } from "@cloudflare/kumo/components/button";
import { DropdownMenu } from "@cloudflare/kumo/components/dropdown";
import { SortAscendingIcon } from "../../icons";
import { TASK_GROUP_LABEL, TASK_SORT_LABEL, type TaskGroup, type TaskSort } from "./sorting";

/** Today splits tasks by status and sorts them by priority, so project is the only grouping that adds anything. */
const GROUPS: TaskGroup[] = ["none", "project"];

/** `group` is for pages with status sections; sorting by status would do nothing there. */
export function ViewOptionsMenu({
  sort,
  setSort,
  group,
  setGroup
}: {
  sort: TaskSort;
  setSort: (s: TaskSort) => void;
  group?: TaskGroup;
  setGroup?: (g: TaskGroup) => void;
}) {
  const sorting = `Sort: ${TASK_SORT_LABEL[sort]}`;
  const label = group === "project" ? `By project · ${sorting}` : sorting;
  return (
    <DropdownMenu>
      <DropdownMenu.Trigger
        render={
          <Button
            size="sm"
            icon={<SortAscendingIcon size={14} className="text-kumo-subtle" />}
            aria-label={`View options: ${label}`}
          >
            <span className="hidden sm:inline">{label}</span>
          </Button>
        }
      />
      <DropdownMenu.Content align="end" className="w-48">
        {group && setGroup && (
          <>
            <DropdownMenu.Group>
              <DropdownMenu.Label>Group by</DropdownMenu.Label>
              <DropdownMenu.RadioGroup value={group} onValueChange={(g) => setGroup(g as TaskGroup)}>
                {GROUPS.map((g) => (
                  <DropdownMenu.RadioItem key={g} value={g} closeOnClick>
                    <span>{TASK_GROUP_LABEL[g]}</span>
                    <DropdownMenu.RadioItemIndicator />
                  </DropdownMenu.RadioItem>
                ))}
              </DropdownMenu.RadioGroup>
            </DropdownMenu.Group>
            <DropdownMenu.Separator />
          </>
        )}
        <DropdownMenu.Group>
          <DropdownMenu.Label>Sort by</DropdownMenu.Label>
          <DropdownMenu.RadioGroup value={sort} onValueChange={(s) => setSort(s as TaskSort)}>
            {(Object.keys(TASK_SORT_LABEL) as TaskSort[]).filter((s) => !group || s !== "status").map((s) => (
              <DropdownMenu.RadioItem key={s} value={s} closeOnClick>
                <span>{TASK_SORT_LABEL[s]}</span>
                <DropdownMenu.RadioItemIndicator />
              </DropdownMenu.RadioItem>
            ))}
          </DropdownMenu.RadioGroup>
        </DropdownMenu.Group>
      </DropdownMenu.Content>
    </DropdownMenu>
  );
}

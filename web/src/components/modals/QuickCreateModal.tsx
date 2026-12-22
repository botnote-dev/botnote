import { Button } from "@cloudflare/kumo/components/button";
import { Checkbox } from "@cloudflare/kumo/components/checkbox";
import { Input, InputArea } from "@cloudflare/kumo/components/input";
import { Tabs } from "@cloudflare/kumo/components/tabs";
import { useId, useState } from "react";
import { useMatch } from "react-router-dom";
import { useConfigureRecurrence, useProjectTasks, useProjects, useWriteEntity } from "../../api/hooks";
import {
  CREATABLE_KINDS,
  PRIORITY_LEVELS,
  type EntityKind,
  type Priority,
  type RecurrenceAnchor,
  type RecurrencePreset
} from "../../api/types";
import { useDrawer } from "../../hooks/useDrawer";
import { displayTitle } from "../../lib/entityTitle";
import { KIND_LABEL } from "../../lib/kindLabel";
import { RECURRENCE_LABEL, RECURRENCE_PRESETS, RECURRENCE_UNIT } from "../../lib/rrule";
import { lastProjectId, rememberProjectId } from "../../lib/lastProject";
import { MOD_KEY } from "../../lib/modKey";
import { dueDateToIso } from "../../lib/time";
import { useModals } from "../../state/modals";
import { ModalShell } from "../ModalShell";
import { DateField } from "../DateField";
import { SelectField } from "../SelectField";
import { PriorityIcon, PRIORITY_LABEL } from "../tasks/icons";

const NO_PARENT = "none";

export function QuickCreateModal({
  initialProjectId,
  initialKind,
  initialParentId
}: {
  initialProjectId?: string;
  initialKind?: EntityKind;
  initialParentId?: string;
}) {
  const { data: projects } = useProjects();
  const [kind, setKind] = useState<EntityKind>(initialKind ?? "task");
  const routeKey = useMatch("/p/:key/*")?.params.key;
  const [pickedProjectId, setPickedProjectId] = useState<string | null>(null);
  const [lastUsedProjectId] = useState(lastProjectId);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [tagsStr, setTagsStr] = useState("");
  const [dueDate, setDueDate] = useState("");
  const [priority, setPriority] = useState<Priority>("none");
  const [repeat, setRepeat] = useState<RecurrencePreset | "none">("none");
  const [repeatInterval, setRepeatInterval] = useState(1);
  const [repeatAnchor, setRepeatAnchor] = useState<RecurrenceAnchor>("scheduled");
  const [pinned, setPinned] = useState(false);
  const [parentId, setParentId] = useState<string>(initialParentId ?? "");
  const intervalId = useId();
  const write = useWriteEntity();
  const configureRecurrence = useConfigureRecurrence();
  const { close, open } = useModals();
  const { open: openDrawer } = useDrawer();

  const project =
    [pickedProjectId ?? initialProjectId, projects?.find((p) => p.key === routeKey)?.id, lastUsedProjectId]
      .map((id) => projects?.find((p) => p.id === id))
      .find(Boolean) ?? undefined;
  const projectId = project?.id ?? "";
  const isNote = kind === "note";
  // A new task only gets a parent picker when it was opened as a sub-task, so the
  // plain create flow stays short.
  const showParentPicker = isNote || Boolean(initialParentId);
  const { data: projectTasks } = useProjectTasks(showParentPicker && projectId ? projectId : undefined, {
    poll: false
  });

  const valid =
    projectId.length > 0 &&
    (isNote
      ? title.trim().length > 0 || body.trim().length > 0
      : title.trim().length > 0 && (repeat === "none" || dueDate.length > 0));

  return (
    <ModalShell title="Quick create" width="sm:w-xl">
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          if (!valid) return;
          const trimmedTitle = title.trim();
          const tags = tagsStr
            .split(",")
            .map((t) => t.trim())
            .filter(Boolean);
          const entity =
            kind === "task"
              ? await write.mutateAsync({
                  kind: "task",
                  projectId,
                  title: trimmedTitle,
                  body: body.trim(),
                  tags,
                  actorKind: "human",
                  dueAt: dueDateToIso(dueDate),
                  priority,
                  parentId: parentId || null
                })
              : await write.mutateAsync({
                  kind: "note",
                  projectId,
                  title: trimmedTitle || null,
                  body: body.trim(),
                  tags,
                  actorKind: "human",
                  pinned,
                  parentId: parentId || null
                });
          if (kind === "task" && repeat !== "none") {
            await configureRecurrence.mutateAsync({
              taskId: entity.id,
              input: {
                preset: repeat,
                interval: repeatInterval,
                anchor: repeatAnchor,
                timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
                allDay: true
              }
            });
          }
          rememberProjectId(projectId);
          close();
          openDrawer(entity.id);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            e.currentTarget.requestSubmit();
          }
        }}
        className="p-4 space-y-3"
      >
        <div className="flex gap-2">
          <Tabs
            variant="segmented"
            tabs={CREATABLE_KINDS.map((k) => ({
              value: k,
              label: <span className="capitalize">{KIND_LABEL[k]}</span>
            }))}
            value={kind}
            onValueChange={(v) => setKind(v as EntityKind)}
            className="shrink-0"
          />
          <SelectField
            aria-label="Project"
            className="flex-1"
            value={projectId}
            onChange={setPickedProjectId}
            placeholder="Pick a project"
            options={(projects ?? []).map((p) => ({ value: p.id, label: p.name, hint: p.key }))}
          />
        </div>
        {projects && projects.length === 0 && (
          <div className="flex items-center justify-between gap-2 rounded-md border border-kumo-hairline bg-kumo-recessed px-3 py-2 text-xs text-kumo-subtle">
            <span>Create a project first so your task has a home.</span>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              onClick={() => open({ kind: "new-project" })}
            >
              Create project
            </Button>
          </div>
        )}
        <Input
          autoFocus
          aria-label="Title"
          label={isNote ? "Title (optional)" : "Title"}
          className="w-full"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
        />
        {kind === "task" && (
          <div className="grid grid-cols-2 gap-3">
            <DateField label="Due date" className="w-full" value={dueDate} onChange={setDueDate} />
            <SelectField
              label="Priority"
              className="w-full"
              value={priority}
              onChange={setPriority}
              options={PRIORITY_LEVELS.map((p) => ({
                value: p,
                label: PRIORITY_LABEL[p],
                icon: <PriorityIcon priority={p} size={12} />
              }))}
            />
          </div>
        )}
        <InputArea
          label={isNote ? "Memory" : "Description (optional)"}
          rows={2}
          className="min-h-16 max-h-60 w-full field-sizing-content resize-y py-2 text-sm leading-relaxed"
          placeholder="Markdown supported"
          value={body}
          onChange={(e) => setBody(e.target.value)}
        />
        <details className="space-y-3">
          <summary className="cursor-pointer text-sm font-medium">
            More options
            {kind === "task" && repeat !== "none" && (
              <span className="ml-2 text-xs text-kumo-subtle">{RECURRENCE_LABEL[repeat]}</span>
            )}
          </summary>
          {kind === "task" && (
            <div className="grid gap-3 sm:grid-cols-3">
              <SelectField
                label="Repeat"
                className="w-full"
                value={repeat}
                onChange={setRepeat}
                options={[
                  { value: "none", label: "Does not repeat" },
                  ...RECURRENCE_PRESETS.map((preset) => ({
                    value: preset,
                    label: RECURRENCE_LABEL[preset]
                  }))
                ]}
              />
              {repeat !== "none" && (
                <>
                  <div className="grid min-w-0 gap-2 sm:col-start-2">
                    <label
                      id={`${intervalId}-label`}
                      htmlFor={intervalId}
                      className="text-base font-medium text-kumo-default"
                    >
                      Every
                    </label>
                    <div className="flex min-w-0 items-center gap-2">
                      <Input
                        id={intervalId}
                        aria-labelledby={`${intervalId}-label`}
                        type="number"
                        min={1}
                        max={999}
                        className="w-16"
                        value={repeatInterval}
                        onChange={(e) => setRepeatInterval(Math.max(1, Number(e.target.value) || 1))}
                      />
                      <span className="truncate text-sm text-kumo-subtle">
                        {RECURRENCE_UNIT[repeat]}
                        {repeatInterval === 1 ? "" : "s"}
                      </span>
                    </div>
                  </div>
                  <SelectField
                    label="Counted from"
                    className="w-full"
                    value={repeatAnchor}
                    onChange={setRepeatAnchor}
                    options={[
                      { value: "scheduled", label: "Due date" },
                      { value: "completion", label: "Completion" }
                    ]}
                  />
                </>
              )}
            </div>
          )}
          <Input
            aria-label="Tags"
            label="Tags"
            className="w-full"
            placeholder="Separate with commas"
            value={tagsStr}
            onChange={(e) => setTagsStr(e.target.value)}
          />
        </details>
        {!isNote && repeat !== "none" && !dueDate && (
          <p className="text-xs text-kumo-danger">Choose a due date for the first occurrence.</p>
        )}
        {isNote && (
          <Checkbox
            label="Pin to project — include in every agent's opening brief"
            checked={pinned}
            onCheckedChange={setPinned}
          />
        )}
        {showParentPicker && projectTasks && projectTasks.length > 0 && (
          <SelectField
            label={isNote ? "Link to task" : "Sub-task of"}
            className="w-full"
            value={parentId || NO_PARENT}
            onChange={(v) => setParentId(v === NO_PARENT ? "" : v)}
            options={[
              { value: NO_PARENT, label: "None" },
              ...projectTasks.map((t) => ({
                value: t.id,
                label: displayTitle(t),
                hint: project?.key && t.sequenceId ? `${project.key}-${t.sequenceId}` : undefined
              }))
            ]}
          />
        )}
        <div className="flex justify-end sm:justify-between items-center pt-1">
          <div className="hidden sm:block text-xxs text-kumo-subtle">
            <kbd>{MOD_KEY}</kbd>+<kbd>Enter</kbd> to submit · <kbd>Esc</kbd> to close
          </div>
          <div className="flex gap-2">
            <Button type="button" onClick={close}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={!valid || write.isPending}>
              {write.isPending ? "Creating…" : `Create ${KIND_LABEL[kind]}`}
            </Button>
          </div>
        </div>
        {write.error && <div className="text-xs text-kumo-danger">{(write.error as Error).message}</div>}
      </form>
    </ModalShell>
  );
}

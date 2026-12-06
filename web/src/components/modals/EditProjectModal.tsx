import { Button } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import { useEffect, useState } from "react";
import { useMe, useProject, useUpdateProject } from "../../api/hooks";
import type { ProjectStatus, ProjectVisibility } from "../../api/types";
import { DEFAULT_PROJECT_COLOR, DEFAULT_PROJECT_ICON } from "../../lib/projectTheme";
import { PROJECT_STATUS_OPTIONS, projectVisibilityOptions } from "../../lib/projectStatus";
import { useModals } from "../../state/modals";
import { IconColorPicker } from "../IconColorPicker";
import { ModalShell } from "../ModalShell";
import { SelectField } from "../SelectField";

export function EditProjectModal({ projectId }: { projectId: string }) {
  const { data: project } = useProject(projectId);
  const update = useUpdateProject();
  const { close } = useModals();
  const { data: me } = useMe();

  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [visibility, setVisibility] = useState<ProjectVisibility>("private");
  const [status, setStatus] = useState<ProjectStatus>("active");
  const [color, setColor] = useState(DEFAULT_PROJECT_COLOR);
  const [icon, setIcon] = useState(DEFAULT_PROJECT_ICON);

  useEffect(() => {
    if (project) {
      setName(project.name);
      setDescription(project.description);
      setStatus(project.status);
      setColor(project.color);
      setIcon(project.icon);
      setVisibility(project.visibility);
    }
  }, [
    project?.id,
    project?.name,
    project?.description,
    project?.status,
    project?.color,
    project?.icon,
    project?.visibility
  ]);

  if (!project) {
    return (
      <ModalShell title="Project settings" width="sm:w-md">
        <div className="p-4 text-sm text-kumo-subtle">Loading…</div>
      </ModalShell>
    );
  }

  const loadedProject = project;
  const dirty =
    name !== loadedProject.name ||
    description.trim() !== loadedProject.description ||
    status !== loadedProject.status ||
    color !== loadedProject.color ||
    icon !== loadedProject.icon ||
    visibility !== loadedProject.visibility;
  // Without accounts there is nobody to share with, and only the owner decides.
  const canShare = Boolean(me) && loadedProject.ownerUserId === me?.id;
  const valid = name.trim().length > 0;

  return (
    <ModalShell title={`Settings · ${loadedProject.key}`} width="sm:w-md">
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          if (!dirty || !valid) return;
          await update.mutateAsync({
            id: loadedProject.id,
            fields: {
              name: name.trim(),
              description: description.trim(),
              status,
              color,
              icon,
              ...(visibility !== loadedProject.visibility ? { visibility } : {})
            }
          });
          close();
        }}
        className="p-4 space-y-4"
      >
        <Input
          autoFocus
          label="Name"
          className="w-full"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <Input
          label="Description"
          className="w-full"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder="e.g. Marketing site for the bakery, repo acme/site"
          maxLength={300}
          description="One line on what this project is. Agents use it to pick the right project."
        />
        <IconColorPicker
          icon={icon}
          color={color}
          onIconChange={setIcon}
          onColorChange={setColor}
        />
        <SelectField
          label="Status"
          className="w-full"
          value={status}
          onChange={setStatus}
          options={PROJECT_STATUS_OPTIONS}
        />
        {me && (
          <div className="space-y-1">
            <SelectField
              label="Who can see it"
              className="w-full"
              value={visibility}
              onChange={setVisibility}
              options={projectVisibilityOptions("only the owner and their agents")}
              disabled={!canShare}
            />
            {!canShare && (
              <div className="text-xxs text-kumo-subtle">
                Only the person who owns this project can change who sees it.
              </div>
            )}
          </div>
        )}
        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" onClick={close}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" disabled={!dirty || !valid || update.isPending}>
            {update.isPending ? "Saving…" : "Save"}
          </Button>
        </div>
        {update.error && (
          <div className="text-xs text-kumo-danger">{(update.error as Error).message}</div>
        )}
      </form>
    </ModalShell>
  );
}

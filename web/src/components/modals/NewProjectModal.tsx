import { Button } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { useCreateProject } from "../../api/hooks";
import type { ProjectStatus, ProjectVisibility } from "../../api/types";
import { DEFAULT_PROJECT_COLOR, DEFAULT_PROJECT_ICON } from "../../lib/projectTheme";
import { PROJECT_STATUS_OPTIONS, projectVisibilityOptions } from "../../lib/projectStatus";
import { useModals } from "../../state/modals";
import { IconColorPicker } from "../IconColorPicker";
import { ModalShell } from "../ModalShell";
import { SelectField } from "../SelectField";

export function NewProjectModal() {
  const [key, setKey] = useState("");
  const [name, setName] = useState("");
  const [status, setStatus] = useState<ProjectStatus>("active");
  const [visibility, setVisibility] = useState<ProjectVisibility>("private");
  const [description, setDescription] = useState("");
  const [color, setColor] = useState(DEFAULT_PROJECT_COLOR);
  const [icon, setIcon] = useState(DEFAULT_PROJECT_ICON);
  const create = useCreateProject();
  const { close } = useModals();
  const navigate = useNavigate();

  const valid = /^[A-Z][A-Z0-9_]{0,19}$/.test(key) && name.trim().length > 0;

  return (
    <ModalShell title="New project" width="sm:w-md">
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          if (!valid) return;
          const p = await create.mutateAsync({
            key: key.trim(),
            name: name.trim(),
            status,
            color,
            icon,
            visibility,
            description: description.trim()
          });
          close();
          navigate(`/p/${p.key}`);
        }}
        className="p-4 space-y-4"
      >
        <Input
          autoFocus
          label="Key"
          className="w-full font-mono placeholder:font-sans"
          value={key}
          onChange={(e) => setKey(e.target.value.toUpperCase())}
          placeholder="e.g. BOT"
          maxLength={20}
          description="Short uppercase prefix for task ids, like BOT-12."
        />
        <Input
          label="Name"
          className="w-full"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="e.g. Marketing site"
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
        <SelectField
          label="Who can see it"
          className="w-full"
          value={visibility}
          onChange={setVisibility}
          options={projectVisibilityOptions("only you and your agents")}
        />
        <Input
          label="Description (optional)"
          className="w-full"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder="e.g. Marketing site for the bakery, repo acme/site"
          maxLength={300}
          description="One line on what this project is. Agents use it to pick the right project."
        />
        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" onClick={close}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" disabled={!valid || create.isPending}>
            {create.isPending ? "Creating…" : "Create project"}
          </Button>
        </div>
        {create.error && (
          <div className="text-xs text-kumo-danger">{(create.error as Error).message}</div>
        )}
      </form>
    </ModalShell>
  );
}

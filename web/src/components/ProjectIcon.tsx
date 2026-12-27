import type { Project } from "../api/types";
import { getProjectIcon, isFilledIcon } from "../lib/projectTheme";

interface ProjectIconProps {
  color: string;
  icon: string;
  size?: number;
  className?: string;
}

export function ProjectIcon({ color, icon, size = 12, className = "" }: ProjectIconProps) {
  const Icon = getProjectIcon(icon);
  const filled = isFilledIcon(icon);
  return (
    <Icon
      size={size}
      className={`shrink-0 ${className}`}
      color={color}
      weight={filled ? "fill" : "bold"}
    />
  );
}

/**
 * A project's colour as text. The raw swatches are too light to read at 12px;
 * at 58% the lightest one (yellow) still has 4.5:1 contrast on white.
 */
export function projectInk(color: string): string {
  return `color-mix(in srgb, ${color} 58%, var(--text-color-kumo-default))`;
}

export function ProjectKey({ project, className = "" }: { project: Project; className?: string }) {
  return (
    <span title={project.key} className={`truncate font-mono tabular-nums ${className}`} style={{ color: projectInk(project.color) }}>
      {project.key}
    </span>
  );
}

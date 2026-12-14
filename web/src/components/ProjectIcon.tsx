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

export function ProjectKey({ project, className = "" }: { project: Project; className?: string }) {
  // Keep the raw project color on the icon; light swatches alone are unreadable as small text.
  const color = `color-mix(in srgb, ${project.color} 36%, var(--text-color-kumo-default))`;
  return (
    <span title={project.key} className={`truncate font-mono tabular-nums ${className}`} style={{ color }}>
      {project.key}
    </span>
  );
}

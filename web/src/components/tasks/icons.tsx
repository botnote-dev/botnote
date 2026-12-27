import type { ReactNode } from "react";
import type { Priority } from "../../api/types";
import { RepeatIcon } from "../../icons";

/*
 * Status and priority are drawn here and not taken from the icon set: they carry
 * colour and state, and must stay readable at 11px. They share one 14-unit grid
 * and one 1.5 line, and every mark is centred on (7, 7) so it lines up with text.
 */
function Mark({
  size,
  tone,
  label,
  children
}: {
  size: number;
  tone: string;
  label?: string;
  children: ReactNode;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 14 14"
      fill="none"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={`shrink-0 ${tone}`}
      {...(label ? { role: "img", "aria-label": label } : { "aria-hidden": true })}
    >
      {label && <title>{label}</title>}
      {children}
    </svg>
  );
}

const Ring = () => <circle cx="7" cy="7" r="6" stroke="currentColor" strokeWidth="1.5" />;

/** `overdue` turns an unfinished mark red; finished ones are never late. */
export function StatusCircle({
  status,
  size = 14,
  overdue = false
}: {
  status: string;
  size?: number;
  overdue?: boolean;
}) {
  if (status === "done") {
    return (
      <Mark size={size} tone="text-(--color-kumo-success)">
        <circle cx="7" cy="7" r="6.75" fill="currentColor" />
        <path d="M4.2 7.2 6.2 9.2 9.8 5.2" strokeWidth="1.5" className="stroke-kumo-base" />
      </Mark>
    );
  }
  if (status === "in_progress") {
    return (
      <Mark size={size} tone={overdue ? "text-(--color-kumo-danger)" : "text-(--color-kumo-warning)"}>
        <Ring />
        <path d="M7 3.5a3.5 3.5 0 0 1 0 7z" fill="currentColor" />
      </Mark>
    );
  }
  if (status === "rejected") {
    return (
      <Mark size={size} tone="text-kumo-placeholder">
        <Ring />
        <path d="m5 5 4 4M9 5 5 9" stroke="currentColor" strokeWidth="1.5" />
      </Mark>
    );
  }
  return (
    <Mark size={size} tone={overdue ? "text-(--color-kumo-danger)" : "text-kumo-placeholder"}>
      <Ring />
    </Mark>
  );
}

const PRIORITY_TONE: Record<Priority, string> = {
  urgent: "text-(--color-kumo-danger)",
  high: "text-(--color-kumo-warning)",
  medium: "text-(--color-kumo-info)",
  low: "text-kumo-placeholder",
  none: "text-kumo-placeholder"
};
const PRIORITY_BARS: Partial<Record<Priority, number>> = { high: 3, medium: 2, low: 1 };

/** Priority glyph. It carries its own name, so it never needs a label next to it. */
export function PriorityIcon({ priority, size = 14 }: { priority: Priority; size?: number }) {
  const label = priority === "none" ? PRIORITY_LABEL.none : `${PRIORITY_LABEL[priority]} priority`;
  const bars = PRIORITY_BARS[priority];
  return (
    <Mark size={size} tone={PRIORITY_TONE[priority]} label={label}>
      {priority === "urgent" ? (
        <>
          <rect x="1.5" y="1.5" width="11" height="11" rx="3" fill="currentColor" />
          <path d="M7 4.25v3M7 9.75h.01" strokeWidth="1.6" className="stroke-kumo-base" />
        </>
      ) : bars ? (
        [
          { x: 1.75, y: 8 },
          { x: 5.75, y: 5 },
          { x: 9.75, y: 2 }
        ].map(({ x, y }, i) => (
          <rect key={x} x={x} y={y} width="2.5" height={12 - y} rx="1" fill="currentColor" opacity={i < bars ? 1 : 0.28} />
        ))
      ) : (
        <path d="M3 7h.01M7 7h.01M11 7h.01" stroke="currentColor" strokeWidth="1.8" />
      )}
    </Mark>
  );
}

export function RecurrenceIcon({ size = 12, className = "" }: { size?: number; className?: string }) {
  return <RepeatIcon size={size} className={`shrink-0 ${className}`} />;
}

export const PRIORITY_LABEL: Record<Priority, string> = {
  urgent: "Urgent",
  high: "High",
  medium: "Medium",
  low: "Low",
  none: "No priority"
};

export const STATUS_LABEL: Record<string, string> = {
  open: "Open",
  in_progress: "In progress",
  done: "Done",
  rejected: "Cancelled"
};

export const TASK_STATUS_OPTIONS = ["open", "in_progress", "done", "rejected"] as const;

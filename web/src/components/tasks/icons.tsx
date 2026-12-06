import type { Priority } from "../../api/types";

export function StatusCircle({
  status,
  size = 14
}: {
  status: string;
  size?: number;
}) {
  const stroke = "currentColor";
  if (status === "done") {
    return (
      <svg width={size} height={size} viewBox="0 0 14 14" className="text-(--color-kumo-success) shrink-0">
        <circle cx="7" cy="7" r="6" fill="currentColor" />
        <path
          d="M4 7.4L6.2 9.5L10 5.5"
          strokeWidth="1.6"
          className="stroke-kumo-base"
          strokeLinecap="round"
          strokeLinejoin="round"
          fill="none"
        />
      </svg>
    );
  }
  if (status === "in_progress") {
    return (
      <svg width={size} height={size} viewBox="0 0 14 14" className="text-(--color-kumo-warning) shrink-0">
        <circle cx="7" cy="7" r="6" stroke={stroke} strokeWidth="1.4" fill="none" />
        <path d="M7 1 a6 6 0 0 1 0 12 z" fill="currentColor" />
      </svg>
    );
  }
  if (status === "rejected") {
    return (
      <svg width={size} height={size} viewBox="0 0 14 14" className="text-(--color-kumo-danger) shrink-0">
        <circle cx="7" cy="7" r="6" stroke={stroke} strokeWidth="1.4" fill="none" />
        <path d="M4 4l6 6M10 4l-6 6" stroke={stroke} strokeWidth="1.4" strokeLinecap="round" />
      </svg>
    );
  }
  return (
    <svg width={size} height={size} viewBox="0 0 14 14" className="text-kumo-placeholder shrink-0">
      <circle cx="7" cy="7" r="6" stroke={stroke} strokeWidth="1.4" fill="none" />
    </svg>
  );
}

/** Priority glyph. It carries its own name, so it never needs a label next to it. */
export function PriorityIcon({ priority, size = 14 }: { priority: Priority; size?: number }) {
  const label = priority === "none" ? PRIORITY_LABEL.none : `${PRIORITY_LABEL[priority]} priority`;
  if (priority === "urgent") {
    return (
      <svg width={size} height={size} viewBox="0 0 14 14" className="text-(--color-kumo-danger) shrink-0" role="img" aria-label={label}>
        <title>{label}</title>
        <rect x="2" y="2" width="10" height="10" rx="2" fill="currentColor" />
        <path d="M7 4v3.5M7 9.5h.01" strokeWidth="1.6" strokeLinecap="round" className="stroke-kumo-base" />
      </svg>
    );
  }
  if (priority === "high") {
    return (
      <svg width={size} height={size} viewBox="0 0 14 14" className="text-(--color-kumo-warning) shrink-0" role="img" aria-label={label}>
        <title>{label}</title>
        <rect x="2" y="8" width="2.5" height="4" rx="0.5" fill="currentColor" />
        <rect x="5.75" y="5" width="2.5" height="7" rx="0.5" fill="currentColor" />
        <rect x="9.5" y="2" width="2.5" height="10" rx="0.5" fill="currentColor" />
      </svg>
    );
  }
  if (priority === "medium") {
    return (
      <svg width={size} height={size} viewBox="0 0 14 14" className="text-(--color-kumo-info) shrink-0" role="img" aria-label={label}>
        <title>{label}</title>
        <rect x="2" y="8" width="2.5" height="4" rx="0.5" fill="currentColor" />
        <rect x="5.75" y="5" width="2.5" height="7" rx="0.5" fill="currentColor" />
        <rect x="9.5" y="2" width="2.5" height="10" rx="0.5" opacity="0.3" fill="currentColor" />
      </svg>
    );
  }
  if (priority === "low") {
    return (
      <svg width={size} height={size} viewBox="0 0 14 14" className="text-kumo-placeholder shrink-0" role="img" aria-label={label}>
        <title>{label}</title>
        <rect x="2" y="8" width="2.5" height="4" rx="0.5" fill="currentColor" />
        <rect x="5.75" y="5" width="2.5" height="7" rx="0.5" opacity="0.3" fill="currentColor" />
        <rect x="9.5" y="2" width="2.5" height="10" rx="0.5" opacity="0.3" fill="currentColor" />
      </svg>
    );
  }
  return (
    <svg width={size} height={size} viewBox="0 0 14 14" className="text-kumo-placeholder shrink-0" role="img" aria-label={label}>
        <title>{label}</title>
      <line x1="3" y1="7" x2="11" y2="7" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeDasharray="1.5 1.5" />
    </svg>
  );
}

export function RecurrenceIcon({
  size = 12,
  className = ""
}: {
  size?: number;
  className?: string;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 14 14"
      fill="none"
      className={`shrink-0 ${className}`}
      aria-hidden="true"
    >
      <path
        d="M2.5 7a4.5 4.5 0 0 1 7.7-3.2L11.5 5"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M11.5 2v3h-3"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M11.5 7a4.5 4.5 0 0 1-7.7 3.2L2.5 9"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M2.5 12V9h3"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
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

export const TASK_STATUS_OPTIONS = [
  "open",
  "in_progress",
  "done",
  "rejected"
] as const;

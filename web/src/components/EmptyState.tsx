import type { Icon } from "@phosphor-icons/react";
import type { ReactNode } from "react";

/**
 * What a page shows when it has nothing to list: what belongs here, and at most
 * two ways to start.
 */
export function EmptyState({
  icon: EmptyIcon,
  title,
  children,
  action
}: {
  icon: Icon;
  title: ReactNode;
  children?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="enter-rise flex flex-col items-center px-6 py-14 text-center">
      <span className="mb-4 grid size-12 place-items-center rounded-xl border border-kumo-line bg-kumo-base text-kumo-subtle shadow-xs">
        <EmptyIcon size={22} />
      </span>
      <div className="text-balance text-sm font-medium text-kumo-default">{title}</div>
      {children && <p className="mt-1 max-w-sm text-pretty text-xs text-kumo-subtle">{children}</p>}
      {action && <div className="mt-4 flex flex-wrap justify-center gap-2">{action}</div>}
    </div>
  );
}

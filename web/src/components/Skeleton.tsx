/** Title widths, so the placeholder reads as a list of titles and not as a table. */
const WIDTHS = ["62%", "48%", "71%", "39%", "56%", "66%"];

function Bar({ className = "", width }: { className?: string; width?: string }) {
  return <span className={`pending-bar block h-3 rounded ${className}`} style={width ? { width } : undefined} />;
}

/**
 * Placeholder for a list of tasks, at the height of the real rows so nothing
 * moves when they arrive. CSS keeps it invisible for the first 250ms: a load
 * that short should not flash.
 */
export function ListSkeleton({ rows = 6, label = "Loading" }: { rows?: number; label?: string }) {
  return (
    <div role="status" aria-label={label} className="pending-block panel">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex h-9 items-center gap-2.5 px-2" aria-hidden>
          <Bar className="size-3.5 shrink-0 rounded-full" />
          <Bar className="hidden w-12 shrink-0 sm:block" />
          <span className="min-w-0 flex-1 sm:pl-5">
            <Bar width={WIDTHS[i % WIDTHS.length]} />
          </span>
          <Bar className="w-10 shrink-0" />
        </div>
      ))}
    </div>
  );
}

/** Placeholder for the detail drawer: header line, title, fields, then body text. */
export function DetailSkeleton() {
  return (
    <div role="status" aria-label="Loading" className="pending-block min-w-0 flex-1 space-y-6 pr-6">
      <Bar className="w-24" />
      <Bar className="h-5" width="70%" />
      <div className="grid grid-cols-2 gap-4">
        {WIDTHS.slice(0, 4).map((width) => (
          <Bar key={width} width={width} />
        ))}
      </div>
      <div className="space-y-3">
        {WIDTHS.slice(0, 4).map((width) => (
          <Bar key={width} width={width} />
        ))}
      </div>
    </div>
  );
}

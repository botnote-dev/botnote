import { detailTime, exactTime, listTime } from "../lib/time";

/** A time as the app shows it everywhere; the exact timestamp is in the tooltip. */
export function Timestamp({
  value,
  variant = "list",
  className
}: {
  value: string;
  variant?: "list" | "detail";
  className?: string;
}) {
  return (
    <time dateTime={value} title={exactTime(value)} className={className}>
      {variant === "detail" ? detailTime(value) : listTime(value)}
    </time>
  );
}

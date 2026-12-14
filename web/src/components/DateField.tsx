import { Button } from "@cloudflare/kumo/components/button";
import { DatePicker } from "@cloudflare/kumo/components/date-picker";
import { Popover } from "@cloudflare/kumo/components/popover";
import { cn } from "@cloudflare/kumo/utils";
import { CalendarBlankIcon } from "@phosphor-icons/react";
import { format } from "date-fns";
import { useId, useState, type ReactNode } from "react";
import { detailDate } from "../lib/time";

function parseDay(value: string): Date | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  return match ? new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])) : undefined;
}

/**
 * The app's one date field: a button that opens Kumo's calendar. The value is a
 * `yyyy-MM-dd` string, or "" for no date.
 */
export function DateField({
  label,
  "aria-label": ariaLabel,
  value,
  onChange,
  size = "base",
  placeholder = "No date",
  disabled,
  className
}: {
  label?: ReactNode;
  "aria-label"?: string;
  value: string;
  onChange: (value: string) => void;
  size?: "sm" | "base";
  placeholder?: string;
  disabled?: boolean;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const labelId = useId();
  const selected = parseDay(value);

  function pick(next: string) {
    onChange(next);
    setOpen(false);
  }

  const field = (
    <Popover open={open} onOpenChange={setOpen}>
      <Popover.Trigger
        render={
          <Button
            type="button"
            size={size}
            disabled={disabled}
            aria-label={ariaLabel}
            aria-labelledby={label ? labelId : undefined}
            className={cn("min-w-0 justify-between bg-kumo-control font-normal", className)}
          />
        }
      >
        <span className={cn("truncate tabular-nums", !selected && "text-kumo-placeholder")}>
          {selected ? detailDate(selected) : placeholder}
        </span>
        <CalendarBlankIcon size={size === "sm" ? 14 : 16} className="shrink-0 text-kumo-subtle" />
      </Popover.Trigger>
      <Popover.Content align="start" sideOffset={4} className="p-2">
        <DatePicker
          mode="single"
          weekStartsOn={1}
          autoFocus
          selected={selected}
          defaultMonth={selected}
          onChange={(day) => pick(day ? format(day, "yyyy-MM-dd") : "")}
        />
        <div className="mt-1 flex justify-between border-t border-kumo-hairline pt-2">
          <Button type="button" size="sm" variant="ghost" onClick={() => pick(format(new Date(), "yyyy-MM-dd"))}>
            Today
          </Button>
          <Button type="button" size="sm" variant="ghost" disabled={!selected} onClick={() => pick("")}>
            Clear
          </Button>
        </div>
      </Popover.Content>
    </Popover>
  );

  if (!label) return field;
  return (
    <div className="grid min-w-0 gap-2">
      <span id={labelId} className="text-base font-medium text-kumo-default">
        {label}
      </span>
      {field}
    </div>
  );
}

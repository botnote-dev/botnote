import { Select } from "@cloudflare/kumo/components/select";
import { cn } from "@cloudflare/kumo/utils";
import type { ReactNode } from "react";

export interface SelectOption<T extends string> {
  value: T;
  label: string;
  /** Explains the option; shown after the label in subtle text. */
  hint?: string;
  icon?: ReactNode;
}

/** The app's one select: every dropdown in a form goes through here. */
export function SelectField<T extends string>({
  label,
  "aria-label": ariaLabel,
  value,
  onChange,
  options,
  size = "base",
  placeholder,
  disabled,
  className
}: {
  label?: ReactNode;
  "aria-label"?: string;
  /** An empty string that matches no option shows the placeholder. */
  value: T | "";
  onChange: (value: T) => void;
  options: ReadonlyArray<SelectOption<T>>;
  size?: "sm" | "base";
  placeholder?: string;
  disabled?: boolean;
  className?: string;
}) {
  const byValue = new Map(options.map((o) => [o.value, o]));
  const selected = byValue.has(value as T) ? (value as T) : null;
  return (
    <div className={cn("min-w-0", className)}>
      <Select<T>
        size={size}
        label={label}
        aria-label={ariaLabel}
        value={selected}
        disabled={disabled}
        placeholder={placeholder}
        onValueChange={(v) => {
          if (v !== null) onChange(v);
        }}
        renderValue={(v) => <OptionLabel option={byValue.get(v) ?? { value: v, label: v }} />}
        className="w-full min-w-0"
      >
        {options.map((o) => (
          <Select.Option key={o.value} value={o.value} className="py-1 text-sm">
            <OptionLabel option={o} />
          </Select.Option>
        ))}
      </Select>
    </div>
  );
}

function OptionLabel<T extends string>({ option }: { option: SelectOption<T> }) {
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      {option.icon}
      <span className="truncate">
        {option.label}
        {option.hint && <span className="text-kumo-subtle"> · {option.hint}</span>}
      </span>
    </span>
  );
}

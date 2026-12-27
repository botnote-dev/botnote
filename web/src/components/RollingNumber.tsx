import { useEffect, useRef, useState } from "react";

/**
 * A number that shows which way it went: a higher value rolls in from below, a
 * lower one from above. The first value appears without motion.
 */
export function RollingNumber({ value, suffix = "" }: { value: number; suffix?: string }) {
  const previous = useRef(value);
  const [direction, setDirection] = useState<"up" | "down">();

  useEffect(() => {
    if (value === previous.current) return;
    setDirection(value > previous.current ? "up" : "down");
    previous.current = value;
  }, [value]);

  return (
    <span className="inline-flex overflow-hidden tabular-nums">
      <span key={`${value}-${direction}`} className={direction && (direction === "up" ? "roll-up" : "roll-down")}>
        {value}
        {suffix}
      </span>
    </span>
  );
}

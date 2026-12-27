import { useEffect, useState } from "react";

/**
 * Keeps returning the last non-null value for `ms` after it turns null, so
 * what it opened can animate out before it unmounts. A new value shows at once.
 */
export function useLingering<T>(value: T | null, ms: number): T | null {
  const [last, setLast] = useState(value);
  if (value !== null && value !== last) setLast(value);

  useEffect(() => {
    if (value !== null) return;
    const timer = setTimeout(() => setLast(null), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);

  return value ?? last;
}

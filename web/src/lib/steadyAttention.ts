import { useEffect, useState } from "react";

export const STEADY_MS = 700;

/**
 * Whether this page has been in front of the person, in a focused window,
 * for a moment without a break. A button that gives something away waits for
 * it: another site can put its own window over this one, ask for a double
 * click and close on the first press, so that the second lands here before
 * the person has seen the page. Refusing to be framed does not stop that.
 */
export function useSteadyAttention(ms: number = STEADY_MS): boolean {
  const [steady, setSteady] = useState(false);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const lose = () => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      setSteady(false);
    };
    // Coming to the front always starts the wait again, whatever went before.
    const look = () => {
      lose();
      if (document.visibilityState !== "visible" || !document.hasFocus()) return;
      timer = setTimeout(() => {
        timer = null;
        setSteady(true);
      }, ms);
    };
    window.addEventListener("focus", look);
    window.addEventListener("blur", lose);
    document.addEventListener("visibilitychange", look);
    look();
    return () => {
      window.removeEventListener("focus", look);
      window.removeEventListener("blur", lose);
      document.removeEventListener("visibilitychange", look);
      if (timer !== null) clearTimeout(timer);
    };
  }, [ms]);

  return steady;
}

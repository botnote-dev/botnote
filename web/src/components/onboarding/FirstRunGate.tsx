import { useEffect, type ReactNode } from "react";
import { usePersistedState } from "../../hooks/usePersistedState";
import { FirstRunGuide } from "./FirstRunGuide";
import { useBrowserTimezoneDefault, useFirstRun } from "./useFirstRun";

/** Shows the guide in place of `children` while the instance is empty. */
export function FirstRunGate({ children }: { children: ReactNode }) {
  const { loading, empty } = useFirstRun();
  // A browser that has seen work here draws the page at once instead of
  // waiting for the answer it almost certainly knows.
  const [hadWork, setHadWork] = usePersistedState("botnote.hasWork", false);
  useEffect(() => {
    if (!loading) setHadWork(!empty);
  }, [loading, empty, setHadWork]);
  useBrowserTimezoneDefault(empty);

  if (loading) return hadWork ? <>{children}</> : null;
  return empty ? <FirstRunGuide firstRun /> : <>{children}</>;
}

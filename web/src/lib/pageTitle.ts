import { useEffect } from "react";

const APP_NAME = "botnote";

export function formatTitle(page: string | null | undefined): string {
  const trimmed = page?.trim();
  return trimmed ? `${trimmed} · ${APP_NAME}` : APP_NAME;
}

type Layer = "page" | "overlay";

// The drawer sits over a page and names the tab while it is open; closing it
// must give the page's own title back, so both are kept and the overlay wins.
const titles: Record<Layer, string | null> = { page: null, overlay: null };

function apply() {
  if (typeof document === "undefined") return;
  document.title = formatTitle(titles.overlay ?? titles.page);
}

function useTitleLayer(layer: Layer, title: string | null | undefined) {
  useEffect(() => {
    const value = title ?? null;
    titles[layer] = value;
    apply();
    return () => {
      if (titles[layer] === value) {
        titles[layer] = null;
        apply();
      }
    };
  }, [layer, title]);
}

/** Names the browser tab after the current page: `<title> · botnote`. */
export function usePageTitle(title: string | null | undefined) {
  useTitleLayer("page", title);
}

/** Names the tab after whatever is open on top of the page (the entity drawer). */
export function useOverlayTitle(title: string | null | undefined) {
  useTitleLayer("overlay", title);
}

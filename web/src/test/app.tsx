import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import { MemoryRouter, useLocation, useNavigate, type NavigateFunction } from "react-router-dom";
import { vi } from "vitest";
import App from "../App";

type Responder = (url: URL, init?: RequestInit) => { status?: number; body: unknown } | undefined;

const DEFAULT_BODIES: Array<[RegExp, unknown]> = [
  [/^\/v1\/tasks\/range/, { scheduled: [], overdue: [], backlog: [], virtual: [] }],
  [/^\/v1\/auth\/whoami/, { authenticated: true, user: null }],
  [/^\/health/, { ok: true, version: "0.0.0-test" }]
];

/** jsdom lacks the layout observers Kumo mounts, and the app must not reach a server. */
export function stubBrowser(respond?: Responder) {
  window.matchMedia ??= ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false
  })) as typeof window.matchMedia;
  Element.prototype.getAnimations ??= () => [];
  Element.prototype.scrollIntoView ??= () => {};
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      const custom = respond?.(url, init);
      const path = url.pathname;
      const body = custom
        ? custom.body
        : (DEFAULT_BODIES.find(([pattern]) => pattern.test(path))?.[1] ?? []);
      return new Response(JSON.stringify(body), {
        status: custom?.status ?? 200,
        headers: { "content-type": "application/json" }
      });
    })
  );
}

export const router: { navigate: NavigateFunction | null } = { navigate: null };

function LocationProbe() {
  const location = useLocation();
  router.navigate = useNavigate();
  return <output data-testid="location">{location.pathname + location.search}</output>;
}

export function renderApp(path: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <App />
        <LocationProbe />
      </MemoryRouter>
    </QueryClientProvider>
  );
}

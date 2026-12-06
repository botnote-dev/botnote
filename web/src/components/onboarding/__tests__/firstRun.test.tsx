import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderApp, stubBrowser } from "../../../test/app";

const PROJECT = {
  id: "p-1",
  key: "BOT",
  name: "botnote",
  status: "active",
  color: "#f97316",
  icon: "circle",
  description: "",
  visibility: "private",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z"
};
const TASK = { id: "e-1", kind: "task", title: "First", status: "open", tags: [], metadata: {} };

interface Instance {
  projects: unknown[];
  tasks: unknown[];
  status: { agentSeenAt: string | null; via: string | null };
  settings: { timezone: string; timezoneSet: boolean; contentLanguage: null; updatedAt: string };
  user: { id: string; email: string; name: string; role: string } | null;
  patches: unknown[];
}

let instance: Instance;

beforeEach(() => {
  window.localStorage.clear();
  instance = {
    projects: [],
    tasks: [],
    status: { agentSeenAt: null, via: null },
    settings: { timezone: "UTC", timezoneSet: false, contentLanguage: null, updatedAt: "2026-01-01T00:00:00.000Z" },
    user: null,
    patches: []
  };
  vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockReturnValue({
    timeZone: "Asia/Shanghai"
  } as Intl.ResolvedDateTimeFormatOptions);
  stubBrowser((url, init) => {
    if (url.pathname === "/v1/projects") return { body: instance.projects };
    if (url.pathname === "/v1/recent") return { body: instance.tasks };
    if (url.pathname === "/v1/setup/status") return { body: instance.status };
    if (url.pathname === "/v1/auth/whoami") return { body: { authenticated: true, user: instance.user } };
    if (url.pathname === "/v1/settings/workspace") {
      if (init?.method === "PATCH") {
        const patch = JSON.parse(String(init.body));
        instance.patches.push(patch);
        instance.settings = { ...instance.settings, ...patch, timezoneSet: true };
      }
      return { body: instance.settings };
    }
    return undefined;
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const connection = () => screen.getByRole("status", { name: "Agent connection" });
const heading = () => screen.findByRole("heading", { level: 1, name: "Connect your agent" });

describe("first-run guide", () => {
  it("replaces the empty calendar and offers only sentences that carry no secret", async () => {
    renderApp("/");
    expect(await heading()).toBeTruthy();
    expect(screen.queryByRole("tab", { name: "Week" })).toBeNull();

    const origin = window.location.origin;
    expect(screen.getByText(`Read ${origin}/setup.md and set up botnote`)).toBeTruthy();
    expect(screen.getByText(`npx botnote setup --url ${origin}`)).toBeTruthy();
    expect(screen.getByText("Use botnote to manage work in this repository")).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/bn_|token|password/i);
    expect(connection().textContent).toContain("Waiting for your agent…");
  });

  it("copies the sentence for the agent", async () => {
    const user = userEvent.setup();
    renderApp("/");
    await heading();
    await user.click(screen.getByRole("button", { name: "Copy the sentence for your agent" }));
    expect(await navigator.clipboard.readText()).toBe(
      `Read ${window.location.origin}/setup.md and set up botnote`
    );
    expect(screen.getByRole("button", { name: "Copy the sentence for your agent" }).textContent).toBe("Copied");
  });

  it("is not shown once the instance has a project or a task", async () => {
    instance.projects = [PROJECT];
    renderApp("/");
    expect(await screen.findByRole("tab", { name: "Week" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Connect your agent" })).toBeNull();
  });

  it("counts a task outside any project as work", async () => {
    instance.tasks = [TASK];
    renderApp("/");
    expect(await screen.findByRole("tab", { name: "Week" })).toBeTruthy();
  });

  it("turns to Connected and then into the calendar without a reload", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    renderApp("/");
    await heading();

    instance.status = { agentSeenAt: new Date().toISOString(), via: "mcp" };
    await vi.advanceTimersByTimeAsync(4_100);
    await waitFor(() => expect(connection().textContent).toContain("Connected"));
    expect(connection().textContent).toContain("An agent called this instance");
    expect(screen.getByLabelText("Step 1 done")).toBeTruthy();

    instance.projects = [PROJECT];
    await vi.advanceTimersByTimeAsync(4_100);
    expect(await screen.findByRole("tab", { name: "Week" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Connect your agent" })).toBeNull();
  });

  it("opens the New project modal from the quiet link", async () => {
    renderApp("/");
    await heading();
    await userEvent.click(screen.getByRole("button", { name: "Create a project by hand" }));
    expect(await screen.findByRole("dialog")).toBeTruthy();
  });

  it("stays reachable at /setup on an instance that has work", async () => {
    instance.projects = [PROJECT];
    instance.status = { agentSeenAt: new Date().toISOString(), via: "token" };
    renderApp("/setup");
    expect(await heading()).toBeTruthy();
    await waitFor(() => expect(connection().textContent).toContain("An API token was used"));
    expect(screen.getByRole("link", { name: "Back to Settings" }).getAttribute("href")).toBe("/settings/account");
  });
});

describe("workspace timezone on a fresh instance", () => {
  it("saves the browser's zone when nobody chose one", async () => {
    renderApp("/");
    await heading();
    await waitFor(() => expect(instance.patches).toEqual([{ timezone: "Asia/Shanghai" }]));
  });

  it("leaves a zone somebody chose alone, UTC included", async () => {
    instance.settings.timezoneSet = true;
    renderApp("/");
    await heading();
    await new Promise((r) => setTimeout(r, 50));
    expect(instance.patches).toEqual([]);
  });

  it("does not touch an instance that already has work", async () => {
    instance.projects = [PROJECT];
    renderApp("/");
    await screen.findByRole("tab", { name: "Week" });
    await new Promise((r) => setTimeout(r, 50));
    expect(instance.patches).toEqual([]);
  });

  it("does not try as a member, who may not change it", async () => {
    instance.user = { id: "u-2", email: "ben@example.com", name: "Ben", role: "member" };
    renderApp("/");
    await heading();
    await new Promise((r) => setTimeout(r, 50));
    expect(instance.patches).toEqual([]);
  });
});

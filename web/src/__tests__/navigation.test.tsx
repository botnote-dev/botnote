import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderApp, router, stubBrowser } from "../test/app";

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
const TASK = {
  id: "e-1",
  kind: "task",
  projectId: "p-1",
  sequenceId: 250,
  title: "Ship the shell",
  body: "",
  tags: [],
  status: "open",
  priority: "none",
  dueAt: null,
  completedAt: null,
  parentId: null,
  pinned: false,
  metadata: {},
  actorKind: "human",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z"
};

beforeEach(() => {
  stubBrowser((url) => {
    if (url.pathname === "/v1/projects") return { body: [PROJECT] };
    if (url.pathname === "/v1/projects/by-key/BOT") return { body: PROJECT };
    if (url.pathname === "/v1/entities/e-1") return { body: TASK };
    if (url.pathname === "/v1/tasks/e-1/recurrence") return { status: 404, body: { error: "not_found" } };
    return undefined;
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const location = () => screen.getByTestId("location").textContent;

describe("tasks page URL", () => {
  it("opens the view and date the URL names", async () => {
    renderApp("/?view=month&date=2026-03-15");
    expect(await screen.findByText("March 2026")).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Month" }).getAttribute("aria-selected")).toBe("true");
  });

  it("writes view and date changes to the URL and follows history back", async () => {
    renderApp("/?date=2026-03-15");
    await userEvent.click(screen.getByRole("tab", { name: "Day" }));
    await waitFor(() => expect(location()).toBe("/?date=2026-03-15&view=day"));
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    await waitFor(() => expect(location()).toBe("/?date=2026-03-16&view=day"));

    act(() => router.navigate!(-1));
    await waitFor(() => expect(location()).toBe("/?date=2026-03-15&view=day"));
    expect(screen.getByText("Sunday · March 15, 2026")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Today" }));
    await waitFor(() => expect(location()).toBe("/?view=day"));
  });
});

describe("settings sections", () => {
  it("sends /settings to the first section", async () => {
    renderApp("/settings");
    await waitFor(() => expect(location()).toBe("/settings/account"));
  });

  it("opens the section the path names and links to the others", async () => {
    renderApp("/settings/tokens");
    expect(await screen.findByRole("heading", { level: 1, name: "API tokens" })).toBeTruthy();
    expect(document.title).toBe("Settings · API tokens · botnote");
    fireEvent.click(screen.getByRole("link", { name: "About" }));
    await waitFor(() => expect(location()).toBe("/settings/about"));
    expect(document.title).toBe("Settings · About · botnote");
  });

  it("sends an unknown section to the first one", async () => {
    renderApp("/settings/nope");
    await waitFor(() => expect(location()).toBe("/settings/account"));
  });
});

describe("page titles", () => {
  it.each([
    ["/today", "Today · botnote"],
    ["/", "Tasks · botnote"],
    ["/backlog", "Backlog · botnote"],
    ["/overview", "Overview · botnote"],
    ["/trash", "Trash · botnote"],
    ["/okr?q=2026Q4", "OKR 2026Q4 · botnote"]
  ])("%s is titled %s", async (path, title) => {
    renderApp(path);
    await waitFor(() => expect(document.title).toBe(title));
  });

  it("names a project page after its key and name", async () => {
    renderApp("/p/BOT");
    await waitFor(() => expect(document.title).toBe("BOT botnote · botnote"));
  });

  it("names the tab after the open entity and gives the page title back on close", async () => {
    renderApp("/backlog?d=e-1");
    await waitFor(() => expect(document.title).toBe("BOT-250 · Ship the shell · botnote"));
    fireEvent.keyDown(document.body, { key: "Escape" });
    await waitFor(() => expect(document.title).toBe("Backlog · botnote"));
  });
});

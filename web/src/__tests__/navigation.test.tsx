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
    if (url.pathname === "/v1/entities/x") return { status: 400, body: { error: "bad_request" } };
    if (url.pathname === "/v1/entities/gone") return { status: 404, body: { error: "not_found" } };
    if (url.pathname === "/v1/entities/down") return { status: 500, body: { error: "internal" } };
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
    await userEvent.click(await screen.findByRole("tab", { name: "Day" }));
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

it("counts a late task that has started only once in the Today breakdown", async () => {
  stubBrowser((url) => {
    if (url.pathname === "/v1/tasks/range") {
      return {
        body: {
          scheduled: [
            { ...TASK, id: "done", status: "done" },
            { ...TASK, id: "started", status: "in_progress" },
            { ...TASK, id: "open" }
          ],
          overdue: [{ ...TASK, id: "late", status: "in_progress", dueAt: "2020-01-01T12:00:00Z" }]
        }
      };
    }
  });
  renderApp("/today");
  const bar = await screen.findByRole("progressbar", { name: "Tasks done today" });
  expect(bar).toHaveAttribute("aria-valuenow", "1");
  expect(bar).toHaveAttribute("aria-valuemax", "4");
  expect(bar).toHaveAttribute("aria-valuetext", "1 of 4 done · 1 in progress · 1 open · 1 overdue, including 1 in progress");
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
    fireEvent.click(screen.getByRole("link", { name: "Connect" }));
    await waitFor(() => expect(location()).toBe("/settings/connect"));
    expect(document.title).toBe("Settings · Connect · botnote");
  });

  it("opens the right manual setup instructions from an old MCP link", async () => {
    renderApp("/settings/mcp");
    await waitFor(() => expect(location()).toBe("/settings/connect?client=mcp"));
    expect(await screen.findByText(/~\/\.codex\/config\.toml/)).toBeTruthy();
  });

  it("gives Claude Code the plugin's one address option, not the options it used to have", async () => {
    renderApp("/settings/connect?client=claude");
    expect(await screen.findByText(/asks for the botnote address/)).toBeTruthy();
    expect(screen.queryByText(/botnote_url|botnote_token/)).toBeNull();
  });

  it("lists the connector address for the apps, and says what it leaves out and when they cannot reach it", async () => {
    renderApp("/settings/connect?client=apps");
    expect(await screen.findByText(`${window.location.origin}/mcp`)).toBeTruthy();
    expect(screen.getByText(/A connector brings the tools only/)).toBeTruthy();
    expect(screen.getByText(/cannot reach this address/)).toBeTruthy();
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

describe("drawer with an entity that cannot be shown", () => {
  it.each(["x", "gone"])("says ?d=%s was not found and closes", async (id) => {
    renderApp(`/backlog?d=${id}`);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Not found");
    expect(screen.queryByText("Loading…")).toBeNull();
    fireEvent.click(screen.getAllByRole("button", { name: "Close" }).at(-1)!);
    await waitFor(() => expect(location()).toBe("/backlog"));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("offers a retry when the server fails", async () => {
    renderApp("/backlog?d=down");
    const alert = await screen.findByRole("alert", {}, { timeout: 4000 });
    expect(alert.textContent).toContain("Could not load this item");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });
});

describe("keyboard shortcuts", () => {
  const dialogs = () => screen.queryAllByRole("dialog").length;

  it("opens search on Cmd/Ctrl+K and closes it on Escape", async () => {
    renderApp("/backlog");
    fireEvent.keyDown(document.body, { key: "k", metaKey: true });
    await waitFor(() => expect(dialogs()).toBe(1));
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(dialogs()).toBe(0));
  });

  it("has no bare-letter shortcut and does not advertise one", async () => {
    renderApp("/backlog");
    await userEvent.keyboard("n");
    expect(dialogs()).toBe(0);
    expect(document.body.innerHTML).not.toContain("(n)");
  });

  it("closes the New project dialog on Escape", async () => {
    renderApp("/backlog");
    const buttons = screen.getByText("Projects").parentElement!.querySelectorAll("button");
    await userEvent.click(buttons[buttons.length - 1]!);
    expect(await screen.findByRole("dialog", { name: "New project" })).toBeTruthy();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(dialogs()).toBe(0));
  });

  it("submits quick create on Cmd/Ctrl+Enter from any field", async () => {
    const created: unknown[] = [];
    stubBrowser((url, init) => {
      if (url.pathname === "/v1/projects") return { body: [PROJECT] };
      if (url.pathname === "/v1/entities/e-1") return { body: TASK };
      if (url.pathname === "/v1/tasks/e-1/recurrence") return { status: 404, body: { error: "not_found" } };
      if (url.pathname === "/v1/tasks" && init?.method === "POST") {
        created.push(JSON.parse(String(init.body)));
        return { body: TASK };
      }
      return undefined;
    });
    renderApp("/backlog");
    await userEvent.click(screen.getByRole("button", { name: "New" }));
    await userEvent.click(await screen.findByRole("combobox", { name: "Project" }));
    await userEvent.click(await screen.findByRole("option", { name: /botnote/ }));
    await userEvent.type(screen.getByRole("textbox", { name: "Title" }), "From the keyboard");
    await userEvent.type(screen.getByRole("textbox", { name: "Description (optional)" }), "details{Meta>}{Enter}{/Meta}");
    await waitFor(() => expect(created).toHaveLength(1));
    expect(created[0]).toMatchObject({ title: "From the keyboard", body: "details" });
    await waitFor(() => expect(dialogs()).toBe(0));
  });
});

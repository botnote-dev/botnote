/**
 * The project page: finished columns start folded, the choice is remembered,
 * a folded column still takes a drop, and Board/List lives in the URL.
 */
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderApp, router, stubBrowser } from "../../../test/app";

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

const task = (id: string, sequenceId: number, title: string, status: string) => ({
  id,
  kind: "task",
  projectId: "p-1",
  sequenceId,
  title,
  body: "",
  tags: [],
  status,
  priority: "none",
  dueAt: null,
  completedAt: status === "done" ? "2026-01-02T00:00:00.000Z" : null,
  parentId: null,
  pinned: false,
  metadata: {},
  actorKind: "human",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z"
});

const TASKS = [
  task("e-1", 1, "Plan the board", "open"),
  task("e-2", 2, "Build the list", "in_progress"),
  task("e-3", 3, "Ship the shell", "done"),
  task("e-4", 4, "Old idea", "rejected")
];

let patches: Array<{ id: string; body: unknown }> = [];

function narrowScreen(narrow: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: narrow && query.includes("max-width"),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {}
  }));
}

beforeEach(() => {
  patches = [];
  window.localStorage.clear();
  stubBrowser((url, init) => {
    if (url.pathname === "/v1/projects") return { body: [PROJECT] };
    if (url.pathname === "/v1/projects/by-key/BOT") return { body: PROJECT };
    if (url.pathname === "/v1/projects/p-1/tasks") return { body: TASKS };
    if (init?.method === "PATCH" && url.pathname.startsWith("/v1/entities/")) {
      const id = url.pathname.split("/").pop()!;
      patches.push({ id, body: JSON.parse(String(init.body)) });
      return { body: TASKS.find((t) => t.id === id) };
    }
    return undefined;
  });
  narrowScreen(false);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const location = () => screen.getByTestId("location").textContent;
const column = (status: string) => document.querySelector<HTMLElement>(`[data-column="${status}"]`)!;

describe("project board", () => {
  it("starts with Done and Cancelled folded to a name and a count", async () => {
    renderApp("/p/BOT");
    expect(await screen.findByText("Plan the board")).toBeInTheDocument();
    expect(screen.getByText("Build the list")).toBeInTheDocument();
    expect(screen.queryByText("Ship the shell")).not.toBeInTheDocument();
    expect(screen.queryByText("Old idea")).not.toBeInTheDocument();

    const done = screen.getByRole("button", { name: "Expand Done (1)" });
    expect(done).toHaveAttribute("aria-expanded", "false");
    expect(done).toHaveTextContent("Done");
    expect(screen.getByRole("button", { name: "Expand Cancelled (1)" })).toBeInTheDocument();
  });

  it("expands a folded column on click and remembers it in this browser", async () => {
    const first = renderApp("/p/BOT");
    await userEvent.click(await screen.findByRole("button", { name: "Expand Done (1)" }));
    expect(screen.getByText("Ship the shell")).toBeInTheDocument();
    expect(screen.queryByText("Old idea")).not.toBeInTheDocument();
    await waitFor(() =>
      expect(JSON.parse(window.localStorage.getItem("botnote.project.collapsedColumns")!)).toEqual({
        done: false
      })
    );

    first.unmount();
    renderApp("/p/BOT");
    expect(await screen.findByText("Ship the shell")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Collapse Done" }));
    expect(screen.queryByText("Ship the shell")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Expand Done (1)" })).toBeInTheDocument();
  });

  it("takes a card dropped on a folded column", async () => {
    renderApp("/p/BOT");
    const card = (await screen.findByText("Plan the board")).closest("[draggable]")!;
    const setData = vi.fn();
    fireEvent.dragStart(card, { dataTransfer: { setData } });
    expect(setData).toHaveBeenCalledWith("text/task-id", "e-1");

    const done = screen.getByRole("button", { name: "Expand Done (1)" });
    const dataTransfer = { getData: () => "e-1" };
    fireEvent.dragOver(done, { dataTransfer });
    expect(done.className).toContain("border-kumo-brand");
    fireEvent.drop(done, { dataTransfer });
    await waitFor(() => expect(patches).toEqual([{ id: "e-1", body: { status: "done" } }]));
  });

  it("moves a card between open columns and ignores a drop on its own column", async () => {
    renderApp("/p/BOT");
    await screen.findByText("Plan the board");
    fireEvent.drop(column("open"), { dataTransfer: { getData: () => "e-1" } });
    fireEvent.drop(column("in_progress"), { dataTransfer: { getData: () => "e-1" } });
    await waitFor(() => expect(patches).toEqual([{ id: "e-1", body: { status: "in_progress" } }]));
  });
});

describe("project list view", () => {
  it("groups tasks by status with the finished groups folded", async () => {
    renderApp("/p/BOT?view=list");
    await screen.findByText("Plan the board");
    const open = screen.getByRole("region", { name: "Open" });
    expect(within(open).getByText("Plan the board")).toBeInTheDocument();
    expect(within(open).getByText("BOT-1")).toBeInTheDocument();
    expect(within(screen.getByRole("region", { name: "In progress" })).getByText("Build the list")).toBeInTheDocument();

    const done = screen.getByRole("region", { name: "Done" });
    const toggle = within(done).getByRole("button", { name: /Done/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(within(done).queryByText("Ship the shell")).not.toBeInTheDocument();
    await userEvent.click(toggle);
    expect(within(done).getByText("Ship the shell")).toBeInTheDocument();
    expect(document.querySelector("[data-column]")).toBeNull();
  });

  it("is the default on a narrow screen, where the board has to be asked for", async () => {
    narrowScreen(true);
    renderApp("/p/BOT");
    expect(await screen.findByRole("region", { name: "Open" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "List" })).toHaveAttribute("aria-selected", "true");

    await userEvent.click(screen.getByRole("tab", { name: "Board" }));
    await waitFor(() => expect(location()).toBe("/p/BOT?view=board"));
    expect(column("open")).not.toBeNull();
  });
});

describe("project view URL", () => {
  it("writes the view to the URL, keeps the tab parameter and follows history", async () => {
    renderApp("/p/BOT");
    await screen.findByText("Plan the board");
    expect(screen.getByRole("tab", { name: "Board" })).toHaveAttribute("aria-selected", "true");

    await userEvent.click(screen.getByRole("tab", { name: "List" }));
    await waitFor(() => expect(location()).toBe("/p/BOT?view=list"));
    expect(screen.getByRole("region", { name: "Open" })).toBeInTheDocument();

    act(() => router.navigate!(-1));
    await waitFor(() => expect(location()).toBe("/p/BOT"));
    expect(column("open")).not.toBeNull();

    act(() => router.navigate!(1));
    await waitFor(() => expect(location()).toBe("/p/BOT?view=list"));

    await userEvent.click(screen.getByRole("tab", { name: /Memory/ }));
    await waitFor(() => expect(location()).toBe("/p/BOT?view=list&tab=notes"));
    expect(screen.queryByRole("tab", { name: "List" })).not.toBeInTheDocument();
  });

  it("opens the list straight from a reloaded URL", async () => {
    renderApp("/p/BOT?view=list");
    expect(await screen.findByRole("region", { name: "Open" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "List" })).toHaveAttribute("aria-selected", "true");
  });
});

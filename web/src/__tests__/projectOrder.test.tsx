import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Project } from "../api/types";
import { displayedOrder, orderProjects } from "../lib/projectOrder";
import { renderApp, stubBrowser } from "../test/app";

const project = (key: string, over: Partial<Project> = {}) =>
  ({
    id: `id-${key}`,
    key,
    name: `Name ${key}`,
    status: "active",
    color: "#f97316",
    icon: "circle",
    description: "",
    visibility: "private",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...over
  }) as Project;
const task = (key: string) => ({
  id: `task-${key}`,
  kind: "task",
  projectId: `id-${key}`,
  sequenceId: 1,
  title: `Task ${key}`,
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
});
const keys = (list: Project[]) => list.map((p) => p.key);

describe("orderProjects", () => {
  const list = [
    project("C", { name: "Ant", updatedAt: "2026-01-03T00:00:00.000Z" }),
    project("A", { name: "Cat", status: "paused" }),
    project("B", { name: "Bee", updatedAt: "2026-01-02T00:00:00.000Z" })
  ];

  it("sorts by key, name and last activity", () => {
    expect(keys(orderProjects(list, "key", []))).toEqual(["A", "B", "C"]);
    expect(keys(orderProjects(list, "name", []))).toEqual(["C", "B", "A"]);
    expect(keys(orderProjects(list, "recent", []))).toEqual(["C", "B", "A"]);
  });

  it("manual: status sections first, unplaced projects last in their section", () => {
    const all = [...list, project("AA")];
    expect(keys(orderProjects(all, "manual", ["id-A", "id-gone", "id-C", "id-B"]))).toEqual([
      "C",
      "B",
      "AA",
      "A"
    ]);
  });

  it("displayedOrder reads the sidebar from top to bottom", () => {
    expect(displayedOrder(orderProjects(list, "key", []))).toEqual(["id-B", "id-C", "id-A"]);
  });
});

describe("project order in the app", () => {
  let me: Record<string, unknown>;
  let saved: unknown[];
  beforeEach(() => {
    window.localStorage.clear();
    saved = [];
    me = { id: "u", email: "a@example.com", name: "A", role: "owner", projectSort: null, projectOrder: [] };
    stubBrowser((url, init) => {
      if (url.pathname === "/v1/projects") return { body: ["A", "B", "C"].map((k) => project(k)) };
      if (url.pathname === "/v1/auth/whoami") return { body: { authenticated: true, user: me } };
      if (url.pathname === "/v1/notifications/count") return { body: { unread: 0, decisions: 0 } };
      if (url.pathname === "/v1/auth/project-order") {
        const input = JSON.parse(String(init?.body));
        saved.push(input);
        return { body: { ok: true, user: me } };
      }
      if (url.pathname === "/v1/tasks/range") {
        return { body: { scheduled: [], overdue: [], backlog: ["A", "B", "C"].map(task), virtualOccurrences: [] } };
      }
      return undefined;
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  const sidebarOrder = () =>
    [...document.querySelectorAll('[data-sidebar="menu-item"] a[href^="/p/"]')].map((a) =>
      a.getAttribute("href")!.slice(3)
    );
  const taskOrder = () =>
    within(screen.getByRole("main"))
      .getAllByText(/^Task [ABC]$/)
      .map((el) => el.textContent!.slice(5));

  it("Backlog groups follow the manual order", async () => {
    me = { ...me, projectSort: "manual", projectOrder: ["id-C", "id-A", "id-B"] };
    renderApp("/backlog");
    await waitFor(() => expect(sidebarOrder()).toEqual(["C", "A", "B"]));
    await waitFor(() => expect(taskOrder()).toEqual(["C", "A", "B"]));
  });

  it("switching to Manual starts from the order on screen", async () => {
    renderApp("/backlog");
    await waitFor(() => expect(sidebarOrder()).toEqual(["A", "B", "C"]));
    await userEvent.click(screen.getByRole("button", { name: /^Sort projects/ }));
    await userEvent.click(await screen.findByRole("menuitemradio", { name: /^Manual/ }));
    await waitFor(() =>
      expect(saved).toEqual([{ sort: "manual", order: ["id-A", "id-B", "id-C"] }])
    );
  });

  it("letting go of a dragged project does not open it, and a later click does", async () => {
    me = { ...me, projectSort: "manual", projectOrder: ["id-A", "id-B", "id-C"] };
    renderApp("/backlog");
    await waitFor(() => expect(sidebarOrder()).toEqual(["A", "B", "C"]));
    const link = document.querySelector('a[href="/p/B"]')!;
    fireEvent.mouseDown(link, { button: 0, clientX: 10, clientY: 10 });
    fireEvent.mouseMove(document, { clientX: 10, clientY: 30 });
    await screen.findByText(/^(Picked up )?Name B.*position/);
    fireEvent.mouseUp(document);
    expect(fireEvent.click(link)).toBe(false);
    expect(screen.getByTestId("location").textContent).toBe("/backlog");

    await new Promise((r) => setTimeout(r, 80));
    fireEvent.click(link);
    await waitFor(() => expect(screen.getByTestId("location").textContent).toBe("/p/B"));
  });

  it("dragging with the keyboard moves a project everywhere and saves it", async () => {
    me = { ...me, projectSort: "manual", projectOrder: ["id-A", "id-B", "id-C"] };
    renderApp("/backlog");
    await waitFor(() => expect(sidebarOrder()).toEqual(["A", "B", "C"]));
    const row = (li: Element) => {
      const i = [...document.querySelectorAll('li a[href^="/p/"]')].findIndex((a) => li.contains(a));
      return { x: 0, y: i * 30, top: i * 30, bottom: i * 30 + 30, left: 0, right: 200, width: 200, height: 30, toJSON: () => ({}) };
    };
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      return row(this);
    });
    const link = document.querySelector('a[href="/p/C"]')!;
    fireEvent.keyDown(link, { code: "Space" });
    for (let i = 0; i < 2; i++) {
      await new Promise((r) => setTimeout(r, 50));
      fireEvent.keyDown(document, { code: "ArrowUp" });
    }
    await new Promise((r) => setTimeout(r, 50));
    fireEvent.keyDown(document, { code: "Space" });
    await waitFor(() => expect(saved).toEqual([{ order: ["id-C", "id-A", "id-B"] }]));
    await waitFor(() => expect(sidebarOrder()).toEqual(["C", "A", "B"]));
    expect(taskOrder()).toEqual(["C", "A", "B"]);
    vi.restoreAllMocks();
  });
});

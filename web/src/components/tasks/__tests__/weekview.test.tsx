/**
 * The week is one row of seven day columns. Tasks move between days, into the
 * Backlog (losing their due date) and out of it by drag and drop.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { addDays, format, startOfWeek } from "date-fns";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Entity } from "../../../api/types";
import { stubBrowser } from "../../../test/app";
import { ModalsProvider } from "../../../state/modals";
import { ToastsProvider } from "../../../state/toasts";
import { BacklogRail } from "../BacklogRail";
import { TaskRow } from "../TaskRow";
import { WeekView } from "../WeekView";

const anchor = new Date(2026, 5, 10, 12, 0, 0);
const monday = startOfWeek(anchor, { weekStartsOn: 1 });
const at = (offset: number) => {
  const d = addDays(monday, offset);
  d.setHours(12, 0, 0, 0);
  return d;
};

function makeTask(overrides: Partial<Entity> = {}): Entity {
  return {
    id: "t1",
    projectId: "p1",
    kind: "task",
    title: "Wire the chips",
    body: "",
    tags: [],
    status: "open",
    actorId: null,
    actorKind: "human",
    idempotencyKey: null,
    parentId: null,
    metadata: {},
    dueAt: null,
    priority: "none",
    sequenceId: 137,
    pinned: false,
    completedAt: null,
    lastAccessedAt: null,
    accessCount: 0,
    deletedAt: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides
  };
}

const projects = [{ id: "p1", key: "BOT", name: "botnote", color: "#ff8800", icon: "circle" }];
let patches: Array<{ id: string; body: Record<string, unknown> }> = [];

function stub(range: { scheduled?: Entity[]; backlog?: Entity[] }) {
  patches = [];
  stubBrowser((url, init) => {
    if (url.pathname === "/v1/projects") return { body: projects };
    if (url.pathname === "/v1/tasks/range") {
      return { body: { scheduled: [], overdue: [], backlog: [], virtualOccurrences: [], ...range } };
    }
    if (init?.method === "PATCH" && url.pathname.startsWith("/v1/entities/")) {
      const id = url.pathname.split("/").pop()!;
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      patches.push({ id, body });
      return { body: makeTask({ id }) };
    }
    return undefined;
  });
}

function wrap(ui: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ToastsProvider>
          <ModalsProvider>{ui}</ModalsProvider>
        </ToastsProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

const transfer = (id: string) => ({
  dataTransfer: { getData: (type: string) => (type === "text/task-id" ? id : ""), setData: vi.fn() }
});

const dayColumns = () =>
  screen.getAllByRole("region").filter((region) => region.hasAttribute("data-day"));

beforeEach(() => vi.useFakeTimers({ now: anchor, toFake: ["Date"] }));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("WeekView", () => {
  it("lays the week out as seven day columns, Monday to Sunday, without next Monday", async () => {
    stub({ scheduled: [makeTask({ dueAt: at(1).toISOString() })] });
    wrap(<WeekView anchor={anchor} projectIds={null} sort="status" onOpenDay={() => {}} />);
    await screen.findByText("Wire the chips");
    const columns = dayColumns();
    expect(columns.map((c) => c.getAttribute("data-day"))).toEqual(
      Array.from({ length: 7 }, (_, i) => format(addDays(monday, i), "yyyy-MM-dd"))
    );
    expect(columns[0]!.parentElement!.style.gridTemplateColumns).toContain("repeat(7,");
    expect(screen.queryByText("next")).not.toBeInTheDocument();
  });

  it("labels the day counter and names what is overdue", async () => {
    stub({
      scheduled: [
        makeTask({ id: "a", dueAt: at(0).toISOString() }),
        makeTask({ id: "b", status: "done", completedAt: at(0).toISOString(), dueAt: at(0).toISOString() })
      ]
    });
    wrap(<WeekView anchor={anchor} projectIds={null} sort="status" onOpenDay={() => {}} />);
    await screen.findByText("Wire the chips");
    const mondayColumn = dayColumns()[0]!;
    expect(within(mondayColumn).getByText("1/2 done")).toBeInTheDocument();
    expect(within(mondayColumn).getByTitle("1 of 2 tasks done · 1 overdue")).toHaveTextContent("1 overdue");
  });

  it("moves a task dropped on another day to noon of that day", async () => {
    stub({ scheduled: [makeTask({ id: "moved", dueAt: at(1).toISOString() })] });
    wrap(<WeekView anchor={anchor} projectIds={null} sort="status" onOpenDay={() => {}} />);
    const chip = (await screen.findByText("Wire the chips")).closest("[draggable]")!;
    const setData = vi.fn();
    fireEvent.dragStart(chip, { dataTransfer: { setData } });
    expect(setData).toHaveBeenCalledWith("text/task-id", "moved");

    const friday = dayColumns()[4]!;
    fireEvent.dragOver(friday, transfer("moved"));
    expect(friday.className).toContain("ring-kumo-brand");
    fireEvent.drop(friday, transfer("moved"));
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]).toEqual({ id: "moved", body: { dueAt: at(4).toISOString() } });
    expect(friday.className).not.toContain("ring-kumo-brand");
  });
});

describe("BacklogRail", () => {
  it("offers its rows for dragging onto a day", async () => {
    stub({ backlog: [makeTask({ id: "undated" })] });
    wrap(<BacklogRail projectIds={null} sort="status" collapsed={false} onToggle={() => {}} />);
    const row = (await screen.findByText("Wire the chips")).closest("[draggable]")!;
    const setData = vi.fn();
    fireEvent.dragStart(row, { dataTransfer: { setData } });
    expect(setData).toHaveBeenCalledWith("text/task-id", "undated");
  });

  it.each([false, true])("clears the due date of a task dropped on it (collapsed: %s)", async (collapsed) => {
    stub({ backlog: [makeTask({ id: "undated" })] });
    wrap(<BacklogRail projectIds={null} sort="status" collapsed={collapsed} onToggle={() => {}} />);
    const rail = collapsed
      ? await screen.findByRole("button", { name: "Expand Backlog (1)" })
      : await screen.findByRole("complementary", { name: "Backlog" });
    fireEvent.drop(rail, transfer("scheduled-task"));
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]).toEqual({ id: "scheduled-task", body: { dueAt: null } });
  });

  it("ignores a task that is already in the Backlog", async () => {
    stub({ backlog: [makeTask({ id: "undated" })] });
    wrap(<BacklogRail projectIds={null} sort="status" collapsed={false} onToggle={() => {}} />);
    await screen.findByText("Wire the chips");
    fireEvent.drop(screen.getByRole("complementary", { name: "Backlog" }), transfer("undated"));
    await Promise.resolve();
    expect(patches).toHaveLength(0);
  });
});

describe("TaskRow", () => {
  it("is not draggable unless asked", () => {
    stub({});
    wrap(<TaskRow task={makeTask()} />);
    expect(screen.getByText("Wire the chips").closest("[draggable]")).toBeNull();
  });

  it("puts the title before the key, date and priority so it gets the first line on a narrow screen", () => {
    stub({});
    const { container } = wrap(
      <TaskRow
        task={makeTask({ dueAt: at(2).toISOString(), priority: "urgent" })}
        project={projects[0] as never}
      />
    );
    const text = container.textContent ?? "";
    expect(text.indexOf("Wire the chips")).toBeLessThan(text.indexOf("BOT-137"));
    expect(text.indexOf("BOT-137")).toBeLessThan(text.indexOf(format(at(2), "MMM d")));
    expect(screen.getByRole("button", { name: "Priority: Urgent" })).toBeInTheDocument();
  });
});

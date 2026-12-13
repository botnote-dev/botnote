/**
 * TaskChip rendering: the default chip gives its width to the title, keeps the
 * parent line for hover/focus and shows sub-tasks as a labelled ring; the
 * compact (month) chip keeps only the ring and moves the parent into its
 * tooltip. Overdue is an edge, not a fill. ClosedTasksToggle folds closed
 * tasks into one row.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import type { Entity, Project } from "../../../api/types";
import { ClosedTasksToggle, TaskChip } from "../TaskChip";

const project: Project = {
  id: "p1",
  key: "BOT",
  name: "botnote",
  color: "#ff8800"
} as Project;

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

function wrap(ui: ReactNode) {
  const client = new QueryClient();
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>{ui}</MemoryRouter>
    </QueryClientProvider>
  );
}

const parent = { id: "p-129", ref: "BOT-129", title: "Calendar polish", status: "open" };
const subtasks = { total: 4, closed: 1, inProgress: 1 };

describe("TaskChip", () => {
  it("keeps the parent line out of the way until the chip is hovered or focused", () => {
    wrap(<TaskChip task={makeTask({ parent })} project={project} />);
    const line = screen.getByTitle("Sub-task of BOT-129 · Calendar polish");
    expect(line).toHaveTextContent("BOT-129Calendar polish");
    expect(line.className).toMatch(/(^|\s)hidden(\s|$)/);
    expect(line.className).toContain("group-hover:flex");
    expect(line.className).toContain("group-focus-within:flex");
  });

  it("keeps the parent in the tooltip of the default chip", () => {
    wrap(<TaskChip task={makeTask({ parent })} project={project} />);
    const chip = screen.getByTitle(/^BOT-137 · Wire the chips/);
    expect(chip.getAttribute("title")).toBe(
      "BOT-137 · Wire the chips\nSub-task of BOT-129 · Calendar polish"
    );
  });

  it("lets the title wrap to two lines instead of cutting it after one", () => {
    wrap(<TaskChip task={makeTask()} project={project} />);
    const title = screen.getByText("Wire the chips");
    expect(title.className).toContain("line-clamp-2");
    expect(title.className).not.toContain("truncate");
  });

  it("shows sub-task progress as a labelled ring, not a bare fraction", () => {
    wrap(<TaskChip task={makeTask({ subtasks })} project={project} />);
    expect(screen.queryByText("1/4")).not.toBeInTheDocument();
    expect(screen.getByLabelText("1 of 4 sub-tasks closed · 1 in progress")).toBeInTheDocument();
  });

  it("names the priority and recurrence icons", () => {
    wrap(
      <TaskChip
        task={makeTask({ priority: "high", metadata: { recurrence: { role: "occurrence" } } })}
        project={project}
      />
    );
    expect(screen.getByRole("img", { name: "High priority" })).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "Repeats" })).toBeInTheDocument();
  });

  it("marks an overdue task with a red title, no edge and no fill", () => {
    const dueAt = new Date(Date.now() - 3 * 24 * 3600 * 1000).toISOString();
    for (const compact of [false, true]) {
      const { unmount } = wrap(<TaskChip task={makeTask({ dueAt })} project={project} compact={compact} />);
      const chip = screen.getByTitle(/Overdue · was due/);
      expect(chip).toHaveAttribute("data-overdue", "true");
      expect(chip.className).not.toContain("border-kumo-danger");
      expect(chip.innerHTML).toContain("text-kumo-danger");
      expect(chip.className).not.toContain("bg-kumo-danger");
      unmount();
    }
  });

  it("leaves a task that is not overdue unmarked", () => {
    wrap(<TaskChip task={makeTask()} project={project} />);
    const chip = screen.getByTitle("BOT-137 · Wire the chips");
    expect(chip).not.toHaveAttribute("data-overdue");
    expect(chip.innerHTML).not.toContain("text-kumo-danger");
  });

  it("compact keeps the ring but drops the numbers and the parent line", () => {
    wrap(<TaskChip task={makeTask({ parent, subtasks })} project={project} compact />);
    expect(screen.queryByText("1/4")).not.toBeInTheDocument();
    expect(screen.getByLabelText(/1 of 4 sub-tasks closed/)).toBeInTheDocument();
    expect(screen.queryByText("BOT-129")).not.toBeInTheDocument();
  });

  it("puts the ref and the parent in the compact tooltip", () => {
    wrap(<TaskChip task={makeTask({ parent })} project={project} compact />);
    const chip = screen.getByRole("button", { name: /Wire the chips/ });
    expect(chip.getAttribute("title")).toBe(
      "BOT-137 · Wire the chips\nSub-task of BOT-129 · Calendar polish"
    );
  });

  it("compact drops the status picker", () => {
    const { container } = wrap(<TaskChip task={makeTask()} project={project} compact />);
    expect(container.querySelectorAll("button")).toHaveLength(0);
  });
});

describe("ClosedTasksToggle", () => {
  it("labels done tasks and toggles", () => {
    const onToggle = vi.fn();
    render(
      <ClosedTasksToggle
        tasks={[makeTask({ status: "done" }), makeTask({ id: "t2", status: "done" })]}
        expanded={false}
        onToggle={onToggle}
      />
    );
    const button = screen.getByRole("button", { name: /2 done/ });
    expect(button).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(button);
    expect(onToggle).toHaveBeenCalledOnce();
  });

  it("says closed when some were cancelled", () => {
    render(
      <ClosedTasksToggle
        tasks={[makeTask({ status: "done" }), makeTask({ id: "t2", status: "rejected" })]}
        expanded
        onToggle={() => {}}
      />
    );
    const button = screen.getByRole("button", { name: /2 closed/ });
    expect(button).toHaveAttribute("title", "1 done · 1 cancelled");
  });
});

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { format } from "date-fns";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Entity, Project, RecurrenceDetails } from "../../api/types";
import { ModalsProvider } from "../../state/modals";
import { ToastsProvider } from "../../state/toasts";
import { stubBrowser } from "../../test/app";
import { EntityDrawer } from "../EntityDrawer";
import { TaskRow } from "../tasks/TaskRow";

const PROJECT: Project = {
  id: "p1",
  key: "SITE",
  name: "MkSites",
  status: "active",
  color: "#5e6ad2",
  icon: "globe",
  description: "",
  ownerUserId: null,
  visibility: "shared",
  archivedAt: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z"
};

function makeTask(overrides: Partial<Entity> = {}): Entity {
  return {
    id: "task-1",
    projectId: PROJECT.id,
    kind: "task",
    title: "Weekly sync",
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
    sequenceId: 2076,
    pinned: false,
    completedAt: null,
    lastAccessedAt: null,
    accessCount: 0,
    deletedAt: null,
    createdAt: "2026-12-17T03:13:12.853Z",
    updatedAt: "2026-12-22T16:35:33.586Z",
    ...overrides
  };
}

function wrap(ui: ReactNode, initialUrl = "/?d=task-1") {
  // jsdom's Range lacks getClientRects, which CodeMirror queries when edit mode mounts.
  Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect ??= () => new DOMRect();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[initialUrl]}>
        <ToastsProvider>
          <ModalsProvider>{ui}</ModalsProvider>
        </ToastsProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

function DrawerHarness({ task }: { task: Entity }) {
  return (
    <div>
      <div data-testid="list-row">
        <TaskRow task={task} project={PROJECT} />
      </div>
      <EntityDrawer />
    </div>
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("EntityDrawer due date consistency (BOT-336)", () => {
  it("shows the same day in list and detail views for a 12:00Z date-only task and saves edits as 12:00Z", async () => {
    const task = makeTask({ dueAt: "2026-12-22T12:00:00.000Z" });
    const patches: Array<Record<string, unknown>> = [];

    stubBrowser((url, init) => {
      if (url.pathname === "/v1/projects") return { body: [PROJECT] };
      if (url.pathname === `/v1/entities/${task.id}`) {
        if (init?.method === "PATCH") {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          patches.push(body);
          return { body: { ...task, ...body } };
        }
        return { body: task };
      }
      if (url.pathname === `/v1/tasks/${task.id}/recurrence`) return { status: 404, body: { error: "not_found" } };
      return undefined;
    });

    wrap(<DrawerHarness task={task} />);

    // List view and detail view agree on Dec 22.
    expect(screen.getByTestId("list-row")).toHaveTextContent("Dec 22");
    expect(await screen.findByText("Dec 22, 2026")).toBeInTheDocument();

    // Edit due date to Dec 25 and save: must send noon UTC, not midnight UTC or a shifted day.
    await userEvent.click(screen.getByRole("button", { name: "Edit" }));
    const dueButton = screen.getByRole("button", { name: "Due date" });
    expect(dueButton).toHaveTextContent("Dec 22, 2026");

    await userEvent.click(dueButton);
    await userEvent.click(await screen.findByRole("button", { name: /December 25/ }));
    await userEvent.click(screen.getByRole("button", { name: "Done" }));

    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]).toEqual({ dueAt: "2026-12-25T12:00:00.000Z" });
  });

  it("shows the local day for a timed task and preserves its time when editing title or due date", async () => {
    // 2026-12-22 21:00 local time (in America/New_York this is 2026-12-23T02:00:00.000Z).
    const initialDue = new Date(2026, 11, 22, 21, 0, 0);
    const task = makeTask({
      dueAt: initialDue.toISOString(),
      metadata: {
        recurrence: {
          role: "occurrence",
          ruleId: "rule-1",
          seriesId: "series-1",
          occurrenceAt: initialDue.toISOString(),
          occurrenceIndex: 2
        }
      }
    });
    const recurrence: RecurrenceDetails = {
      rule: {
        id: "rule-1",
        seriesId: "series-1",
        currentOccurrenceId: task.id,
        enabled: true,
        rrule: "FREQ=WEEKLY;BYDAY=WE",
        dtstart: "2026-12-17T02:00:00.000Z",
        timezone: "America/New_York",
        allDay: false,
        anchor: "scheduled",
        maxInstancesAhead: 1,
        generatedCount: 2,
        lastOccurrenceAt: "2026-12-17T02:00:00.000Z",
        nextOccurrenceAt: initialDue.toISOString(),
        endedAt: null,
        createdAt: "2026-12-14T15:11:12.486Z",
        updatedAt: "2026-12-17T03:13:12.873Z"
      },
      currentOccurrence: task
    };

    const patches: Array<Record<string, unknown>> = [];
    const recurrencePosts: Array<Record<string, unknown>> = [];
    let currentTask = task;

    stubBrowser((url, init) => {
      if (url.pathname === "/v1/projects") return { body: [PROJECT] };
      if (url.pathname === `/v1/entities/${task.id}`) {
        if (init?.method === "PATCH") {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          patches.push(body);
          currentTask = { ...currentTask, ...body } as Entity;
          return { body: currentTask };
        }
        return { body: currentTask };
      }
      if (url.pathname === `/v1/tasks/${task.id}/recurrence`) {
        if (init?.method === "POST") {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          recurrencePosts.push(body);
          return { body: recurrence.rule };
        }
        return { body: recurrence };
      }
      return undefined;
    });

    wrap(<DrawerHarness task={task} />);

    // Both list row and detail drawer agree on the local day (Dec 22).
    expect(screen.getByTestId("list-row")).toHaveTextContent(format(initialDue, "MMM d"));
    expect(await screen.findByText("Dec 22, 2026")).toBeInTheDocument();

    // Edit ONLY the title: dueAt must NOT be sent in the patch.
    await userEvent.click(screen.getByRole("button", { name: "Edit" }));
    const titleBox = screen.getByLabelText("Title");
    await userEvent.clear(titleBox);
    await userEvent.type(titleBox, "Updated weekly sync");
    await userEvent.click(screen.getByRole("button", { name: "Done" }));

    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]).toMatchObject({ title: "Updated weekly sync" });
    expect(patches[0]).not.toHaveProperty("dueAt");

    // Re-enter edit mode, change due date from Dec 22 to Dec 23: must keep 21:00 local time.
    await userEvent.click(screen.getByRole("button", { name: "Edit" }));
    await userEvent.click(screen.getByRole("button", { name: "Due date" }));
    await userEvent.click(await screen.findByRole("button", { name: /December 23/ }));
    await userEvent.click(screen.getByRole("button", { name: "Done" }));

    await waitFor(() => expect(patches).toHaveLength(2));
    expect(patches[1]).toEqual({ dueAt: new Date(2026, 11, 23, 21, 0, 0).toISOString() });

    // Re-enter edit mode and click Update repeat: must preserve allDay=false and rule.timezone.
    await userEvent.click(screen.getByRole("button", { name: "Edit" }));
    await userEvent.click(screen.getByRole("button", { name: "Update repeat" }));

    await waitFor(() => expect(recurrencePosts).toHaveLength(1));
    expect(recurrencePosts[0]).toMatchObject({
      allDay: false,
      timezone: "America/New_York"
    });
  });

  it("matches local calendar day for an explicit UTC timestamp crossing midnight (2026-12-23T02:00:00Z)", async () => {
    const iso = "2026-12-23T02:00:00.000Z";
    const expectedList = format(new Date(iso), "MMM d");
    const expectedDetail = format(new Date(iso), "MMM d, yyyy");
    const task = makeTask({ dueAt: iso });

    stubBrowser((url) => {
      if (url.pathname === "/v1/projects") return { body: [PROJECT] };
      if (url.pathname === `/v1/entities/${task.id}`) return { body: task };
      if (url.pathname === `/v1/tasks/${task.id}/recurrence`) return { status: 404, body: { error: "not_found" } };
      return undefined;
    });

    wrap(<DrawerHarness task={task} />);

    expect(screen.getByTestId("list-row")).toHaveTextContent(expectedList);
    expect(await screen.findByText(expectedDetail)).toBeInTheDocument();
  });
});

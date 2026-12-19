import { fireEvent, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderApp, stubBrowser } from "../test/app";

const PROJECTS = [
  {
    id: "p-bot",
    key: "BOT",
    name: "botnote",
    status: "active",
    color: "#0a7e83",
    icon: null,
    description: "",
    visibility: "shared",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z"
  },
  {
    id: "p-ops",
    key: "OPS",
    name: "Operations",
    status: "active",
    color: "#445566",
    icon: null,
    description: "",
    visibility: "private",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z"
  }
];

const OKR_DATA = {
  quarter: "2026Q4",
  months: ["2026-10", "2026-11", "2026-12"],
  objectives: [
    {
      id: "obj-1",
      kind: "objective",
      projectId: "p-bot",
      parentId: null,
      sequenceId: 10,
      key: "BOT-10",
      title: "Ship self-hosted launch",
      body: "## Detailed context\nLong objective paragraph that stays collapsed by default.",
      status: "open",
      priority: "none",
      dueAt: null,
      completedAt: null,
      pinned: false,
      tags: [],
      metadata: {},
      actorKind: "human",
      createdAt: "2026-10-01T00:00:00.000Z",
      updatedAt: "2026-10-01T00:00:00.000Z",
      quarter: "2026Q4",
      tier: "P0",
      tierRank: 0,
      ownerId: null,
      keyResults: [
        {
          id: "kr-1",
          kind: "key_result",
          projectId: "p-bot",
          parentId: "obj-1",
          sequenceId: 11,
          key: "BOT-11",
          title: "Publish docs and landing page",
          body: "Hidden long KR body that only appears when Notes is toggled.",
          status: "open",
          priority: "none",
          dueAt: "2026-12-20T12:00:00.000Z",
          completedAt: null,
          pinned: false,
          tags: [],
          metadata: {},
          actorKind: "human",
          createdAt: "2026-10-01T00:00:00.000Z",
          updatedAt: "2026-10-01T00:00:00.000Z",
          month: "2026-12",
          score: 0.8,
          scoredAt: "2026-12-10T00:00:00.000Z"
        }
      ]
    },
    {
      id: "obj-2",
      kind: "objective",
      projectId: "p-ops",
      parentId: null,
      sequenceId: 2,
      key: "OPS-2",
      title: "Migrate production database",
      body: "",
      status: "done",
      priority: "none",
      dueAt: null,
      completedAt: "2026-10-20T00:00:00.000Z",
      pinned: false,
      tags: [],
      metadata: {},
      actorKind: "human",
      createdAt: "2026-10-01T00:00:00.000Z",
      updatedAt: "2026-10-20T00:00:00.000Z",
      quarter: "2026Q4",
      tier: "P1",
      tierRank: 1,
      ownerId: null,
      keyResults: [
        {
          id: "kr-2",
          kind: "key_result",
          projectId: "p-ops",
          parentId: "obj-2",
          sequenceId: 3,
          key: "OPS-3",
          title: "Zero-downtime Postgres 17 cutover",
          body: "",
          status: "done",
          priority: "none",
          dueAt: null,
          completedAt: "2026-10-18T00:00:00.000Z",
          pinned: false,
          tags: [],
          metadata: {},
          actorKind: "human",
          createdAt: "2026-10-01T00:00:00.000Z",
          updatedAt: "2026-10-18T00:00:00.000Z",
          month: "2026-10",
          score: 0.9,
          scoredAt: "2026-10-18T00:00:00.000Z"
        }
      ]
    }
  ]
};

const REVIEWS = [
  {
    id: "rev-w51",
    kind: "okr_review",
    projectId: null,
    parentId: null,
    sequenceId: null,
    key: null,
    title: "Weekly review 2026-W51",
    body: "## Outcomes\nCompleted security audit and docs launch.",
    status: null,
    priority: "none",
    dueAt: null,
    completedAt: null,
    pinned: false,
    tags: [],
    metadata: {
      type: "weekly",
      period: "2026-W51",
      quarter: "2026Q4",
      top5: [{ title: "Ship v0.5.18 security fixes", refIds: ["11111111-1111-1111-1111-111111111111"] }]
    },
    refs: {
      "11111111-1111-1111-1111-111111111111": {
        id: "11111111-1111-1111-1111-111111111111",
        ref: "BOT-332",
        title: "Harden auth gate",
        status: "done"
      }
    },
    actorKind: "agent",
    createdAt: "2026-12-14T00:00:00.000Z",
    updatedAt: "2026-12-14T00:00:00.000Z"
  },
  {
    id: "rev-m11",
    kind: "okr_review",
    projectId: null,
    parentId: null,
    sequenceId: null,
    key: null,
    title: "Monthly check 2026-11",
    body: "November check-in summary that is long enough to truncate cleanly in the sidebar list.\n\nDeep monthly details only visible in the reader pane.",
    status: null,
    priority: "none",
    dueAt: null,
    completedAt: null,
    pinned: false,
    tags: [],
    metadata: {
      type: "monthly",
      period: "2026-11",
      quarter: "2026Q4",
      top5: []
    },
    actorKind: "agent",
    createdAt: "2026-11-30T00:00:00.000Z",
    updatedAt: "2026-11-30T00:00:00.000Z"
  }
];

function stubOkr() {
  stubBrowser((url) => {
    if (url.pathname === "/v1/projects") return { body: PROJECTS };
    if (url.pathname === "/v1/okr/current") {
      return { body: { timezone: "UTC", quarter: "2026Q4", month: "2026-12", week: "2026-W51" } };
    }
    if (url.pathname === "/v1/okr") return { body: OKR_DATA };
    if (url.pathname === "/v1/okr/reviews") return { body: REVIEWS };
    return undefined;
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("OkrPage", () => {
  it("separates reviews out of Objectives and keeps notes collapsed by default", async () => {
    stubOkr();
    renderApp("/okr?q=2026Q4");

    expect(await screen.findByText("Ship self-hosted launch")).toBeTruthy();
    expect(screen.getByText("Publish docs and landing page")).toBeTruthy();

    // Long review body does not pollute the Objectives view.
    expect(screen.queryByText(/Completed security audit and docs launch/)).toBeNull();
    // Long KR body stays collapsed until toggled.
    expect(screen.queryByText(/Hidden long KR body/)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Notes" }));
    expect(screen.getByText(/Hidden long KR body/)).toBeTruthy();

    // Filtering to Dec hides the Oct-only objective.
    fireEvent.click(screen.getByRole("button", { name: /^Dec/ }));
    expect(screen.queryByText("Migrate production database")).toBeNull();
    expect(screen.getByText("Ship self-hosted launch")).toBeTruthy();
  });

  it("opens the dedicated Reviews tab with master-detail switching and type filters", async () => {
    stubOkr();
    renderApp("/okr?q=2026Q4&tab=reviews");

    expect(await screen.findByText("Top 5 Focus")).toBeTruthy();
    expect(screen.getAllByText("Ship v0.5.18 security fixes").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/Completed security audit and docs launch/)).toBeTruthy();
    // Raw UUIDs are never shown; linked tasks stay collapsed behind a count toggle until expanded.
    expect(screen.queryByText("11111111")).toBeNull();
    expect(screen.queryByText("BOT-332")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "1 task" }));
    expect(screen.getByText("BOT-332")).toBeTruthy();
    // Only the selected review's full body is rendered in the reader pane at a time.
    expect(screen.queryByText(/Deep monthly details only visible in the reader pane/)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /Monthly 1/ }));
    expect(await screen.findByText(/Deep monthly details only visible in the reader pane/)).toBeTruthy();
    expect(screen.queryByText("Top 5 Focus")).toBeNull();
  });
});

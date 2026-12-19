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
      body: "Detailed objective notes hidden by default.",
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
          id: "kr-oct",
          kind: "key_result",
          projectId: "p-bot",
          parentId: "obj-1",
          sequenceId: 9,
          key: "BOT-9",
          title: "Completed October milestone",
          body: "",
          status: "done",
          priority: "none",
          dueAt: "2026-10-20T12:00:00.000Z",
          completedAt: "2026-10-19T00:00:00.000Z",
          pinned: false,
          tags: [],
          metadata: {},
          actorKind: "human",
          createdAt: "2026-10-01T00:00:00.000Z",
          updatedAt: "2026-10-19T00:00:00.000Z",
          month: "2026-10",
          score: 90,
          refs: []
        },
        {
          id: "kr-dec",
          kind: "key_result",
          projectId: "p-bot",
          parentId: "obj-1",
          sequenceId: 11,
          key: "BOT-11",
          title: "Publish docs and landing page",
          body: "Hidden long KR body that only appears when expanded.",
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
          score: 80,
          refs: [
            { id: "t-1", ref: "BOT-286", title: "Build docs site", status: "done" }
          ]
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
          score: 90,
          refs: []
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
    body: "Synthesized body.",
    status: "done",
    priority: "none",
    dueAt: null,
    completedAt: null,
    pinned: false,
    tags: [],
    metadata: {
      schemaVersion: 2,
      type: "weekly",
      period: "2026-W51",
      outcomePeriod: "2026-W50",
      quarter: "2026Q4",
      summary: "Security audit cleared; ready for OKR redesign.",
      outcomes: [
        {
          title: "Ship security hardening patches",
          status: "hit",
          note: "All 4 PRs merged and deployed to v0.5.18.",
          refIds: ["11111111-1111-1111-1111-111111111111"]
        }
      ],
      top5: [
        {
          title: "Ship OKR v2 redesign",
          refIds: ["11111111-1111-1111-1111-111111111111"]
        }
      ],
      blockers: ["Waiting on domain email setup"],
      decisions: ["Use 0-100% percentage scores across OKR"]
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
    body: "Legacy long monthly review paragraph that stays collapsed behind Show full review.\n\nDeep monthly details only visible when expanded.",
    status: "done",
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
    refs: {},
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
  it("shows percentage scores, current month first with earlier months collapsed, and keeps notes hidden until expanded", async () => {
    stubOkr();
    renderApp("/okr?q=2026Q4");

    expect(await screen.findByText("Ship self-hosted launch")).toBeTruthy();
    expect(screen.getByText("Publish docs and landing page")).toBeTruthy();
    expect(screen.getByText("80%")).toBeTruthy();

    // Earlier completed KR is collapsed by default in "This month" focus view.
    expect(screen.queryByText("Completed October milestone")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Earlier months · 1 KR/ }));
    expect(screen.getByText("Completed October milestone")).toBeTruthy();

    // Long KR body and linked task chips expand on click.
    expect(screen.queryByText(/Hidden long KR body/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Notes" }));
    expect(screen.getByText(/Hidden long KR body/)).toBeTruthy();
    expect(screen.getByText("BOT-286")).toBeTruthy();
  });

  it("renders structured v2 Reviews scorecard with outcomes, blockers, decisions, and collapsed KEY-SEQ refs", async () => {
    stubOkr();
    renderApp("/okr?q=2026Q4&tab=reviews");

    expect(await screen.findByText("Security audit cleared; ready for OKR redesign.")).toBeTruthy();
    expect(screen.getByText("Ship security hardening patches")).toBeTruthy();
    expect(screen.getByText("Ship OKR v2 redesign")).toBeTruthy();
    expect(screen.getByText("Waiting on domain email setup")).toBeTruthy();
    expect(screen.getByText("Use 0-100% percentage scores across OKR")).toBeTruthy();

    // Raw UUIDs never appear; linked task opens on demand with real KEY-SEQ.
    expect(screen.queryByText("11111111")).toBeNull();
    expect(screen.queryByText("BOT-332")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "1 task" }));
    expect(screen.getByText("BOT-332")).toBeTruthy();

    // Legacy review keeps full Markdown collapsed until "Show full review" is clicked.
    fireEvent.click(screen.getByRole("button", { name: /Monthly 1/ }));
    expect(await screen.findByText("Legacy review notes")).toBeTruthy();
    expect(screen.queryByText(/Deep monthly details only visible when expanded/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show full review" }));
    expect(screen.getByText(/Deep monthly details only visible when expanded/)).toBeTruthy();
  });
});

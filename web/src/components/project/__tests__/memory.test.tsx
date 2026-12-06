import { screen, within } from "@testing-library/react";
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

function note(id: string, title: string | null, body: string, createdAt: string, updatedAt: string) {
  return {
    id,
    kind: "note",
    projectId: "p-1",
    sequenceId: null,
    title,
    body,
    tags: [],
    status: "open",
    priority: "none",
    dueAt: null,
    completedAt: null,
    parentId: null,
    pinned: false,
    metadata: {},
    actorKind: "human",
    createdAt,
    updatedAt
  };
}

const NOTES = [
  note("n-old", "Oldest, edited today", "body", "2024-03-01T10:00:00.000Z", new Date().toISOString()),
  note("n-new", null, "**问题**：raw markdown\n\n**原因**：no processing", "2025-06-01T10:00:00.000Z", "2025-06-01T10:00:00.000Z"),
  note("n-mid", "Middle", "see `search` helper", "2024-09-01T10:00:00.000Z", "2024-09-01T10:00:00.000Z")
];

beforeEach(() => {
  stubBrowser((url, init) => {
    if (url.pathname === "/v1/projects") return { body: [PROJECT] };
    if (url.pathname === "/v1/projects/by-key/BOT") return { body: PROJECT };
    if (url.pathname === "/v1/recent") return { body: NOTES };
    if (url.pathname === "/v1/search" && init?.method === "POST") {
      return { body: { hits: NOTES.map((entity) => ({ entity, score: 1 })), embeddingUsed: false } };
    }
    return undefined;
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("memory list", () => {
  it("orders by creation time and shows that same time", async () => {
    renderApp("/p/BOT?tab=notes");
    const untitled = await screen.findByText("问题：raw markdown");
    const titles = ["问题：raw markdown", "Middle", "Oldest, edited today"].map((t) => screen.getByText(t));
    for (let i = 1; i < titles.length; i++) {
      expect(titles[i - 1]!.compareDocumentPosition(titles[i]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
    expect(document.querySelectorAll("time")[2]?.textContent).toBe("Mar 1, 2024");
    expect(untitled.className).not.toContain("italic");
    expect(untitled.className).toContain("text-kumo-default");
    expect(screen.getByText("原因：no processing")).toBeTruthy();
  });
});

describe("search page", () => {
  it("shows snippets without markdown syntax and marks the matched terms", async () => {
    renderApp("/search?q=search%20原因");
    const hit = (await screen.findByText("Middle")).closest("button")!;
    expect(within(hit).getByText("search").tagName).toBe("MARK");
    expect(hit.textContent).toContain("see search helper");

    const untitled = screen.getByText("问题：raw markdown").closest("button")!;
    expect(untitled.textContent).not.toContain("*");
    expect(within(untitled).getByText("原因").tagName).toBe("MARK");
  });
});

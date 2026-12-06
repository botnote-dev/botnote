import { describe, expect, it } from "vitest";
import type { Entity } from "../../../api/types";
import { groupByColumn, isCollapsed, readProjectView, writeProjectView } from "../taskColumns";

const task = (overrides: Partial<Entity>): Entity =>
  ({ id: "t", status: "open", completedAt: null, updatedAt: "2026-01-01T00:00:00.000Z", ...overrides }) as Entity;

describe("isCollapsed", () => {
  it("folds finished columns until the user says otherwise", () => {
    expect(isCollapsed({}, "open")).toBe(false);
    expect(isCollapsed({}, "in_progress")).toBe(false);
    expect(isCollapsed({}, "done")).toBe(true);
    expect(isCollapsed({}, "rejected")).toBe(true);
  });

  it("follows the remembered choice", () => {
    expect(isCollapsed({ done: false }, "done")).toBe(false);
    expect(isCollapsed({ done: false }, "rejected")).toBe(true);
    expect(isCollapsed({ open: true }, "open")).toBe(true);
  });
});

describe("groupByColumn", () => {
  it("puts each task in its status column and unknown statuses in Open", () => {
    const groups = groupByColumn([
      task({ id: "a", status: "open" }),
      task({ id: "b", status: "in_progress" }),
      task({ id: "c", status: "rejected" }),
      task({ id: "d", status: "archived" })
    ]);
    expect(groups.open.map((t) => t.id)).toEqual(["a", "d"]);
    expect(groups.in_progress.map((t) => t.id)).toEqual(["b"]);
    expect(groups.rejected.map((t) => t.id)).toEqual(["c"]);
    expect(groups.done).toEqual([]);
  });

  it("orders Done by completion, newest first, falling back to the last update", () => {
    const groups = groupByColumn([
      task({ id: "old", status: "done", completedAt: "2026-02-01T00:00:00.000Z" }),
      task({ id: "new", status: "done", completedAt: "2026-03-01T00:00:00.000Z" }),
      task({ id: "mid", status: "done", updatedAt: "2026-02-15T00:00:00.000Z" })
    ]);
    expect(groups.done.map((t) => t.id)).toEqual(["new", "mid", "old"]);
  });
});

describe("project view in the URL", () => {
  const params = (query: string) => new URLSearchParams(query);

  it("defaults to the board on a wide screen and the list on a narrow one", () => {
    expect(readProjectView(params(""), false)).toBe("board");
    expect(readProjectView(params(""), true)).toBe("list");
    expect(readProjectView(params("view=nonsense"), false)).toBe("board");
  });

  it("lets the URL win over the screen", () => {
    expect(readProjectView(params("view=list"), false)).toBe("list");
    expect(readProjectView(params("view=board"), true)).toBe("board");
  });

  it("writes only a non-default view and keeps other parameters", () => {
    expect(writeProjectView(params("tab=tasks"), "list", false).toString()).toBe("tab=tasks&view=list");
    expect(writeProjectView(params("view=list&e=abc"), "board", false).toString()).toBe("e=abc");
    expect(writeProjectView(params(""), "board", true).toString()).toBe("view=board");
    expect(writeProjectView(params("view=board"), "list", true).toString()).toBe("");
  });
});

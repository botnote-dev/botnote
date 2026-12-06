import { describe, expect, it } from "vitest";
import { readTasksUrl, writeTasksUrl } from "../urlState";
import { dayKey } from "../utils";

const TODAY = new Date(2026, 11, 5, 15, 30);

function read(query: string) {
  return readTasksUrl(new URLSearchParams(query), TODAY);
}

describe("readTasksUrl", () => {
  it("falls back to week, today and every project", () => {
    const state = read("");
    expect(state.view).toBe("week");
    expect(state.anchor).toBe(TODAY);
    expect(state.projectKeys).toBeNull();
  });

  it("reads view, date and projects", () => {
    const state = read("view=month&date=2026-11-02&project=BOT,OPS");
    expect(state.view).toBe("month");
    expect(dayKey(state.anchor)).toBe("2026-11-02");
    expect(state.projectKeys).toEqual(["BOT", "OPS"]);
  });

  it("ignores values it does not understand", () => {
    const state = read("view=year&date=tomorrow&project=,");
    expect(state.view).toBe("week");
    expect(state.anchor).toBe(TODAY);
    expect(state.projectKeys).toBeNull();
  });

  it("rejects a date that does not exist", () => {
    expect(read("date=2026-02-31").anchor).toBe(TODAY);
  });
});

describe("writeTasksUrl", () => {
  const write = (query: string, patch: Parameters<typeof writeTasksUrl>[1]) =>
    writeTasksUrl(new URLSearchParams(query), patch, TODAY).toString();

  it("leaves defaults out of the URL", () => {
    expect(write("view=day&date=2026-01-01", { view: "week", anchor: new Date(2026, 11, 5, 1) })).toBe("");
  });

  it("writes a view and a date", () => {
    expect(write("", { view: "day", anchor: new Date(2026, 11, 8) })).toBe("view=day&date=2026-12-08");
  });

  it("keeps parameters it does not own and those it was not asked to change", () => {
    expect(write("d=abc&view=month", { anchor: new Date(2027, 0, 1) })).toBe(
      "d=abc&view=month&date=2027-01-01"
    );
  });

  it("writes and clears the project filter", () => {
    expect(write("", { projectKeys: ["BOT", "OPS"] })).toBe("project=BOT%2COPS");
    expect(write("project=BOT", { projectKeys: null })).toBe("");
  });

  it("round-trips through readTasksUrl", () => {
    const query = write("", { view: "month", anchor: new Date(2026, 5, 30), projectKeys: ["LAB"] });
    const state = read(query);
    expect([state.view, dayKey(state.anchor), state.projectKeys]).toEqual(["month", "2026-06-30", ["LAB"]]);
  });
});

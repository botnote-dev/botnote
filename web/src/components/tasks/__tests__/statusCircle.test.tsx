import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { StatusCircle } from "../icons";

const isRed = (status: string, overdue: boolean) =>
  renderToStaticMarkup(<StatusCircle status={status} overdue={overdue} />).includes("kumo-danger");

describe("StatusCircle", () => {
  it("is red only for unfinished overdue tasks", () => {
    expect(isRed("open", true)).toBe(true);
    expect(isRed("in_progress", true)).toBe(true);
    expect(isRed("open", false)).toBe(false);
    expect(isRed("in_progress", false)).toBe(false);
    expect(isRed("done", true)).toBe(false);
    expect(isRed("rejected", true)).toBe(false);
  });
});

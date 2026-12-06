import { describe, expect, it } from "vitest";
import { formatTitle } from "../pageTitle";

describe("formatTitle", () => {
  it("puts the page before the app name", () => {
    expect(formatTitle("Settings · API tokens")).toBe("Settings · API tokens · botnote");
  });

  it("is the bare app name without a page", () => {
    expect(formatTitle(null)).toBe("botnote");
    expect(formatTitle("  ")).toBe("botnote");
  });
});

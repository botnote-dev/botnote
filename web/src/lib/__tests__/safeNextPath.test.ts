import { describe, expect, it } from "vitest";
import { safeNextPath } from "../safeNextPath";

const ORIGIN = "https://notes.example.com";

describe("safeNextPath", () => {
  it("keeps a path on this site, with its query and hash", () => {
    for (const path of ["/", "/today", "/p/BOT?view=board#task-3", "/device?code=BCDF-GHJK", "/a//b"]) {
      expect(safeNextPath(path, ORIGIN)).toBe(path);
    }
  });

  it("falls back to the home page when there is nothing to follow", () => {
    expect(safeNextPath(null, ORIGIN)).toBe("/");
    expect(safeNextPath(undefined, ORIGIN)).toBe("/");
    expect(safeNextPath("", ORIGIN)).toBe("/");
  });

  it("never follows a target on another site", () => {
    for (const target of [
      "//evil.example",
      "//evil.example/login",
      "/\\evil.example",
      "/\\/evil.example",
      "\\\\evil.example",
      "https://evil.example",
      "http://notes.example.com.evil.example/",
      "javascript:alert(1)",
      "data:text/html,x",
      "evil.example",
      "today",
      " /today",
      "/\t/evil.example",
      "/\n/evil.example",
      "/\r/evil.example",
      "\t//evil.example"
    ]) {
      expect(safeNextPath(target, ORIGIN), JSON.stringify(target)).toBe("/");
    }
  });

  it("uses the page's own origin by default", () => {
    expect(safeNextPath("/today")).toBe("/today");
    expect(safeNextPath("//evil.example")).toBe("/");
  });
});

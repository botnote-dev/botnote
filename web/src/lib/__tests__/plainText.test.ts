import { describe, expect, it } from "vitest";
import { excerpt, splitMatches, stripMarkdown } from "../plainText";

describe("stripMarkdown", () => {
  it("removes emphasis, code and strikethrough markers", () => {
    expect(stripMarkdown("**问题**：搜索 *结果* 里有 `markdown` 和 ~~旧的~~ __标记__")).toBe(
      "问题：搜索 结果 里有 markdown 和 旧的 标记"
    );
    expect(stripMarkdown("an _emphasised_ word")).toBe("an emphasised word");
  });

  it("leaves identifiers and arithmetic alone", () => {
    expect(stripMarkdown("set body_tsv and body_vec")).toBe("set body_tsv and body_vec");
    expect(stripMarkdown("2 * 3 * 4")).toBe("2 * 3 * 4");
  });

  it("keeps link and image text and drops the target", () => {
    expect(stripMarkdown("See [the design doc](https://example.com/d) and ![a chart](c.png)")).toBe(
      "See the design doc and a chart"
    );
  });

  it("removes block syntax at the start of a line", () => {
    expect(stripMarkdown("## Decision\n> quoted\n- item\n* [x] done\n+ [ ] todo\n1. first")).toBe(
      "Decision\nquoted\nitem\ndone\ntodo\n1. first"
    );
  });

  it("drops code fences and table rules but keeps their content", () => {
    expect(stripMarkdown("```ts\nconst a = 1\n```\n| a | b |\n|---|:-:|\n| 1 | 2 |")).toBe(
      "const a = 1\na b\n1 2"
    );
  });
});

describe("splitMatches", () => {
  it("marks every term, ignoring case", () => {
    expect(splitMatches("Search the search index", "search INDEX")).toEqual([
      { text: "Search", match: true },
      { text: " the ", match: false },
      { text: "search", match: true },
      { text: " ", match: false },
      { text: "index", match: true }
    ]);
  });

  it("treats the query as text, not as a pattern or as markup", () => {
    expect(splitMatches("a.b <b>x</b> (c)", "<b> . (c)")).toEqual([
      { text: "a", match: false },
      { text: ".", match: true },
      { text: "b ", match: false },
      { text: "<b>", match: true },
      { text: "x</b> ", match: false },
      { text: "(c)", match: true }
    ]);
  });

  it("prefers the longest term where terms overlap", () => {
    expect(splitMatches("deployment", "deploy deployment")).toEqual([
      { text: "deployment", match: true }
    ]);
  });

  it("returns the text unmarked for an empty query", () => {
    expect(splitMatches("hello", "  ")).toEqual([{ text: "hello", match: false }]);
    expect(splitMatches("", "x")).toEqual([]);
  });
});

describe("excerpt", () => {
  it("strips markdown and flattens the body to one line", () => {
    expect(excerpt("**问题**：显示原始 markdown。\n\n**原因**：没有处理。", "", 100)).toEqual({
      text: "问题：显示原始 markdown。 原因：没有处理。",
      clippedStart: false,
      clippedEnd: false
    });
  });

  it("centres on the first hit", () => {
    const body = `${"a ".repeat(50)}**needle** ${"b ".repeat(50)}`;
    const result = excerpt(body, "needle", 10);
    expect(result.text).toBe("a a a a a needle b b b b b");
    expect(result.clippedStart).toBe(true);
    expect(result.clippedEnd).toBe(true);
  });

  it("starts at the beginning when nothing matches", () => {
    const result = excerpt("x".repeat(50), "nope", 10);
    expect(result).toEqual({ text: "x".repeat(20), clippedStart: false, clippedEnd: true });
  });
});

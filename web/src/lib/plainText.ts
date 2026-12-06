/** Markdown source as the plain words a reader would see, for one-line previews. */
export function stripMarkdown(source: string): string {
  return source
    .split("\n")
    .filter((line) => !/^\s*(```|~~~)/.test(line) && !/^\s*\|?[\s:|-]*-{3,}[\s:|-]*$/.test(line))
    .map((line) =>
      line
        .replace(/^\s*(#{1,6}\s+|>\s?|[-*+]\s+(\[[ xX]\]\s+)?)/, "")
        .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
        .replace(/`([^`]+)`/g, "$1")
        .replace(/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/g, "$2")
        .replace(/~~(?=\S)(.+?)(?<=\S)~~/g, "$1")
        .replace(/\*(?=\S)([^*]+?)(?<=\S)\*/g, "$1")
        .replace(/(?<![\p{L}\p{N}_])_(?=\S)([^_]+?)(?<=\S)_(?![\p{L}\p{N}_])/gu, "$1")
        .replace(/\s*\|\s*/g, " ")
        .trim()
    )
    .join("\n");
}

export function queryTerms(query: string): string[] {
  const terms = query.split(/\s+/).filter(Boolean);
  return [...new Set(terms.map((t) => t.toLowerCase()))].sort((a, b) => b.length - a.length);
}

export interface TextPart {
  text: string;
  match: boolean;
}

/** Splits text around every occurrence of a query term, ignoring case. */
export function splitMatches(text: string, query: string): TextPart[] {
  const terms = queryTerms(query);
  if (terms.length === 0) return text ? [{ text, match: false }] : [];
  const pattern = new RegExp(
    `(${terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`,
    "gi"
  );
  return text
    .split(pattern)
    .map((part, i) => ({ text: part, match: i % 2 === 1 }))
    .filter((part) => part.text);
}

/**
 * One line of plain text from a Markdown body, cut to `radius` characters on
 * each side of the first query hit, or to the start when nothing matches.
 */
export function excerpt(
  body: string,
  query: string,
  radius: number
): { text: string; clippedStart: boolean; clippedEnd: boolean } {
  const text = stripMarkdown(body).replace(/\s+/g, " ").trim();
  const lower = text.toLowerCase();
  let hitAt = -1;
  let hitLength = 0;
  for (const term of queryTerms(query)) {
    const at = lower.indexOf(term);
    if (at >= 0 && (hitAt === -1 || at < hitAt)) {
      hitAt = at;
      hitLength = term.length;
    }
  }
  const start = hitAt >= 0 ? Math.max(0, hitAt - radius) : 0;
  const end =
    hitAt >= 0 ? Math.min(text.length, hitAt + hitLength + radius) : Math.min(text.length, radius * 2);
  return { text: text.slice(start, end), clippedStart: start > 0, clippedEnd: end < text.length };
}

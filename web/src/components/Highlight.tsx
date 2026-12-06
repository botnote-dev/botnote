import { splitMatches } from "../lib/plainText";

/** Text with the query's terms marked. Every part is rendered as a text node. */
export function Highlight({ text, query }: { text: string; query: string }) {
  return (
    <>
      {splitMatches(text, query).map((part, i) =>
        part.match ? (
          <mark key={i} className="rounded-[2px] bg-kumo-warning-tint px-px text-kumo-default">
            {part.text}
          </mark>
        ) : (
          part.text
        )
      )}
    </>
  );
}

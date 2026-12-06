import type { Entity } from "../api/types";
import { stripMarkdown } from "./plainText";

export function displayTitle(e: Pick<Entity, "title" | "body">): string {
  if (e.title && e.title.trim()) return e.title;
  const firstLine = stripMarkdown(e.body).split("\n").find((l) => l.trim())?.trim() ?? "";
  if (firstLine) return firstLine.length > 60 ? `${firstLine.slice(0, 60)}…` : firstLine;
  return "Untitled";
}

export function isUntitled(e: Pick<Entity, "title">): boolean {
  return !e.title || !e.title.trim();
}

/** The body as a one-line preview, without the line an untitled entity already shows as its title. */
export function bodyPreview(e: Pick<Entity, "title" | "body">, max = 200): string {
  const lines = stripMarkdown(e.body)
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  return (isUntitled(e) ? lines.slice(1) : lines).join(" ").slice(0, max);
}

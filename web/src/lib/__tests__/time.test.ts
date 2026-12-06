import { describe, expect, it } from "vitest";
import { detailDate, detailTime, exactTime, listTime, shortDate } from "../time";

const NOW = new Date(2026, 11, 5, 14, 34, 50);
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

describe("shortDate", () => {
  it("leaves the year out in the current year", () => {
    expect(shortDate(new Date(2026, 2, 9), NOW)).toBe("Mar 9");
  });

  it("adds the year when it is not the current year", () => {
    expect(shortDate(new Date(2025, 11, 5), NOW)).toBe("Dec 5, 2025");
    expect(shortDate(new Date(2027, 0, 1), NOW)).toBe("Jan 1, 2027");
  });

  it("reads a yyyy-MM-dd value as a local calendar day", () => {
    expect(shortDate("2026-01-01", NOW)).toBe("Jan 1");
    expect(shortDate("2025-12-31", NOW)).toBe("Dec 31, 2025");
  });
});

describe("listTime", () => {
  it("says just now under a minute", () => {
    expect(listTime(ago(59_000), NOW)).toBe("just now");
    expect(listTime(NOW, NOW)).toBe("just now");
  });

  it("is relative within the last 7 days, without 'about'", () => {
    expect(listTime(ago(MINUTE), NOW)).toBe("1 minute ago");
    expect(listTime(ago(59 * MINUTE), NOW)).toBe("59 minutes ago");
    expect(listTime(ago(HOUR), NOW)).toBe("1 hour ago");
    expect(listTime(ago(5 * HOUR + 20 * MINUTE), NOW)).toBe("5 hours ago");
    expect(listTime(ago(DAY), NOW)).toBe("1 day ago");
    expect(listTime(ago(7 * DAY - MINUTE), NOW)).toBe("6 days ago");
  });

  it("switches to a short date from 7 days on", () => {
    expect(listTime(ago(7 * DAY), NOW)).toBe("Nov 28");
    expect(listTime(new Date(2025, 11, 5, 9, 0), NOW)).toBe("Dec 5, 2025");
  });

  it("handles times in the future the same way", () => {
    expect(listTime(ago(-3 * DAY - HOUR), NOW)).toBe("in 3 days");
    expect(listTime(ago(-2 * HOUR), NOW)).toBe("in 2 hours");
    expect(listTime(ago(-30 * DAY), NOW)).toBe("Jan 4, 2027");
  });

  it("accepts ISO strings", () => {
    expect(listTime(ago(5 * HOUR).toISOString(), NOW)).toBe("5 hours ago");
  });
});

describe("detail formats", () => {
  it("shows date and 24-hour time", () => {
    expect(detailTime(NOW)).toBe("Dec 5, 2026, 14:34");
    expect(detailTime(new Date(2026, 0, 9, 7, 5))).toBe("Jan 9, 2026, 07:05");
  });

  it("shows a calendar day with its year", () => {
    expect(detailDate("2026-12-05")).toBe("Dec 5, 2026");
  });

  it("keeps the seconds and the offset for the tooltip", () => {
    expect(exactTime(NOW)).toMatch(/^Saturday, December 5, 2026 at 14:34:50 UTC[+-]\d{2}:\d{2}$/);
  });
});

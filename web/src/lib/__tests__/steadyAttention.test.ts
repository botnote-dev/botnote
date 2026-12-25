import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STEADY_MS, useSteadyAttention } from "../steadyAttention";

let focused: boolean;
let visibility: DocumentVisibilityState;

function setFocus(now: boolean) {
  focused = now;
  act(() => {
    window.dispatchEvent(new Event(now ? "focus" : "blur"));
  });
}

function setVisibility(now: DocumentVisibilityState) {
  visibility = now;
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

function wait(ms: number) {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  focused = true;
  visibility = "visible";
  vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("useSteadyAttention", () => {
  it("waits a moment after the page comes up in front of the person", () => {
    const { result } = renderHook(() => useSteadyAttention());
    expect(result.current).toBe(false);
    wait(STEADY_MS - 1);
    expect(result.current).toBe(false);
    wait(1);
    expect(result.current).toBe(true);
  });

  it("does not count time spent behind another window", () => {
    focused = false;
    const { result } = renderHook(() => useSteadyAttention());
    wait(STEADY_MS * 10);
    expect(result.current).toBe(false);

    // The window in front closes: the wait starts only now.
    setFocus(true);
    wait(STEADY_MS - 1);
    expect(result.current).toBe(false);
    wait(1);
    expect(result.current).toBe(true);
  });

  it("starts over whenever the window loses focus or comes back to the front", () => {
    const { result } = renderHook(() => useSteadyAttention());
    wait(STEADY_MS);
    expect(result.current).toBe(true);

    setFocus(false);
    expect(result.current).toBe(false);
    wait(STEADY_MS * 10);
    expect(result.current).toBe(false);

    setFocus(true);
    wait(STEADY_MS - 1);
    // A second focus event without a blur between must not shorten the wait.
    setFocus(true);
    wait(STEADY_MS - 1);
    expect(result.current).toBe(false);
    wait(1);
    expect(result.current).toBe(true);
  });

  it("does not count a tab that is not shown", () => {
    const { result } = renderHook(() => useSteadyAttention());
    wait(STEADY_MS);
    setVisibility("hidden");
    expect(result.current).toBe(false);
    wait(STEADY_MS * 10);
    expect(result.current).toBe(false);
    setVisibility("visible");
    wait(STEADY_MS);
    expect(result.current).toBe(true);
  });

  it("stops waiting when the page goes away", () => {
    const { unmount } = renderHook(() => useSteadyAttention());
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});

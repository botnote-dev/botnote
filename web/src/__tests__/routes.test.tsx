import { screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STATUS_GROUP_LABEL } from "../components/tasks/sorting";
import { STATUS_LABEL } from "../components/tasks/icons";
import { renderApp, stubBrowser } from "../test/app";

beforeEach(() => stubBrowser());

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("renamed routes", () => {
  it("sends /inbox to /backlog", async () => {
    renderApp("/inbox");
    await waitFor(() => expect(screen.getByTestId("location").textContent).toBe("/backlog"));
    expect(screen.getByRole("heading", { level: 1, name: "Backlog" })).toBeTruthy();
  });

  it("sends /dashboard to /overview", async () => {
    renderApp("/dashboard");
    await waitFor(() => expect(screen.getByTestId("location").textContent).toBe("/overview"));
    expect(screen.getByRole("heading", { level: 1, name: "Overview" })).toBeTruthy();
  });

  it("names the navigation after the shared vocabulary", () => {
    renderApp("/today");
    const labels = screen.getAllByRole("link").map((a) => a.textContent);
    expect(labels).toEqual(expect.arrayContaining(["Backlog", "Overview"]));
    expect(labels).not.toContain("Inbox");
    expect(labels).not.toContain("Workspace");
  });
});

describe("status labels", () => {
  it("calls the open status Open everywhere", () => {
    expect(STATUS_LABEL.open).toBe("Open");
    expect(STATUS_GROUP_LABEL.open).toBe("Open");
    expect(STATUS_GROUP_LABEL.in_progress).toBe(STATUS_LABEL.in_progress);
  });
});

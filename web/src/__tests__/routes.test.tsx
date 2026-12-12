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
  it("shows the Inbox at /inbox, with the unread count in the navigation, to a signed-in person", async () => {
    vi.unstubAllGlobals();
    const me = { id: "u1", name: "Ann", email: "ann@example.com", role: "owner", avatar: null };
    stubBrowser((url) => {
      if (url.pathname === "/v1/auth/whoami") return { body: { authenticated: true, via: "cookie", user: me } };
      if (url.pathname === "/v1/notifications/count") return { body: { unread: 120, decisions: 0 } };
      if (url.pathname === "/v1/notifications") {
        return {
          body: [
            {
              id: "n1",
              type: "assigned",
              read: false,
              eventCount: 1,
              createdAt: new Date().toISOString(),
              lastEventAt: new Date().toISOString(),
              payload: {},
              sourceId: null,
              actor: { name: "Ben", agent: false },
              entity: { id: "e1", ref: "BOT-7", title: "Rotate the certificates", status: "open", projectId: null },
              excerpt: null
            }
          ]
        };
      }
      return undefined;
    });
    renderApp("/inbox");
    expect(await screen.findByRole("heading", { level: 1, name: "Inbox" })).toBeTruthy();
    expect(screen.getByTestId("location").textContent).toBe("/inbox");
    expect(await screen.findByText("Rotate the certificates")).toBeTruthy();
    expect(screen.getByText("Ben")).toBeTruthy();
    expect(screen.getByText("assigned this to you")).toBeTruthy();
    const link = await screen.findByRole("link", { name: /Inbox/ });
    expect(link.textContent).toContain("99+");
  });

  it("has no Inbox in the navigation on an instance without accounts", async () => {
    renderApp("/today");
    await screen.findByRole("link", { name: "Backlog" });
    expect(screen.queryByRole("link", { name: /Inbox/ })).toBeNull();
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

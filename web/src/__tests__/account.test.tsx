import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderApp, stubBrowser } from "../test/app";

const SETTINGS = { timezone: "UTC", timezoneSet: true, contentLanguage: null, updatedAt: "2026-01-01T00:00:00.000Z" };
const OWNER = { id: "u-1", email: "ann@example.com", name: "Ann", role: "owner" };

function instance(opts: {
  accounts: boolean;
  via: "cookie" | "trusted_origin" | "auth_disabled";
  settings?: typeof SETTINGS;
}) {
  stubBrowser((url) => {
    if (url.pathname === "/v1/auth/status") {
      return {
        body: { setupRequired: !opts.accounts, setupCodeRequired: false, login: opts.accounts ? "email" : "none" }
      };
    }
    if (url.pathname === "/v1/auth/whoami") {
      return {
        body: { authenticated: true, via: opts.via, origin: "local", user: opts.accounts ? OWNER : null }
      };
    }
    if (url.pathname === "/v1/settings/workspace") return { body: opts.settings ?? SETTINGS };
    return undefined;
  });
}

// The top bar has an icon-only log out of its own; this is the labelled one in the section.
const logOut = () => screen.queryByText("Log out");

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Settings · Account", () => {
  it("says an instance without accounts has none and offers to create the owner", async () => {
    instance({ accounts: false, via: "auth_disabled" });
    renderApp("/settings/account");

    expect(await screen.findByText(/This instance has no accounts yet\./)).toBeTruthy();
    expect(screen.getByText(/Anyone who can reach this address/)).toBeTruthy();
    expect(screen.queryByText(/You sign in to the web UI/)).toBeNull();
    expect(logOut()).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Create the owner account" }));
    await waitFor(() => expect(screen.getByTestId("location").textContent).toBe("/login"));
  });

  it("keeps Log out for someone who came in with the instance password", async () => {
    instance({ accounts: false, via: "cookie" });
    renderApp("/settings/account");
    expect(await screen.findByText(/You got in with the instance password\./)).toBeTruthy();
    expect(logOut()).toBeTruthy();
  });

  it("describes signing in once accounts exist", async () => {
    instance({ accounts: true, via: "cookie" });
    renderApp("/settings/account");
    expect(await screen.findByText(/You sign in to the web UI with your email and password/)).toBeTruthy();
    expect(logOut()).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Create the owner account" })).toBeNull();
  });

  it("links back to the agent guide", async () => {
    instance({ accounts: true, via: "cookie" });
    renderApp("/settings/account");
    const link = await screen.findByRole("link", { name: "Connect an agent" });
    expect(link.getAttribute("href")).toBe("/setup");
  });

  it("offers the browser's zone when the instance still runs on a default nobody chose", async () => {
    vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockReturnValue({
      timeZone: "Asia/Shanghai"
    } as Intl.ResolvedDateTimeFormatOptions);
    instance({ accounts: true, via: "cookie", settings: { ...SETTINGS, timezoneSet: false } });
    renderApp("/settings/account");
    expect(await screen.findByText(/Nobody has chosen a timezone yet, so this instance uses UTC/)).toBeTruthy();
    expect(screen.getByText(/Your browser is\s+in Asia\/Shanghai/)).toBeTruthy();
  });

  it("says nothing about the timezone once it was chosen", async () => {
    vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockReturnValue({
      timeZone: "Asia/Shanghai"
    } as Intl.ResolvedDateTimeFormatOptions);
    instance({ accounts: true, via: "cookie" });
    renderApp("/settings/account");
    await screen.findByText("Workspace timezone");
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByText(/Nobody has chosen a timezone/)).toBeNull();
  });
});

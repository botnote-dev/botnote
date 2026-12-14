import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderApp, stubBrowser } from "../test/app";

const SETTINGS = {
  timezone: "UTC",
  timezoneSet: true,
  contentLanguage: null,
  updatedAt: "2026-01-01T00:00:00.000Z"
};
const OWNER = { id: "u-1", email: "ann@example.com", name: "Ann", role: "owner" };

function instance(opts: {
  accounts: boolean;
  via: "cookie" | "trusted_origin" | "auth_disabled";
  settings?: typeof SETTINGS;
}) {
  stubBrowser((url) => {
    if (url.pathname === "/v1/auth/status") {
      return {
        body: {
          setupRequired: !opts.accounts,
          setupCodeRequired: false,
          login: opts.accounts ? "email" : "none"
        }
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

  it("keeps password fields out of the profile until requested", async () => {
    instance({ accounts: true, via: "cookie" });
    renderApp("/settings/account");
    await screen.findByDisplayValue("Ann");
    const change = screen.getByText("Change password");
    expect(change.closest("details")?.open).toBe(false);
    await userEvent.click(change);
    expect(screen.getByLabelText("New password")).toBeVisible();
    expect(screen.queryByText("Timezone")).toBeNull();
    expect(logOut()).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Create the owner account" })).toBeNull();
  });

  it("links back to the agent guide", async () => {
    instance({ accounts: true, via: "cookie" });
    renderApp("/settings/connect");
    const link = await screen.findByRole("link", { name: "Open setup guide" });
    expect(link.getAttribute("href")).toBe("/setup");
  });

  it("saves a confirmed default timezone and a language change together", async () => {
    vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockReturnValue({
      timeZone: "UTC"
    } as Intl.ResolvedDateTimeFormatOptions);
    instance({ accounts: true, via: "cookie", settings: { ...SETTINGS, timezoneSet: false } });
    renderApp("/settings/workspace");
    await userEvent.click(await screen.findByText("Use browser timezone: UTC"));
    await userEvent.click(screen.getByRole("combobox", { name: "Content language" }));
    await userEvent.click(await screen.findByRole("option", { name: "English" }));
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => {
      const writes = vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === "PATCH");
      expect(writes).toHaveLength(1);
      expect(JSON.parse(String(writes[0]?.[1]?.body))).toEqual({ timezone: "UTC", contentLanguage: "en" });
    });
  });

  it("offers the browser's zone when the instance still runs on a default nobody chose", async () => {
    vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockReturnValue({
      timeZone: "Asia/Shanghai"
    } as Intl.ResolvedDateTimeFormatOptions);
    instance({ accounts: true, via: "cookie", settings: { ...SETTINGS, timezoneSet: false } });
    renderApp("/settings/workspace");
    const button = await screen.findByText(/Use browser timezone: Asia\/Shanghai/);
    expect(screen.queryByText("Save changes")).toBeNull();
    await userEvent.click(button);
    await userEvent.click(screen.getByText("Save changes"));
    await waitFor(() =>
      expect(fetch).toHaveBeenCalledWith(
        "/v1/settings/workspace",
        expect.objectContaining({ method: "PATCH", body: JSON.stringify({ timezone: "Asia/Shanghai" }) })
      )
    );
  });

  it("says nothing about the timezone once it was chosen", async () => {
    vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockReturnValue({
      timeZone: "Asia/Shanghai"
    } as Intl.ResolvedDateTimeFormatOptions);
    instance({ accounts: true, via: "cookie" });
    renderApp("/settings/workspace");
    await screen.findByText("Timezone");
    expect(screen.queryByText(/Use browser timezone/)).toBeNull();
  });
});

import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderApp, stubBrowser } from "../test/app";

const EMBEDDING = {
  enabled: true,
  effectiveEnabled: true,
  provider: "openai_compatible",
  model: "custom-384",
  baseUrl: "https://embeddings.example.com/v1",
  dimensions: 384,
  apiKeyConfigured: true,
  settingsApiKeyConfigured: true,
  apiKeySource: "settings",
  apiKeyPreview: "configured",
  statusReason: "ready",
  pendingCount: 0,
  totalCount: 3,
  embeddedCount: 3,
  missingCount: 0,
  updatedAt: "2026-01-01T00:00:00.000Z"
};

function instance(role: "owner" | "admin" | "member" | null, embedding: Record<string, unknown> = EMBEDDING) {
  const requested: string[] = [];
  stubBrowser((url) => {
    requested.push(url.pathname);
    if (url.pathname === "/v1/auth/status") {
      return { body: { setupRequired: false, setupCodeRequired: false, login: role ? "email" : "none" } };
    }
    if (url.pathname === "/v1/auth/whoami") {
      return {
        body: {
          authenticated: true,
          via: role ? "cookie" : "auth_disabled",
          origin: "local",
          user: role ? { id: "u-1", email: "pat@example.com", name: "Pat", role } : null
        }
      };
    }
    if (url.pathname === "/v1/settings/embedding") return { body: embedding };
    return undefined;
  });
  return requested;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Settings · Search", () => {
  it.each(["admin", "member"] as const)("tells a %s the settings are the owner's and never asks for them", async (role) => {
    const requested = instance(role);
    renderApp("/settings/search");

    expect(await screen.findByText(/Only the owner can view and change search settings\./)).toBeTruthy();
    expect(screen.queryByLabelText("API key")).toBeNull();
    expect(screen.queryByText("https://embeddings.example.com/v1")).toBeNull();
    expect(requested).not.toContain("/v1/settings/embedding");
  });

  it("shows the owner the form and warns that a new base URL clears the stored key", async () => {
    const requested = instance("owner");
    renderApp("/settings/search");

    const baseUrl = (await screen.findByLabelText("Base URL")) as HTMLInputElement;
    expect(baseUrl.value).toBe("https://embeddings.example.com/v1");
    expect(requested).toContain("/v1/settings/embedding");
    expect(screen.queryByText(/will be cleared/)).toBeNull();

    fireEvent.change(baseUrl, { target: { value: "https://other.example.com/v1" } });
    expect(await screen.findByText(/The stored key was saved for the current endpoint and will be cleared/)).toBeTruthy();

    fireEvent.change(screen.getByLabelText("API key"), { target: { value: "key-for-the-new-host" } });
    await waitFor(() => expect(screen.queryByText(/will be cleared/)).toBeNull());
  });

  it("treats an instance without accounts as its owner", async () => {
    instance(null);
    renderApp("/settings/search");
    expect(await screen.findByLabelText("Base URL")).toBeTruthy();
  });

  it("names a blocked base URL instead of showing the search as active", async () => {
    instance("owner", { ...EMBEDDING, effectiveEnabled: false, statusReason: "blocked_base_url", baseUrl: "http://127.0.0.1:11434/v1" });
    renderApp("/settings/search");
    expect(await screen.findByText("Base URL not allowed (private address)")).toBeTruthy();
  });
});

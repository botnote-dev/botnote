import { fireEvent, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderApp, stubBrowser } from "../test/app";

const ANN = { id: "u-ann", email: "ann@example.com", name: "Ann", role: "owner", joinedAt: "2026-01-01T00:00:00.000Z" };
const BEN = { id: "u-ben", email: "ben@example.com", name: "Ben", role: "member", joinedAt: "2026-01-02T00:00:00.000Z" };

const token = (id: string, name: string, userId: string | null, kind: "api" | "oauth" = "api") => ({
  id,
  name,
  kind,
  prefix: kind === "oauth" ? "oauth" : "bn_12345678",
  plaintext: null,
  userId,
  lastUsedAt: null,
  createdAt: "2026-01-03T00:00:00.000Z"
});

function serve(user: typeof ANN | typeof BEN | null, tokens: unknown[]) {
  stubBrowser((url) => {
    if (url.pathname === "/v1/auth/whoami") return { body: { authenticated: true, user } };
    if (url.pathname === "/v1/members") return { body: user ? [ANN, BEN] : [] };
    if (url.pathname === "/v1/tokens") return { body: tokens };
    return undefined;
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("API tokens", () => {
  it("keeps other members' tokens apart from an owner's own and names whose they are", async () => {
    serve(ANN, [token("t-1", "Ann desktop", ANN.id), token("t-2", "Ben laptop", BEN.id), token("t-3", "Claude", BEN.id, "oauth")]);
    renderApp("/settings/tokens");

    const others = await screen.findByRole("region", { name: "Other members" });
    expect(within(others).getByText("Ben laptop")).toBeTruthy();
    expect(within(others).getByText("Claude")).toBeTruthy();
    expect(within(others).getAllByText("Ben")).toHaveLength(2);
    expect(within(others).queryByText("Ann desktop")).toBeNull();
    expect(within(others).getByText(/The token itself is never shown/)).toBeTruthy();
    expect(screen.getByText("Ann desktop")).toBeTruthy();
  });

  it("names the member when an owner revokes somebody else's token", async () => {
    serve(ANN, [token("t-2", "Ben laptop", BEN.id)]);
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    renderApp("/settings/tokens");

    const others = await screen.findByRole("region", { name: "Other members" });
    fireEvent.click(within(others).getByRole("button", { name: "Revoke" }));
    expect(confirm).toHaveBeenCalledWith('Revoke token "Ben laptop" of Ben? Any client using it stops working.');
  });

  it("shows a member one list", async () => {
    serve(BEN, [token("t-2", "Ben laptop", BEN.id)]);
    renderApp("/settings/tokens");

    expect(await screen.findByText("Ben laptop")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Other members" })).toBeNull();
  });

  it("treats every token as the visitor's own on an instance without accounts", async () => {
    serve(null, [token("t-9", "Old script", null)]);
    renderApp("/settings/tokens");

    expect(await screen.findByText("Old script")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Other members" })).toBeNull();
  });
});

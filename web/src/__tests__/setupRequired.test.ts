import { afterEach, expect, it, vi } from "vitest";
import { api } from "../api/client";

afterEach(() => vi.unstubAllGlobals());

it("sends the browser to create the owner account when the instance has none", async () => {
  const location = { pathname: "/tasks", search: "", href: "" };
  vi.stubGlobal("location", location);
  vi.stubGlobal("fetch", async () => Response.json({ error: "setup_required", message: "…" }, { status: 403 }));
  await expect(api.whoami()).rejects.toThrow("setup_required");
  expect(location.href).toBe("/login");
});

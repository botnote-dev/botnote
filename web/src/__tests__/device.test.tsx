import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { renderApp, stubBrowser } from "../test/app";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("suggests the machine name for the token, so Approve works right away", async () => {
  const approvals: unknown[] = [];
  stubBrowser((url, init) => {
    if (url.pathname === "/v1/auth/device/BCDF-GHJK/approve") {
      approvals.push(JSON.parse(String(init?.body)));
      return { body: { ok: true } };
    }
    if (url.pathname === "/v1/auth/device/BCDF-GHJK") {
      return {
        body: {
          userCode: "BCDF-GHJK",
          clientName: "botnote CLI",
          hostname: "studio-mac",
          requesterIp: "127.0.0.1",
          status: "pending",
          createdAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 600_000).toISOString()
        }
      };
    }
    return undefined;
  });
  renderApp("/device?code=BCDF-GHJK");
  const name = (await screen.findByLabelText(/Token name/)) as HTMLInputElement;
  expect(name.value).toBe("studio-mac");
  await userEvent.click(screen.getByRole("button", { name: "Approve" }));
  await waitFor(() => expect(approvals).toEqual([{ name: "studio-mac" }]));
});

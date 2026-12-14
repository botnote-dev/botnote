import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rememberProjectId } from "../../../lib/lastProject";
import { renderApp, stubBrowser } from "../../../test/app";

function project(id: string, key: string, name: string) {
  return {
    id,
    key,
    name,
    status: "active",
    color: "#f97316",
    icon: "circle",
    description: "",
    visibility: "private",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z"
  };
}
const BOT = project("p-1", "BOT", "botnote");
const SITE = project("p-2", "SITE", "Marketing site");

beforeEach(() => {
  window.localStorage.clear();
  stubBrowser((url) => {
    if (url.pathname === "/v1/projects") return { body: [BOT, SITE] };
    if (url.pathname === "/v1/projects/by-key/SITE") return { body: SITE };
    return undefined;
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function openQuickCreate() {
  await userEvent.click(await screen.findByRole("button", { name: "New" }));
  return within(await screen.findByRole("dialog"));
}

describe("quick create", () => {
  it("starts without a project when nothing suggests one", async () => {
    renderApp("/today");
    const dialog = await openQuickCreate();
    expect(dialog.getByRole("combobox", { name: "Project" }).textContent).toBe("Pick a project");
  });

  it("preselects the project of the page it was opened on", async () => {
    rememberProjectId(BOT.id);
    renderApp("/p/SITE");
    const dialog = await openQuickCreate();
    expect(await dialog.findByText("Marketing site")).toBeTruthy();
    expect(dialog.getByRole("combobox", { name: "Project" }).textContent).toContain("SITE");
  });

  it("falls back to the project used last", async () => {
    rememberProjectId(BOT.id);
    renderApp("/today");
    const dialog = await openQuickCreate();
    expect(dialog.getByRole("combobox", { name: "Project" }).textContent).toBe("botnote · BOT");
  });

  it("ignores a remembered project that no longer exists", async () => {
    rememberProjectId("gone");
    renderApp("/today");
    const dialog = await openQuickCreate();
    expect(dialog.getByRole("combobox", { name: "Project" }).textContent).toBe("Pick a project");
  });

  it("shows interval and anchor only once a repeat is chosen", async () => {
    renderApp("/today");
    const dialog = await openQuickCreate();
    expect(dialog.queryByLabelText("Every")).toBeNull();
    expect(dialog.queryByRole("combobox", { name: "Counted from" })).toBeNull();

    await userEvent.click(dialog.getByText("More options"));
    await userEvent.click(dialog.getByRole("combobox", { name: "Repeat" }));
    await userEvent.click(await screen.findByRole("option", { name: "Weekly" }));

    expect(await dialog.findByLabelText("Every")).toBeTruthy();
    expect(dialog.getByRole("combobox", { name: "Counted from" })).toBeTruthy();
  });

  it("has no native select or date input", async () => {
    renderApp("/today");
    await openQuickCreate();
    const dialog = await screen.findByRole("dialog");
    expect(dialog.querySelector("select:not([aria-hidden])")).toBeNull();
    expect(dialog.querySelector('input[type="date"]')).toBeNull();
    expect(dialog.querySelector("textarea")?.className).not.toContain("font-mono");
  });
});

describe("new project", () => {
  it("uses placeholders that read as examples", async () => {
    renderApp("/today");
    await userEvent.click((await screen.findAllByRole("button", { name: "New project" }))[0]!);
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByLabelText("Key").getAttribute("placeholder")).toBe("e.g. BOT");
    expect(dialog.getByLabelText("Name").getAttribute("placeholder")).toMatch(/^e\.g\. /);
    expect(dialog.getByRole("combobox", { name: "Status" })).toBeTruthy();
    expect(dialog.getByRole("combobox", { name: "Who can see it" })).toBeTruthy();
  });
});

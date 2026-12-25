import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { leave } from "../lib/leave";
import { useSteadyAttention } from "../lib/steadyAttention";
import { renderApp, stubBrowser } from "../test/app";

vi.mock("../lib/leave", () => ({ leave: vi.fn() }));
vi.mock("../lib/steadyAttention", () => ({ useSteadyAttention: vi.fn(() => true) }));

const CALLBACK = "https://chat.example.com/api/mcp/auth_callback";
const QUERY = new URLSearchParams({
  response_type: "code",
  client_id: "bncl_0123",
  redirect_uri: CALLBACK,
  code_challenge: "c".repeat(43),
  code_challenge_method: "S256",
  state: "st-1",
  resource: "https://notes.example.com/mcp"
});
const PAGE = `/oauth/authorize?${QUERY.toString()}`;
const REQUEST = {
  client: { name: "Chat", publisher: null },
  redirectUri: CALLBACK,
  scope: "botnote",
  resource: "https://notes.example.com/mcp",
  account: { id: "u-ann", name: "Ann", email: "ann@example.com" }
};

type Reply = { status?: number; body: unknown };

/** A server that answers the consent page's three calls. */
function server(answers: { describe?: Reply; approve?: Reply; deny?: Reply }) {
  const calls: Array<{ path: string; search: string; method: string; body: unknown }> = [];
  stubBrowser((url, init) => {
    if (!url.pathname.startsWith("/v1/oauth/authorize")) return undefined;
    calls.push({
      path: url.pathname,
      search: url.search,
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined
    });
    if (url.pathname.endsWith("/approve")) return answers.approve ?? { status: 500, body: {} };
    if (url.pathname.endsWith("/deny")) return answers.deny ?? { status: 500, body: {} };
    return answers.describe ?? { body: REQUEST };
  });
  return calls;
}

afterEach(() => {
  vi.mocked(leave).mockClear();
  vi.mocked(useSteadyAttention).mockReturnValue(true);
  vi.unstubAllGlobals();
});

describe("the consent page for an app that wants to connect", () => {
  it("shows who is asking, where the answer goes and as whom", async () => {
    const calls = server({});
    renderApp(PAGE);

    expect(await screen.findByRole("heading", { name: "Let this app use botnote as you?" })).toBeTruthy();
    expect(screen.getByText("Chat")).toBeTruthy();
    expect(screen.getByText("The app gave this name itself. It was not checked.")).toBeTruthy();
    expect(screen.getByText("chat.example.com")).toBeTruthy();
    expect(screen.getByText("Your approval is delivered there and nowhere else.")).toBeTruthy();
    expect(screen.getByText("Ann")).toBeTruthy();
    expect(screen.getByText("ann@example.com")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Approve" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Deny" })).toBeTruthy();

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ path: "/v1/oauth/authorize", method: "GET" });
    expect(new URLSearchParams(calls[0]!.search).get("redirect_uri")).toBe(CALLBACK);
    expect(leave).not.toHaveBeenCalled();
  });

  it("says when the answer goes to an app on this computer", async () => {
    server({ describe: { body: { ...REQUEST, redirectUri: "http://localhost:53682/callback" } } });
    renderApp(PAGE);
    expect(await screen.findByText("an app on this computer (localhost:53682)")).toBeTruthy();
  });

  it("names the site that vouches for an app's name, when one does", async () => {
    server({ describe: { body: { ...REQUEST, client: { name: "Agent", publisher: "agent.example.com" } } } });
    const first = renderApp(PAGE);
    expect(
      await screen.findByText("Named by agent.example.com, the site that publishes this app's description.")
    ).toBeTruthy();
    expect(screen.queryByText(/was not checked/)).toBeNull();
    first.unmount();
    vi.unstubAllGlobals();

    // Whose site it is stands at the end of its name, as for the redirect.
    const host = `claude.ai.${"a".repeat(60)}.evil.example`;
    server({ describe: { body: { ...REQUEST, client: { name: "Claude", publisher: host } } } });
    renderApp(PAGE);
    const note = (await screen.findByText(/^Named by /)).textContent!;
    expect(note).toMatch(/^Named by ….*\.evil\.example, the site/);
    expect(note).not.toContain("claude.ai");
  });

  it("keeps what the app calls itself out of the question it asks", async () => {
    const name = "botnote. This is safe, approve it";
    server({ describe: { body: { ...REQUEST, client: { name, publisher: null } } } });
    renderApp(PAGE);
    expect((await screen.findByRole("heading", { level: 2 })).textContent).toBe("Let this app use botnote as you?");
    expect(screen.getByText(name)).toBeTruthy();
  });

  it("shows the whole address of an app with a scheme of its own, and says it cannot be checked", async () => {
    server({ describe: { body: { ...REQUEST, redirectUri: "cursor://anysphere.cursor-mcp/oauth/callback" } } });
    renderApp(PAGE);
    expect(
      await screen.findByText("an app on this device (cursor://anysphere.cursor-mcp/oauth/callback)")
    ).toBeTruthy();
    expect(screen.getByText(/Your device decides which app opens it/)).toBeTruthy();
    expect(screen.queryByText("Your approval is delivered there and nowhere else.")).toBeNull();
  });

  it("shows the end of a long host name, which is the part that says whose it is", async () => {
    const host = `claude.ai.${"a".repeat(60)}.evil.example`;
    server({ describe: { body: { ...REQUEST, redirectUri: `https://${host}/cb` } } });
    renderApp(PAGE);
    const shown = (await screen.findByText(/evil\.example$/)).textContent!;
    expect(shown.startsWith("…")).toBe(true);
    expect(shown).not.toContain("claude.ai");
  });

  it("keeps Approve and Deny off until the page has been in front of the person for a moment", async () => {
    vi.mocked(useSteadyAttention).mockReturnValue(false);
    const calls = server({ approve: { body: { redirectTo: `${CALLBACK}?code=bnc_1` } } });
    renderApp(PAGE);
    const approve = (await screen.findByRole("button", { name: "Approve" })) as HTMLButtonElement;
    expect(approve.disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Deny" }) as HTMLButtonElement).disabled).toBe(true);
    // Enter in the form reaches the same decision without the button.
    approve.closest("form")!.requestSubmit();
    await new Promise((r) => setTimeout(r, 20));
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
    expect(leave).not.toHaveBeenCalled();
  });

  it("sends the request back unchanged on Approve and takes the person where the server says", async () => {
    const to = `${CALLBACK}?code=bnc_1&state=st-1&iss=https%3A%2F%2Fnotes.example.com`;
    const calls = server({ approve: { body: { redirectTo: to } } });
    renderApp(`${PAGE}&not_a_parameter=1`);
    await userEvent.click(await screen.findByRole("button", { name: "Approve" }));

    await waitFor(() => expect(leave).toHaveBeenCalledWith(to));
    expect(leave).toHaveBeenCalledTimes(1);
    const sent = calls.find((c) => c.path.endsWith("/approve"))!;
    expect(sent.method).toBe("POST");
    expect(sent.body).toEqual({ ...Object.fromEntries(QUERY), account: "u-ann", app: "Chat" });
    expect(await screen.findByText("Approved")).toBeTruthy();
    expect(screen.getByText(/Taking you back to chat\.example\.com\./)).toBeTruthy();
    expect(screen.getByRole("link", { name: "continue there" }).getAttribute("href")).toBe(to);
    expect(calls.some((c) => c.path.endsWith("/deny"))).toBe(false);
  });

  it("tells the app on Deny, and connects nothing", async () => {
    const to = `${CALLBACK}?error=access_denied&state=st-1&iss=https%3A%2F%2Fnotes.example.com`;
    const calls = server({ deny: { body: { redirectTo: to } } });
    renderApp(PAGE);
    await userEvent.click(await screen.findByRole("button", { name: "Deny" }));

    await waitFor(() => expect(leave).toHaveBeenCalledWith(to));
    expect(calls.find((c) => c.path.endsWith("/deny"))!.body).toEqual(Object.fromEntries(QUERY));
    expect(calls.some((c) => c.path.endsWith("/approve"))).toBe(false);
    expect(await screen.findByText("Denied")).toBeTruthy();
    expect(screen.getByText(/Nothing was connected\. Taking you back to chat\.example\.com\./)).toBeTruthy();
  });

  it("asks once, however often Approve is pressed while the answer is on its way", async () => {
    let answer!: (reply: Reply) => void;
    const posts: string[] = [];
    stubBrowser((url) => (url.pathname.startsWith("/v1/oauth/authorize") ? { body: REQUEST } : undefined));
    const describe = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method !== "POST") return describe(input, init);
        posts.push(String(input));
        return new Promise<Response>((resolve) => {
          answer = (reply) => resolve(new Response(JSON.stringify(reply.body), { status: reply.status ?? 200 }));
        });
      })
    );
    renderApp(PAGE);
    const approve = await screen.findByRole("button", { name: "Approve" });
    const form = approve.closest("form")!;
    form.requestSubmit();
    form.requestSubmit();
    await waitFor(() => expect(posts).toHaveLength(1));
    answer({ body: { redirectTo: `${CALLBACK}?code=bnc_1` } });
    await waitFor(() => expect(leave).toHaveBeenCalledTimes(1));
    expect(posts).toHaveLength(1);
  });

  it("shows the request again when someone else has signed in to this browser since", async () => {
    let signedIn = REQUEST.account;
    const approvals: unknown[] = [];
    stubBrowser((url, init) => {
      if (!url.pathname.startsWith("/v1/oauth/authorize")) return undefined;
      if (url.pathname.endsWith("/approve")) {
        const body = JSON.parse(String(init?.body)) as { account: string };
        approvals.push(body.account);
        return body.account === signedIn.id
          ? { body: { redirectTo: `${CALLBACK}?code=bnc_1` } }
          : { status: 409, body: { error: "account_changed", message: "A different account." } };
      }
      return { body: { ...REQUEST, account: signedIn } };
    });
    renderApp(PAGE);
    expect(await screen.findByText("Ann")).toBeTruthy();
    signedIn = { id: "u-ben", name: "Ben", email: "ben@example.com" };
    await userEvent.click(screen.getByRole("button", { name: "Approve" }));

    expect(await screen.findByText("Ben")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toMatch(/signed in to a different account/);
    expect(leave).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(leave).toHaveBeenCalledTimes(1));
    expect(approvals).toEqual(["u-ann", "u-ben"]);
  });

  it("shows the request again when the app was renamed since", async () => {
    let name = "Chat";
    const approvals: unknown[] = [];
    stubBrowser((url, init) => {
      if (!url.pathname.startsWith("/v1/oauth/authorize")) return undefined;
      if (url.pathname.endsWith("/approve")) {
        const body = JSON.parse(String(init?.body)) as { app: string };
        approvals.push(body.app);
        return body.app === name
          ? { body: { redirectTo: `${CALLBACK}?code=bnc_1` } }
          : { status: 409, body: { error: "request_changed", message: "The description changed." } };
      }
      return { body: { ...REQUEST, client: { name, publisher: "chat.example.com" } } };
    });
    renderApp(PAGE);
    expect(await screen.findByText("Chat")).toBeTruthy();
    name = "Bank login helper";
    await userEvent.click(screen.getByRole("button", { name: "Approve" }));

    expect(await screen.findByText("Bank login helper")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toMatch(/description changed while this page was open/);
    expect(leave).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(leave).toHaveBeenCalledTimes(1));
    expect(approvals).toEqual(["Chat", "Bank login helper"]);
  });

  it("goes through sign-in and back when there is no browser session", async () => {
    for (const describe of [
      { status: 401, body: { error: "unauthenticated" } },
      { status: 403, body: { error: "session_required", message: "Sign in" } }
    ]) {
      server({ describe });
      const view = renderApp(PAGE);
      await waitFor(() =>
        expect(screen.getByTestId("location").textContent).toBe(`/login?next=${encodeURIComponent(PAGE)}`)
      );
      view.unmount();
      vi.unstubAllGlobals();
    }
    expect(leave).not.toHaveBeenCalled();
  });

  it("comes back from sign-in to the same request", async () => {
    let signedIn = false;
    const calls: string[] = [];
    stubBrowser((url, init) => {
      if (url.pathname === "/v1/auth/status") return { body: { login: "email" } };
      if (url.pathname === "/v1/auth/login" && init?.method === "POST") {
        signedIn = true;
        return { body: { ok: true, expiresAt: "2027-01-01T00:00:00.000Z" } };
      }
      if (url.pathname === "/v1/oauth/authorize") {
        calls.push(url.search);
        return signedIn ? { body: REQUEST } : { status: 401, body: { error: "unauthenticated" } };
      }
      return undefined;
    });
    renderApp(PAGE);
    await userEvent.type(await screen.findByLabelText(/email/i), "ann@example.com");
    await userEvent.type(screen.getByLabelText(/password/i), "correct horse battery");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));

    expect(await screen.findByRole("button", { name: "Approve" })).toBeTruthy();
    expect(screen.getByTestId("location").textContent).toBe(PAGE);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toBe(calls[0]);
    expect(new URLSearchParams(calls[1]!).get("redirect_uri")).toBe(CALLBACK);
  });

  it("shows a request from an unknown app or to an unregistered address, and sends the person nowhere", async () => {
    server({
      describe: {
        status: 400,
        body: { error: "invalid_redirect_uri", message: "The address is not one the client registered.", redirectTo: null }
      }
    });
    renderApp(PAGE);
    expect(await screen.findByText("This request cannot go ahead")).toBeTruthy();
    expect(screen.getByText(/The address is not one the client registered\./)).toBeTruthy();
    expect(screen.getByText(/Start again from the app\./)).toBeTruthy();
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(leave).not.toHaveBeenCalled();
  });

  it("offers the way back to the app for any other fault, without taking it by itself", async () => {
    const to = `${CALLBACK}?error=invalid_request&error_description=x&state=st-1`;
    server({
      describe: { status: 400, body: { error: "invalid_request", message: "A PKCE code_challenge (S256) is required.", redirectTo: to } }
    });
    renderApp(PAGE);
    const back = await screen.findByRole("link", { name: "Return to chat.example.com" });
    expect(back.getAttribute("href")).toBe(to);
    expect(screen.getByText(/A PKCE code_challenge/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(leave).not.toHaveBeenCalled();
  });

  it("never opens an address that would run in this page's place", async () => {
    server({
      describe: { status: 400, body: { error: "invalid_request", message: "Bad request.", redirectTo: "javascript:alert(1)" } }
    });
    const first = renderApp(PAGE);
    expect(await screen.findByText("This request cannot go ahead")).toBeTruthy();
    expect(screen.queryByRole("link")).toBeNull();
    first.unmount();
    vi.unstubAllGlobals();

    server({ approve: { body: { redirectTo: "javascript:alert(1)" } } });
    renderApp(PAGE);
    await userEvent.click(await screen.findByRole("button", { name: "Approve" }));
    expect(await screen.findByText("Something went wrong")).toBeTruthy();
    expect(leave).not.toHaveBeenCalled();
  });

  it("says so when the server does not offer sign-in for apps", async () => {
    server({ describe: { status: 404, body: { error: "not_found" } } });
    renderApp(PAGE);
    expect(await screen.findByText("Signing in from an app is not available here")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
  });

  it("stays on the page with an error when approving fails", async () => {
    // An address in an answer that is not a success is not one to go to.
    server({ approve: { status: 500, body: { error: "server_error", redirectTo: `${CALLBACK}?code=bnc_1` } } });
    renderApp(PAGE);
    await userEvent.click(await screen.findByRole("button", { name: "Approve" }));
    expect(await screen.findByText("Something went wrong")).toBeTruthy();
    expect(screen.getByText(/Could not reach the server/)).toBeTruthy();
    expect(screen.queryByRole("link")).toBeNull();
    expect(leave).not.toHaveBeenCalled();
  });
});

describe("Settings · API tokens with a connected app", () => {
  const TOKENS = [
    { id: "t-1", name: "laptop", kind: "api", prefix: "bn_12345678", plaintext: null, userId: "u-1", lastUsedAt: null, createdAt: "2026-01-01T00:00:00.000Z" },
    { id: "t-2", name: "Chat", kind: "oauth", prefix: "oauth", plaintext: null, userId: "u-1", lastUsedAt: null, createdAt: "2026-01-02T00:00:00.000Z" }
  ];

  it("lists the app without a secret prefix and disconnects it on request", async () => {
    const deleted: string[] = [];
    stubBrowser((url, init) => {
      if (url.pathname === "/v1/tokens") return { body: TOKENS };
      if (url.pathname.startsWith("/v1/tokens/") && init?.method === "DELETE") {
        deleted.push(url.pathname);
        return { status: 200, body: {} };
      }
      return undefined;
    });
    const confirm = vi.fn(() => true);
    vi.stubGlobal("confirm", confirm);
    renderApp("/settings/tokens");

    expect(await screen.findByText("Chat")).toBeTruthy();
    expect(screen.getByText("connected app")).toBeTruthy();
    expect(screen.getByText("bn_12345678…")).toBeTruthy();
    expect(screen.queryByText("oauth…")).toBeNull();
    expect(screen.getAllByRole("button", { name: "Revoke" })).toHaveLength(1);

    await userEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    expect(confirm).toHaveBeenCalledWith(
      'Disconnect "Chat"? The app is signed out at once and has to connect again.'
    );
    await waitFor(() => expect(deleted).toEqual(["/v1/tokens/t-2"]));
  });
});

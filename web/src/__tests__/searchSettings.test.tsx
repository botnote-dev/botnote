import { fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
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
  modelStatus: null,
  pendingCount: 0,
  totalCount: 3,
  embeddedCount: 3,
  missingCount: 0,
  updatedAt: "2026-01-01T00:00:00.000Z"
};

function instance(role: "owner" | "admin" | "member" | null, initial: Record<string, unknown> = EMBEDDING) {
  const requested: string[] = [];
  let embedding = initial;
  stubBrowser((url, init) => {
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
    if (url.pathname === "/v1/settings/embedding") {
      if (init?.method === "PATCH") {
        const input = JSON.parse(String(init.body)) as Record<string, unknown>;
        embedding = { ...embedding, ...input };
      }
      return { body: embedding };
    }
    if (url.pathname === "/v1/settings/embedding/reindex") {
      return {
        body: { cleared: Number(embedding.embeddedCount), enqueued: Number(embedding.totalCount), pendingCount: 3, settings: embedding }
      };
    }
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

  it("offers every provider preset and fills in Ollama's endpoint and models", async () => {
    instance("owner");
    renderApp("/settings/search");
    await screen.findByLabelText("Base URL");

    await userEvent.click(screen.getByRole("combobox", { name: "Provider" }));
    for (const label of [
      "Built-in Local (ONNX · no API key)",
      "OpenAI",
      "Ollama (Local)",
      "Google Gemini",
      "Voyage AI",
      "OpenRouter",
      "Custom (OpenAI-compatible)"
    ]) {
      expect(await screen.findByRole("option", { name: label })).toBeTruthy();
    }
    await userEvent.click(screen.getByRole("option", { name: "Ollama (Local)" }));

    expect((screen.getByLabelText("Base URL") as HTMLInputElement).value).toBe("http://127.0.0.1:11434/v1");
    expect((screen.getByLabelText("Model") as HTMLInputElement).value).toBe("all-minilm");
    expect(screen.getByText(/host\.docker\.internal:11434/)).toBeTruthy();
    expect(screen.getByTestId("embedding-compatibility").textContent).toContain("384d native");
    expect(screen.getByText(/Optional for this endpoint/)).toBeTruthy();

    await userEvent.click(screen.getByRole("button", { name: /nomic-embed-text/ }));
    expect(screen.getByTestId("embedding-compatibility").textContent).toContain("MRL → 384d");

    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => {
      const writes = vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === "PATCH");
      expect(writes).toHaveLength(1);
      const body = JSON.parse(String(writes[0]![1]!.body));
      expect(body).toMatchObject({
        provider: "openai_compatible",
        baseUrl: "http://127.0.0.1:11434/v1",
        model: "nomic-embed-text"
      });
      expect(body).not.toHaveProperty("apiKey");
    });
    // Vectors from the old model exist: the owner is told to rebuild.
    expect(await screen.findByText(/stored vectors came from the previous one/)).toBeTruthy();
  });

  it("runs the built-in model without a key or base URL and checks its model id", async () => {
    instance("owner");
    renderApp("/settings/search");
    await screen.findByLabelText("Base URL");

    await userEvent.click(screen.getByRole("combobox", { name: "Provider" }));
    await userEvent.click(await screen.findByRole("option", { name: "Built-in Local (ONNX · no API key)" }));

    expect(screen.queryByLabelText("Base URL")).toBeNull();
    expect(screen.queryByLabelText("API key")).toBeNull();
    const model = screen.getByLabelText("Model") as HTMLInputElement;
    expect(model.value).toBe("Xenova/paraphrase-multilingual-MiniLM-L12-v2");
    expect(screen.getByTestId("embedding-compatibility").textContent).toContain("384d native · 50+ languages");

    fireEvent.change(model, { target: { value: "../../etc/passwd" } });
    expect(await screen.findByText(/Use a Hugging Face model id of the form org\/model/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Save changes" }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(model, { target: { value: "Xenova/bge-small-en-v1.5" } });
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => {
      const writes = vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === "PATCH");
      expect(writes).toHaveLength(1);
      const body = JSON.parse(String(writes[0]![1]!.body));
      expect(body).toEqual({ enabled: true, provider: "local", model: "Xenova/bge-small-en-v1.5", baseUrl: null });
    });
  });

  it("does not suggest a rebuild when nothing was indexed yet or semantic search is inactive", async () => {
    instance("owner", { ...EMBEDDING, embeddedCount: 0, missingCount: 3 });
    renderApp("/settings/search");
    const model = (await screen.findByLabelText("Model")) as HTMLInputElement;
    fireEvent.change(model, { target: { value: "another-384" } });
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
    expect(await screen.findByText("Search settings saved.")).toBeTruthy();
    expect(screen.queryByText(/stored vectors came from the previous one/)).toBeNull();
    expect(screen.getByRole("button", { name: "Backfill missing" })).toBeTruthy();
  });

  it("does not show the rebuild banner while semantic search is disabled", async () => {
    instance("owner", { ...EMBEDDING, effectiveEnabled: false, statusReason: "disabled", enabled: false });
    renderApp("/settings/search");
    const model = (await screen.findByLabelText("Model")) as HTMLInputElement;
    fireEvent.change(model, { target: { value: "another-384" } });
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
    expect(await screen.findByText("Search settings saved.")).toBeTruthy();
    expect(screen.queryByText(/stored vectors came from the previous one/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Rebuild index" })).toBeNull();
  });

  it("rebuilds the index only after the owner confirms", async () => {
    instance("owner");
    const confirm = vi.fn(() => false);
    vi.stubGlobal("confirm", confirm);
    renderApp("/settings/search");
    const rebuild = await screen.findByRole("button", { name: "Rebuild index" });
    expect(screen.queryByRole("button", { name: "Backfill missing" })).toBeNull();

    await userEvent.click(rebuild);
    expect(confirm).toHaveBeenCalledTimes(1);
    const reindexCalls = () =>
      vi.mocked(fetch).mock.calls.filter(([input]) => String(input).includes("/v1/settings/embedding/reindex"));
    expect(reindexCalls()).toHaveLength(0);

    confirm.mockReturnValue(true);
    await userEvent.click(rebuild);
    await waitFor(() => expect(reindexCalls()).toHaveLength(1));
    expect(reindexCalls()[0]![1]!.method).toBe("POST");
    expect(await screen.findByText("Cleared 3 vectors and queued 3 for embedding.")).toBeTruthy();
  });

  it("says when the built-in runtime is installing or the model is downloading", async () => {
    instance("owner", {
      ...EMBEDDING,
      provider: "local",
      model: "Xenova/paraphrase-multilingual-MiniLM-L12-v2",
      baseUrl: null,
      apiKeyConfigured: false,
      settingsApiKeyConfigured: false,
      apiKeySource: null,
      apiKeyPreview: null,
      modelStatus: "installing"
    });
    const first = renderApp("/settings/search");
    expect(await screen.findByText("Installing local runtime...")).toBeTruthy();
    expect(screen.queryByLabelText("API key")).toBeNull();
    first.unmount();

    instance("owner", {
      ...EMBEDDING,
      provider: "local",
      model: "Xenova/paraphrase-multilingual-MiniLM-L12-v2",
      baseUrl: null,
      apiKeyConfigured: false,
      settingsApiKeyConfigured: false,
      apiKeySource: null,
      apiKeyPreview: null,
      modelStatus: "loading"
    });
    renderApp("/settings/search");
    expect(await screen.findByText("Downloading model...")).toBeTruthy();
    expect(screen.queryByLabelText("API key")).toBeNull();
  });
});

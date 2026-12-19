import { describe, expect, it } from "vitest";
import {
  EMBEDDING_PRESETS,
  compatibilityHint,
  isValidLocalModelId,
  presetById,
  presetFor
} from "../embeddingPresets";

describe("embedding presets", () => {
  it("covers the built-in model, OpenAI and the OpenAI-compatible services", () => {
    expect(EMBEDDING_PRESETS.map((preset) => [preset.id, preset.provider])).toEqual([
      ["local", "local"],
      ["openai", "openai"],
      ["ollama", "openai_compatible"],
      ["gemini", "openai_compatible"],
      ["voyage", "openai_compatible"],
      ["openrouter", "openai_compatible"],
      ["custom", "openai_compatible"]
    ]);
    expect(presetById("local").models[0]?.id).toBe("Xenova/paraphrase-multilingual-MiniLM-L12-v2");
    expect(presetById("ollama").baseUrl).toBe("http://127.0.0.1:11434/v1");
    expect(presetById("gemini").baseUrl).toBe("https://generativelanguage.googleapis.com/v1beta/openai/");
    expect(presetById("voyage").baseUrl).toBe("https://api.voyageai.com/v1");
    expect(presetById("openrouter").baseUrl).toBe("https://openrouter.ai/api/v1");
    expect(presetById("ollama").note).toContain("host.docker.internal:11434");
    for (const preset of EMBEDDING_PRESETS) {
      for (const model of preset.models) expect(model.hint, model.id).toMatch(/384d/);
    }
  });

  it("recognizes the preset behind a saved endpoint", () => {
    expect(presetFor("local", null)).toBe("local");
    expect(presetFor("openai", "https://stale.example.com/v1")).toBe("openai");
    expect(presetFor("openai_compatible", "http://127.0.0.1:11434/v1/")).toBe("ollama");
    expect(presetFor("openai_compatible", "http://host.docker.internal:11434/v1")).toBe("ollama");
    expect(presetFor("openai_compatible", "https://generativelanguage.googleapis.com/v1beta/openai")).toBe("gemini");
    expect(presetFor("openai_compatible", "https://api.voyageai.com/v1")).toBe("voyage");
    expect(presetFor("openai_compatible", "https://openrouter.ai/api/v1")).toBe("openrouter");
    expect(presetFor("openai_compatible", "https://embeddings.example.com/v1")).toBe("custom");
    expect(presetFor("openai_compatible", null)).toBe("custom");
    expect(presetFor("openai_compatible", "not a url")).toBe("custom");
  });

  it("explains how a model reaches 384 dimensions", () => {
    expect(compatibilityHint(presetById("ollama"), "all-minilm")).toBe("384d native");
    expect(compatibilityHint(presetById("ollama"), "nomic-embed-text")).toBe("MRL → 384d");
    expect(compatibilityHint(presetById("ollama"), "snowflake-arctic-embed2")).toBe("MRL → 384d · multilingual");
    expect(compatibilityHint(presetById("voyage"), "voyage-4-lite")).toBe("MRL → 384d");
    expect(compatibilityHint(presetById("custom"), "mxbai-embed-large:latest")).toBe("MRL → 384d");
    expect(compatibilityHint(presetById("custom"), "bge-m3")).toBeNull();
    expect(compatibilityHint(presetById("custom"), "voyage-3-lite")).toBeNull();
    expect(compatibilityHint(presetById("custom"), "all-mpnet-base-v2")).toBeNull();
    expect(compatibilityHint(presetById("custom"), "  ")).toBeNull();
  });

  it("checks local model ids the way the server does", () => {
    expect(isValidLocalModelId("Xenova/all-MiniLM-L6-v2")).toBe(true);
    expect(isValidLocalModelId("Xenova/../x")).toBe(false);
    expect(isValidLocalModelId("https://huggingface.co/Xenova/x")).toBe(false);
    expect(isValidLocalModelId("no-org")).toBe(false);
  });
});

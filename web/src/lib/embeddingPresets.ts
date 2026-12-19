import type { EmbeddingProvider } from "../api/types";

/**
 * Settings → Search offers providers as presets: each one fills in the
 * provider, base URL and a model the server knows how to fit to its
 * 384-dimension vectors. Everything still goes through the same three server
 * providers; a preset is only a starting point.
 */

export type EmbeddingPresetId = "local" | "openai" | "ollama" | "gemini" | "voyage" | "openrouter" | "custom";

export interface EmbeddingModelOption {
  id: string;
  hint: string;
}

export interface EmbeddingPreset {
  id: EmbeddingPresetId;
  label: string;
  provider: EmbeddingProvider;
  baseUrl: string | null;
  models: EmbeddingModelOption[];
  /** Whether the endpoint works without a key (it may still accept one). */
  keyOptional: boolean;
  note?: string;
}

export const VECTOR_DIMENSIONS = 384;
const NATIVE = `${VECTOR_DIMENSIONS}d native`;
const MRL = `MRL → ${VECTOR_DIMENSIONS}d`;

export const EMBEDDING_PRESETS: EmbeddingPreset[] = [
  {
    id: "local",
    label: "Built-in Local (ONNX · no API key)",
    provider: "local",
    baseUrl: null,
    models: [
      { id: "Xenova/paraphrase-multilingual-MiniLM-L12-v2", hint: `${NATIVE} · 50+ languages` },
      { id: "Xenova/all-MiniLM-L6-v2", hint: `${NATIVE} · English, smallest` },
      { id: "Xenova/bge-small-en-v1.5", hint: `${NATIVE} · English` }
    ],
    keyOptional: true,
    note: "Runs inside the botnote server. On first use, installs the ONNX runtime and downloads the model (about 120 MB) into the cache directory; nothing else leaves the server."
  },
  {
    id: "openai",
    label: "OpenAI",
    provider: "openai",
    baseUrl: null,
    models: [
      { id: "text-embedding-3-small", hint: MRL },
      { id: "text-embedding-3-large", hint: MRL }
    ],
    keyOptional: false
  },
  {
    id: "ollama",
    label: "Ollama (Local)",
    provider: "openai_compatible",
    baseUrl: "http://127.0.0.1:11434/v1",
    models: [
      { id: "all-minilm", hint: NATIVE },
      { id: "nomic-embed-text", hint: MRL },
      { id: "qwen3-embedding:0.6b", hint: MRL },
      { id: "snowflake-arctic-embed2", hint: `${MRL} · multilingual` }
    ],
    keyOptional: true,
    note: "A loopback or private address needs BOTNOTE_ALLOW_PRIVATE_EMBEDDING_URL=1 on the server. From the Docker image, use http://host.docker.internal:11434/v1."
  },
  {
    id: "gemini",
    label: "Google Gemini",
    provider: "openai_compatible",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai/",
    models: [{ id: "gemini-embedding-001", hint: MRL }],
    keyOptional: false
  },
  {
    id: "voyage",
    label: "Voyage AI",
    provider: "openai_compatible",
    baseUrl: "https://api.voyageai.com/v1",
    models: [
      { id: "voyage-4-lite", hint: MRL },
      { id: "voyage-3.5-lite", hint: MRL },
      { id: "voyage-3.5", hint: MRL }
    ],
    keyOptional: false
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    provider: "openai_compatible",
    baseUrl: "https://openrouter.ai/api/v1",
    models: [
      { id: "openai/text-embedding-3-small", hint: MRL },
      { id: "google/gemini-embedding-001", hint: MRL },
      { id: "qwen/qwen3-embedding-8b", hint: MRL }
    ],
    keyOptional: false
  },
  {
    id: "custom",
    label: "Custom (OpenAI-compatible)",
    provider: "openai_compatible",
    baseUrl: null,
    models: [],
    keyOptional: true,
    note: "Any endpoint that serves POST /embeddings in OpenAI's format: vLLM, TEI, LM Studio, LiteLLM."
  }
];

export function presetById(id: EmbeddingPresetId): EmbeddingPreset {
  return EMBEDDING_PRESETS.find((preset) => preset.id === id)!;
}

function sameUrl(a: string, b: string): boolean {
  return a.trim().replace(/\/+$/, "").toLowerCase() === b.trim().replace(/\/+$/, "").toLowerCase();
}

/** The preset a saved configuration came from, as far as its endpoint tells. */
export function presetFor(provider: EmbeddingProvider, baseUrl: string | null): EmbeddingPresetId {
  if (provider === "local") return "local";
  if (provider === "openai") return "openai";
  if (!baseUrl) return "custom";
  const exact = EMBEDDING_PRESETS.find((preset) => preset.baseUrl && sameUrl(preset.baseUrl, baseUrl));
  if (exact) return exact.id;
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return "custom";
  }
  const host = url.hostname.toLowerCase();
  if (url.port === "11434") return "ollama";
  if (host === "generativelanguage.googleapis.com") return "gemini";
  if (host === "api.voyageai.com") return "voyage";
  if (host === "openrouter.ai") return "openrouter";
  return "custom";
}

const MATRYOSHKA_FAMILIES = [
  "nomic-embed-text",
  "qwen3-embedding",
  "gemini-embedding",
  "text-embedding-3",
  "voyage-3.5",
  "voyage-3-large",
  "voyage-code-3",
  "voyage-4",
  "snowflake-arctic-embed",
  "mxbai-embed-large",
  "embeddinggemma"
];

/** How a model's output reaches the 384-dimension index, or null when it is not known to. */
export function compatibilityHint(preset: EmbeddingPreset, model: string): string | null {
  const id = model.trim();
  if (!id) return null;
  const listed = preset.models.find((option) => option.id === id);
  if (listed) return listed.hint;
  const lower = id.toLowerCase();
  if (MATRYOSHKA_FAMILIES.some((family) => lower.includes(family))) return MRL;
  return null;
}

/** Hugging Face `org/model`, as the server checks it. */
export const LOCAL_MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function isValidLocalModelId(model: string): boolean {
  return LOCAL_MODEL_ID_PATTERN.test(model) && !model.includes("..");
}

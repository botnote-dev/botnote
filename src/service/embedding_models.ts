import { VECTOR_DIMENSIONS } from "../db/schema.js";

export const DEFAULT_LOCAL_EMBEDDING_MODEL = "Xenova/paraphrase-multilingual-MiniLM-L12-v2";

/**
 * A Hugging Face repo id, `org/model`, and nothing else: the id becomes a path
 * under the model cache and a path on huggingface.co, so no URL, no extra
 * segments and no `..`.
 */
export const LOCAL_MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function isValidLocalModelId(model: string): boolean {
  return LOCAL_MODEL_ID_PATTERN.test(model) && !model.includes("..");
}

export function invalidLocalModelError(model: string): Error {
  const err = new Error(
    `"${model}" is not a Hugging Face model id. Use the form org/model, for example ${DEFAULT_LOCAL_EMBEDDING_MODEL}.`
  ) as Error & { statusCode: number; code: string };
  err.statusCode = 400;
  err.code = "invalid_embedding_model";
  return err;
}

/**
 * Model families trained with Matryoshka representation learning: the first
 * N dimensions of their output are themselves a usable embedding, so a longer
 * vector can be cut to the 384 the database stores.
 */
const MATRYOSHKA_MODELS = [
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

export function supportsMatryoshka(model: string): boolean {
  const id = model.toLowerCase();
  return MATRYOSHKA_MODELS.some((family) => id.includes(family));
}

function normalize(vec: number[]): number[] {
  let sum = 0;
  for (const x of vec) sum += x * x;
  const norm = Math.sqrt(sum);
  if (!Number.isFinite(norm) || norm === 0) {
    throw new Error("embedding provider returned a zero or non-finite vector");
  }
  return vec.map((x) => x / norm);
}

/**
 * The vector the database stores for a model's output: as is at 384
 * dimensions, cut and renormalized for a longer Matryoshka vector, refused
 * otherwise.
 */
export function fitEmbedding(vec: number[] | undefined, model: string): number[] {
  if (!vec) throw new Error("embedding provider returned no embedding");
  if (vec.length === VECTOR_DIMENSIONS) return vec;
  if (vec.length > VECTOR_DIMENSIONS && supportsMatryoshka(model)) {
    return normalize(vec.slice(0, VECTOR_DIMENSIONS));
  }
  throw new Error(
    `embedding model "${model}" returned ${vec.length} dimensions; expected ${VECTOR_DIMENSIONS}. ` +
      `botnote stores ${VECTOR_DIMENSIONS}-dimension vectors: pick a model that outputs ${VECTOR_DIMENSIONS} ` +
      `natively (all-minilm, ${DEFAULT_LOCAL_EMBEDDING_MODEL}) or a Matryoshka model that can be shortened ` +
      `(text-embedding-3-*, nomic-embed-text, gemini-embedding-001, qwen3-embedding, snowflake-arctic-embed2, voyage-4-lite, voyage-3.5)`
  );
}

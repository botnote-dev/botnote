import { accessSync, constants, mkdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The built-in embedder: an ONNX sentence-embedding model run in-process by
 * `@huggingface/transformers`, downloaded from Hugging Face on first use and
 * cached on disk. The library (and onnxruntime with it) is imported only when
 * a workspace picks the `local` provider, so nobody else pays its start-up
 * time or memory.
 */

export type LocalModelState = "idle" | "loading" | "ready" | "failed";

export interface LocalEmbedder {
  readonly model: string;
  state(): LocalModelState;
  /** Download (first time) and load the model. Concurrent callers share one attempt. */
  load(): Promise<void>;
  /** Unit-length mean-pooled embeddings, one per text, in input order. Waits for `load`. */
  embed(texts: string[], signal?: AbortSignal): Promise<number[][]>;
  dispose(): Promise<void>;
}

export type LocalEmbedderFactory = (model: string) => LocalEmbedder;

/** Texts per ONNX run: small enough that a search waiting on the same session gets a turn between runs. */
const LOCAL_CHUNK = 16;

function writableDir(dir: string): boolean {
  try {
    mkdirSync(dir, { recursive: true });
    accessSync(dir, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Where downloaded models live: BOTNOTE_MODEL_CACHE_DIR, else the user's cache
 * directory, else the container's app directory when HOME is not writable.
 */
export function resolveModelCacheDir(
  env: NodeJS.ProcessEnv = process.env,
  isWritable: (dir: string) => boolean = writableDir
): string {
  const configured = env.BOTNOTE_MODEL_CACHE_DIR?.trim();
  if (configured) return configured;
  const candidates = [join(homedir(), ".cache", "botnote", "models"), "/app/.cache/models"];
  for (const dir of candidates) {
    if (isWritable(dir)) return dir;
  }
  return join(tmpdir(), "botnote-models");
}

export interface Tensor {
  tolist(): unknown;
  dispose?: () => void;
}
export type Extractor = ((texts: string[], opts: { pooling: "mean"; normalize: boolean }) => Promise<Tensor>) & {
  dispose?: () => Promise<void>;
};
/** Builds a feature-extraction pipeline; `dtype` is omitted for the model's default precision. */
export type PipelineLoader = (model: string, options: { dtype?: string }) => Promise<Extractor>;

async function transformersPipeline(cacheDir: string): Promise<PipelineLoader> {
  const { env, pipeline } = await import("@huggingface/transformers");
  env.cacheDir = cacheDir;
  // Only the Hugging Face hub and the cache: a model id never names a local path.
  env.allowLocalModels = false;
  const create = pipeline as unknown as (
    task: "feature-extraction",
    model: string,
    options: { dtype?: string }
  ) => Promise<Extractor>;
  return (model, options) => create("feature-extraction", model, options);
}

export function createTransformersEmbedder(
  model: string,
  opts: { cacheDir?: string; log?: (msg: string) => void; pipeline?: PipelineLoader } = {}
): LocalEmbedder {
  const log = opts.log ?? (() => undefined);
  let state: LocalModelState = "idle";
  let loading: Promise<Extractor> | null = null;
  // One ONNX run at a time; a search queues behind at most one chunk.
  let runs: Promise<unknown> = Promise.resolve();

  const init = async (): Promise<Extractor> => {
    const create = opts.pipeline ?? (await transformersPipeline(opts.cacheDir ?? resolveModelCacheDir()));
    try {
      return await create(model, { dtype: "q8" });
    } catch (err) {
      log(
        `local model ${model}: 8-bit weights did not load (${err instanceof Error ? err.message : String(err)}); trying its default precision`
      );
      return create(model, {});
    }
  };

  const ensure = (): Promise<Extractor> => {
    if (!loading) {
      state = "loading";
      const started = Date.now();
      loading = init().then(
        (extractor) => {
          state = "ready";
          log(`local model ${model} ready in ${Date.now() - started}ms`);
          return extractor;
        },
        (err: unknown) => {
          state = "failed";
          // Let the next call try the download again.
          loading = null;
          throw err;
        }
      );
    }
    return loading;
  };

  const abortedError = (signal: AbortSignal): Error =>
    signal.reason instanceof Error ? signal.reason : new Error("embedding request aborted");

  const waitWithSignal = <T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> => {
    if (!signal) return promise;
    if (signal.aborted) return Promise.reject(abortedError(signal));
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(abortedError(signal));
      signal.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (value) => {
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (err) => {
          signal.removeEventListener("abort", onAbort);
          reject(err);
        }
      );
    });
  };

  const runChunk = (extractor: Extractor, chunk: string[], signal?: AbortSignal): Promise<number[][]> => {
    const run = runs.then(async () => {
      if (signal?.aborted) throw abortedError(signal);
      const output = await extractor(chunk, { pooling: "mean", normalize: true });
      try {
        return output.tolist() as number[][];
      } finally {
        output.dispose?.();
      }
    });
    runs = run.catch(() => undefined);
    return waitWithSignal(run, signal);
  };

  return {
    model,
    state: () => state,
    load: async () => {
      await ensure();
    },
    embed: async (texts, signal) => {
      const extractor = await waitWithSignal(ensure(), signal);
      const out: number[][] = [];
      for (let i = 0; i < texts.length; i += LOCAL_CHUNK) {
        if (signal?.aborted) throw abortedError(signal);
        out.push(...(await runChunk(extractor, texts.slice(i, i + LOCAL_CHUNK), signal)));
      }
      return out;
    },
    dispose: async () => {
      const pending = loading;
      loading = null;
      state = "idle";
      if (!pending) return;
      const extractor = await pending.catch(() => null);
      await runs;
      await extractor?.dispose?.();
    }
  };
}

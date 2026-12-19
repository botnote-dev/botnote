import { spawn } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * The built-in embedder: an ONNX sentence-embedding model run in-process by
 * `@huggingface/transformers`, downloaded from Hugging Face on first use and
 * cached on disk.
 *
 * The runtime package itself is NOT in botnote-server's dependencies: most
 * installs use BM25, OpenAI, Ollama, or another HTTP provider and should not
 * carry ~460 MB of ONNX/sharp binaries or their native-library advisories.
 * Instead, when a workspace selects the `local` provider, we load a
 * pre-installed copy if present, else install the pinned version once into
 * `<cacheDir>/runtime` with `--ignore-scripts` and prune unused platform
 * binaries.
 */

export const LOCAL_RUNTIME_PACKAGE = "@huggingface/transformers";
export const LOCAL_RUNTIME_VERSION = "4.3.2";
const RUNTIME_MARKER = ".botnote-runtime.json";
const RUNTIME_INSTALL_TIMEOUT_MS = 5 * 60 * 1000;
const STDERR_MAX_BYTES = 4096;

export type LocalModelState = "idle" | "installing" | "loading" | "ready" | "failed";

export interface LocalEmbedder {
  readonly model: string;
  state(): LocalModelState;
  /** Install runtime if needed, download (first time) and load the model. Concurrent callers share one attempt. */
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
 * Where downloaded models and the on-demand ONNX runtime live:
 * BOTNOTE_MODEL_CACHE_DIR, else the user's cache directory, else the
 * container's app directory when HOME is not writable.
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

export interface TransformersModule {
  env: { cacheDir: string; allowLocalModels: boolean };
  pipeline: (
    task: "feature-extraction",
    model: string,
    options: { dtype?: string }
  ) => Promise<Extractor>;
}

export type RuntimeInstaller = (runtimeDir: string, spec: string) => Promise<void>;

export interface RuntimeLoaderDeps {
  importPreinstalled?: () => Promise<TransformersModule>;
  importFromDir?: (runtimeDir: string) => Promise<TransformersModule>;
  installer?: RuntimeInstaller;
}

/**
 * Remove browser WASM bundles (`onnxruntime-web`, ~139 MB) and binaries for
 * other OS/architectures inside `onnxruntime-node` (~240 MB) from the cached
 * runtime directory. Best-effort: never fails an otherwise successful install.
 */
export function pruneRuntimeDir(
  runtimeDir: string,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): void {
  try {
    const nm = join(runtimeDir, "node_modules");
    rmSync(join(nm, "onnxruntime-web"), { recursive: true, force: true });
    const binRoot = join(nm, "onnxruntime-node", "bin", "napi-v6");
    if (!existsSync(binRoot)) return;
    for (const osDir of readdirSync(binRoot)) {
      const osPath = join(binRoot, osDir);
      if (osDir !== platform) {
        rmSync(osPath, { recursive: true, force: true });
        continue;
      }
      for (const archDir of readdirSync(osPath)) {
        if (archDir !== arch) {
          rmSync(join(osPath, archDir), { recursive: true, force: true });
        }
      }
    }
  } catch {
    // Pruning only saves disk space; leave the working install alone on any FS error.
  }
}

function hasValidRuntimeMarker(runtimeDir: string): boolean {
  try {
    const raw = readFileSync(join(runtimeDir, RUNTIME_MARKER), "utf8");
    const parsed = JSON.parse(raw) as { package?: string; version?: string };
    return parsed.package === LOCAL_RUNTIME_PACKAGE && parsed.version === LOCAL_RUNTIME_VERSION;
  } catch {
    return false;
  }
}

function writeRuntimeMarker(runtimeDir: string): void {
  mkdirSync(runtimeDir, { recursive: true });
  writeFileSync(
    join(runtimeDir, RUNTIME_MARKER),
    JSON.stringify({ package: LOCAL_RUNTIME_PACKAGE, version: LOCAL_RUNTIME_VERSION })
  );
}

/**
 * Install the pinned ONNX runtime package into an isolated prefix with
 * `--ignore-scripts` (both `onnxruntime-node` and `sharp` ship prebuilt
 * platform binaries) and a local npm cache inside the prefix so a read-only
 * `$HOME` never blocks installation.
 */
export async function installLocalRuntime(runtimeDir: string, spec: string): Promise<void> {
  mkdirSync(runtimeDir, { recursive: true });
  const npmCache = join(runtimeDir, ".npm-cache");
  const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
  const args = [
    "install",
    "--prefix",
    runtimeDir,
    "--no-save",
    "--no-audit",
    "--no-fund",
    "--ignore-scripts",
    "--omit=dev",
    "--cache",
    npmCache,
    spec
  ];

  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(npmBin, args, {
        stdio: ["ignore", "ignore", "pipe"],
        shell: process.platform === "win32",
        env: { ...process.env, npm_config_cache: npmCache, npm_config_update_notifier: "false" }
      });
      let stderr = "";
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
      }, RUNTIME_INSTALL_TIMEOUT_MS);
      child.stderr.on("data", (chunk: Buffer) => {
        stderr = (stderr + chunk.toString("utf8")).slice(-STDERR_MAX_BYTES);
      });
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(
          new Error(
            `failed to launch npm to install ${spec}: ${err.message}. ` +
              `Install ${spec} manually or verify npm is on PATH.`
          )
        );
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (timedOut) {
          reject(new Error(`installing ${spec} timed out after ${RUNTIME_INSTALL_TIMEOUT_MS}ms`));
          return;
        }
        if (code !== 0) {
          const detail = stderr.trim().split("\n").slice(-4).join(" | ");
          reject(
            new Error(
              `npm failed to install ${spec} (exit ${code})${detail ? `: ${detail}` : ""}. ` +
                `Ensure npm registry access or pre-install ${spec}.`
            )
          );
          return;
        }
        resolve();
      });
    });
    pruneRuntimeDir(runtimeDir);
    writeRuntimeMarker(runtimeDir);
  } finally {
    rmSync(npmCache, { recursive: true, force: true });
  }
}

async function defaultImportPreinstalled(): Promise<TransformersModule> {
  // Dynamic specifier keeps @huggingface/transformers out of root package dependencies and tsc.
  const pkg = LOCAL_RUNTIME_PACKAGE;
  return (await import(pkg)) as unknown as TransformersModule;
}

async function defaultImportFromDir(runtimeDir: string): Promise<TransformersModule> {
  const pkgJson = join(runtimeDir, "node_modules", "@huggingface", "transformers", "package.json");
  if (!existsSync(pkgJson)) {
    throw new Error(`${LOCAL_RUNTIME_PACKAGE} is not installed in ${runtimeDir}`);
  }
  const req = createRequire(join(runtimeDir, "package.json"));
  const entry = req.resolve(LOCAL_RUNTIME_PACKAGE);
  return (await import(pathToFileURL(entry).href)) as unknown as TransformersModule;
}

/** Single-flight deduplication per runtime directory so concurrent loads never race `npm install`. */
const activeInstalls = new Map<string, Promise<void>>();

export async function ensureTransformersModule(
  cacheDir: string,
  opts: {
    log?: (msg: string) => void;
    onInstalling?: () => void;
    deps?: RuntimeLoaderDeps;
  } = {}
): Promise<TransformersModule> {
  const log = opts.log ?? (() => undefined);
  const importPreinstalled = opts.deps?.importPreinstalled ?? defaultImportPreinstalled;
  const importFromDir = opts.deps?.importFromDir ?? defaultImportFromDir;
  const installer = opts.deps?.installer ?? installLocalRuntime;

  // 1. Pre-installed copy (e.g. air-gapped image or manual install).
  try {
    return await importPreinstalled();
  } catch {
    // Fall through to cached runtime directory.
  }

  const runtimeDir = join(cacheDir, "runtime");

  // 2. Previously installed cached runtime matching the pinned version.
  if (hasValidRuntimeMarker(runtimeDir)) {
    try {
      return await importFromDir(runtimeDir);
    } catch (err) {
      log(
        `cached local runtime in ${runtimeDir} could not be loaded (${err instanceof Error ? err.message : String(err)}); reinstalling`
      );
    }
  }

  // 3. On-demand install into `<cacheDir>/runtime`.
  opts.onInstalling?.();
  let install = activeInstalls.get(runtimeDir);
  if (!install) {
    const spec = `${LOCAL_RUNTIME_PACKAGE}@${LOCAL_RUNTIME_VERSION}`;
    log(`installing local embedding runtime ${spec} into ${runtimeDir}`);
    const started = Date.now();
    install = installer(runtimeDir, spec)
      .then(() => {
        if (opts.deps?.installer) writeRuntimeMarker(runtimeDir);
        log(`local embedding runtime ${spec} ready in ${Date.now() - started}ms`);
      })
      .finally(() => {
        activeInstalls.delete(runtimeDir);
      });
    activeInstalls.set(runtimeDir, install);
  }
  await install;
  return importFromDir(runtimeDir);
}

async function transformersPipeline(
  cacheDir: string,
  opts: { log?: (msg: string) => void; onInstalling?: () => void; runtime?: RuntimeLoaderDeps }
): Promise<PipelineLoader> {
  const { env, pipeline } = await ensureTransformersModule(cacheDir, {
    log: opts.log,
    onInstalling: opts.onInstalling,
    deps: opts.runtime
  });
  env.cacheDir = cacheDir;
  // Only the Hugging Face hub and the cache: a model id never names a local path.
  env.allowLocalModels = false;
  return (model, options) => pipeline("feature-extraction", model, options);
}

export function createTransformersEmbedder(
  model: string,
  opts: {
    cacheDir?: string;
    log?: (msg: string) => void;
    pipeline?: PipelineLoader;
    runtime?: RuntimeLoaderDeps;
  } = {}
): LocalEmbedder {
  const log = opts.log ?? (() => undefined);
  let state: LocalModelState = "idle";
  let loading: Promise<Extractor> | null = null;
  // One ONNX run at a time; a search queues behind at most one chunk.
  let runs: Promise<unknown> = Promise.resolve();

  const init = async (): Promise<Extractor> => {
    const create =
      opts.pipeline ??
      (await transformersPipeline(opts.cacheDir ?? resolveModelCacheDir(), {
        log,
        onInstalling: () => {
          state = "installing";
        },
        runtime: opts.runtime
      }));
    state = "loading";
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
          // Let the next call try the install/download again.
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

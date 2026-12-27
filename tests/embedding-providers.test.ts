import { sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AuthConfig } from "../src/rest/auth.js";
import { buildServer } from "../src/rest/server.js";
import { EmbeddingService } from "../src/service/embedding.js";
import {
  createTransformersEmbedder,
  ensureTransformersModule,
  LOCAL_RUNTIME_PACKAGE,
  LOCAL_RUNTIME_VERSION,
  pruneRuntimeDir,
  resolveModelCacheDir,
  type Extractor,
  type LocalEmbedder,
  type LocalModelState,
  type TransformersModule
} from "../src/service/embedding_local.js";
import {
  DEFAULT_LOCAL_EMBEDDING_MODEL,
  fitEmbedding,
  isValidLocalModelId,
  supportsMatryoshka
} from "../src/service/embedding_models.js";
import {
  clearEmbeddings,
  getEmbeddingSettings,
  updateEmbeddingSettings
} from "../src/service/embedding_settings.js";
import type { EmbeddingUrlPolicy } from "../src/service/embedding_url.js";
import { get, setBodyVec, write } from "../src/service/entities.js";
import { DEFAULT_SCOPE as S } from "../src/service/scope.js";
import { createTestDb, ensureOwner } from "./test_db.js";

/**
 * BOT-324: the built-in local model, keyless OpenAI-compatible endpoints,
 * fitting other sizes to the 384-dimension column, and rebuilding the index.
 */

const { db, pool } = createTestDb();

const strict: EmbeddingUrlPolicy = { allowPrivate: false, resolve: async () => ["93.184.216.34"] };
const open: AuthConfig = { required: false, trustLocalhost: true, trustedProxies: ["loopback"] };

const servers: Server[] = [];
const apps: FastifyInstance[] = [];

function constant(value: number, dims = 384): number[] {
  return new Array(dims).fill(value);
}

function norm(vec: number[]): number {
  return Math.sqrt(vec.reduce((sum, x) => sum + x * x, 0));
}

type Handler = (req: IncomingMessage, res: ServerResponse, body: string) => void;

async function provider(handler: Handler): Promise<{ url: string; port: number; bodies: Array<Record<string, unknown>> }> {
  const bodies: Array<Record<string, unknown>> = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      bodies.push(JSON.parse(body || "{}") as Record<string, unknown>);
      handler(req, res, body);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/v1`, port, bodies };
}

/** Answers with `vector` for every input, as JSON floats or the base64 the OpenAI client asks for. */
function vectors(vector: number[]): Handler {
  return (_req, res, body) => {
    const { input, encoding_format } = JSON.parse(body) as { input: string[]; encoding_format?: string };
    const embedding =
      encoding_format === "base64" ? Buffer.from(new Float32Array(vector).buffer).toString("base64") : vector;
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        object: "list",
        model: "test",
        data: input.map((_, index) => ({ object: "embedding", index, embedding })),
        usage: { prompt_tokens: 1, total_tokens: 1 }
      })
    );
  };
}

async function storeSettings(row: { provider: string; model: string; baseUrl?: string | null; apiKey?: string | null }) {
  await getEmbeddingSettings(S, db);
  await db.execute(sql`
    UPDATE embedding_settings
    SET enabled = true, provider = ${row.provider}, model = ${row.model},
        base_url = ${row.baseUrl ?? null}, api_key = ${row.apiKey ?? null}
    WHERE id = 'default'
  `);
}

function note(title: string, body = "body") {
  return write(S, db, { kind: "note", title, body, tags: [], status: "open", actorKind: "human", metadata: {} });
}

/** A stand-in for the built-in model: no download, no ONNX. */
function fakeLocal(opts: { vector?: (model: string) => number[]; gate?: Promise<void>; embedGate?: () => Promise<void> } = {}) {
  const created: string[] = [];
  const loads: string[] = [];
  const embedded: string[][] = [];
  const factory = (model: string): LocalEmbedder => {
    created.push(model);
    let state: LocalModelState = "idle";
    let loading: Promise<void> | null = null;
    const load = () => {
      if (!loading) {
        state = "loading";
        loads.push(model);
        loading = (opts.gate ?? Promise.resolve()).then(() => {
          state = "ready";
        });
      }
      return loading;
    };
    return {
      model,
      state: () => state,
      load,
      embed: async (texts) => {
        await load();
        await opts.embedGate?.();
        embedded.push(texts);
        return texts.map(() => (opts.vector ? opts.vector(model) : constant(1 / Math.sqrt(384))));
      },
      dispose: async () => undefined
    };
  };
  return { factory, created, loads, embedded };
}

beforeEach(async () => {
  await db.execute(sql`
    TRUNCATE users, tokens, sessions, recurrence_exceptions, recurrence_rules, entities, edges, projects, embedding_settings
    RESTART IDENTITY CASCADE
  `);
});

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        })
    )
  );
});

afterAll(async () => {
  await pool.end();
});

describe("local model ids", () => {
  it("accepts Hugging Face org/model ids and nothing that could be a path or URL", () => {
    for (const id of [
      DEFAULT_LOCAL_EMBEDDING_MODEL,
      "Xenova/all-MiniLM-L6-v2",
      "Xenova/bge-small-en-v1.5",
      "a/b",
      "nomic-ai/nomic-embed-text-v1.5"
    ]) {
      expect(isValidLocalModelId(id), id).toBe(true);
    }
    for (const id of [
      "all-MiniLM-L6-v2",
      "Xenova/../../etc/passwd",
      "Xenova/..",
      "../Xenova/model",
      "Xenova/a..b",
      "/abs/path",
      "Xenova/model/extra",
      "https://huggingface.co/Xenova/all-MiniLM-L6-v2",
      "Xenova/model?x=1",
      "Xenova/mo del",
      ".hidden/model",
      "Xenova/-model",
      `${"a".repeat(65)}/model`,
      ""
    ]) {
      expect(isValidLocalModelId(id), id).toBe(false);
    }
  });

  it("refuses to save an invalid local model id, and picks each provider's default on a switch", async () => {
    await expect(
      updateEmbeddingSettings(S, db, { provider: "local", model: "../../etc/passwd" }, strict)
    ).rejects.toMatchObject({ statusCode: 400, code: "invalid_embedding_model" });
    expect((await getEmbeddingSettings(S, db)).provider).toBe("openai");

    // From OpenAI's model to the built-in one without naming a model.
    const local = await updateEmbeddingSettings(S, db, { provider: "local" }, strict);
    expect(local).toMatchObject({ provider: "local", model: DEFAULT_LOCAL_EMBEDDING_MODEL });

    const chosen = await updateEmbeddingSettings(S, db, { model: "Xenova/all-MiniLM-L6-v2" }, strict);
    expect(chosen.model).toBe("Xenova/all-MiniLM-L6-v2");
    await expect(updateEmbeddingSettings(S, db, { model: "not-a-repo-id" }, strict)).rejects.toMatchObject({
      statusCode: 400
    });

    const back = await updateEmbeddingSettings(S, db, { provider: "openai" }, strict);
    expect(back.model).toBe("text-embedding-3-small");
  });

  it("turns embeddings off for an invalid id stored by other means, without loading anything", async () => {
    await storeSettings({ provider: "local", model: "https://evil.example.com/model" });
    const fake = fakeLocal();
    const svc = new EmbeddingService(db, { localEmbedder: fake.factory });
    expect(await svc.reloadConfig()).toMatchObject({ enabled: false, reason: "invalid_model" });
    expect(fake.created).toEqual([]);
  });
});

describe("local provider", () => {
  it("embeds in-process, never with an API key, and stores 384-dimension vectors", async () => {
    await updateEmbeddingSettings(S, db, { provider: "local", apiKey: "sk-should-not-be-used" }, strict);
    const fake = fakeLocal();
    const svc = new EmbeddingService(db, { apiKey: "sk-from-environment", localEmbedder: fake.factory });
    const status = await svc.reloadConfig();
    expect(status).toMatchObject({
      enabled: true,
      reason: "ready",
      provider: "local",
      model: DEFAULT_LOCAL_EMBEDDING_MODEL,
      baseUrl: null,
      apiKeyConfigured: false,
      apiKeySource: null,
      apiKeyPreview: null
    });
    // The download starts with the config, not with the first search.
    expect(fake.loads).toEqual([DEFAULT_LOCAL_EMBEDDING_MODEL]);
    await expect.poll(() => svc.runtimeStatus().modelStatus).toBe("ready");

    const e = await note("Local", "embedded without a network call");
    svc.enqueue(e.id, "Local\nembedded without a network call");
    await svc.drain(5000);
    expect((await get(S, db, e.id))?.bodyVec?.length).toBe(384);
    expect((await svc.embedQuery("query"))?.length).toBe(384);
  });

  it("keeps the loaded model across a reload that does not change it, and swaps it when the model changes", async () => {
    await updateEmbeddingSettings(S, db, { provider: "local" }, strict);
    const fake = fakeLocal();
    const svc = new EmbeddingService(db, { localEmbedder: fake.factory });
    await svc.reloadConfig();
    await svc.reloadConfig();
    expect(fake.created).toEqual([DEFAULT_LOCAL_EMBEDDING_MODEL]);

    await updateEmbeddingSettings(S, db, { model: "Xenova/all-MiniLM-L6-v2" }, strict);
    await svc.reloadConfig();
    expect(fake.created).toEqual([DEFAULT_LOCAL_EMBEDDING_MODEL, "Xenova/all-MiniLM-L6-v2"]);
  });

  it("answers a search from BM25 while the model downloads, without cancelling the download", async () => {
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => (finish = resolve));
    await updateEmbeddingSettings(S, db, { provider: "local" }, strict);
    const fake = fakeLocal({ gate });
    const svc = new EmbeddingService(db, { localEmbedder: fake.factory, queryTimeoutMs: 50 });
    await svc.reloadConfig();
    expect(svc.runtimeStatus().modelStatus).toBe("loading");

    expect(await svc.embedQuery("first search")).toBeNull();
    expect(await svc.embedQuery("second search")).toBeNull();
    expect(fake.loads.length).toBe(1);
    expect(svc.runtimeStatus().modelStatus).toBe("loading");

    finish();
    await expect.poll(() => svc.runtimeStatus().modelStatus).toBe("ready");
    expect((await svc.embedQuery("after the download"))?.length).toBe(384);
    expect(fake.loads.length).toBe(1);
  });

  it("lets the worker wait out the first download instead of timing batches out", async () => {
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => (finish = resolve));
    await updateEmbeddingSettings(S, db, { provider: "local" }, strict);
    const fake = fakeLocal({ gate });
    const svc = new EmbeddingService(db, { localEmbedder: fake.factory, localBatchTimeoutMs: 30 });
    await svc.reloadConfig();
    const e = await note("Waits", "for the model");
    expect((await svc.enqueueMissing()).enqueued).toBe(1);
    await new Promise((r) => setTimeout(r, 150));
    finish();
    await svc.drain(5000);
    expect((await get(S, db, e.id))?.bodyVec?.length).toBe(384);
  });

  it("throws away a batch embedded with a model the settings have since replaced", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const OLD = constant(1 / Math.sqrt(384));
    const NEW = constant(-1 / Math.sqrt(384));
    await updateEmbeddingSettings(S, db, { provider: "local" }, strict);
    let entered = 0;
    const fake = fakeLocal({
      vector: (model) => (model === DEFAULT_LOCAL_EMBEDDING_MODEL ? OLD : NEW),
      embedGate: () => (entered++ === 0 ? held : Promise.resolve())
    });
    const svc = new EmbeddingService(db, { localEmbedder: fake.factory });
    await svc.reloadConfig();
    const rows = [await note("one"), await note("two")];
    expect((await svc.enqueueMissing()).enqueued).toBe(2);
    // The first batch is with the old model when the settings change.
    await expect.poll(() => entered).toBe(1);

    await updateEmbeddingSettings(S, db, { model: "Xenova/all-MiniLM-L6-v2" }, strict);
    await svc.reloadConfig();
    release();
    await svc.drain(5000);

    for (const row of rows) {
      expect((await get(S, db, row.id))?.bodyVec?.[0]).toBeCloseTo(NEW[0]!, 5);
    }
  });
});

describe("the transformers.js embedder", () => {
  function extractor(dims: number, calls: string[][]): Extractor {
    return Object.assign(
      async (texts: string[]) => {
        calls.push(texts);
        return { tolist: () => texts.map(() => constant(0.5, dims)) };
      },
      { dispose: async () => undefined }
    );
  }

  it("creates the pipeline once for concurrent callers, and runs large batches in chunks", async () => {
    let creations = 0;
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => (finish = resolve));
    const calls: string[][] = [];
    const embedder = createTransformersEmbedder("Xenova/all-MiniLM-L6-v2", {
      pipeline: async (_model, options) => {
        creations++;
        expect(options).toEqual({ dtype: "q8" });
        await gate;
        return extractor(384, calls);
      }
    });
    expect(embedder.state()).toBe("idle");
    const pending = [embedder.load(), embedder.embed(["a"]), embedder.embed(new Array(40).fill("t"))];
    expect(embedder.state()).toBe("loading");
    finish();
    const [, one, forty] = await Promise.all(pending);
    expect(creations).toBe(1);
    expect(embedder.state()).toBe("ready");
    expect((one as number[][]).length).toBe(1);
    expect((forty as number[][]).length).toBe(40);
    expect(Math.max(...calls.map((c) => c.length))).toBeLessThanOrEqual(16);
  });

  it("falls back to the default precision when 8-bit weights do not load, and retries a failed download", async () => {
    const attempts: Array<{ dtype?: string }> = [];
    let online = false;
    const embedder = createTransformersEmbedder("Xenova/bge-small-en-v1.5", {
      pipeline: async (_model, options) => {
        attempts.push(options);
        if (!online) throw new Error("fetch failed");
        if (options.dtype === "q8") throw new Error("model_quantized.onnx not found");
        return extractor(384, []);
      }
    });
    await expect(embedder.load()).rejects.toThrow("fetch failed");
    expect(embedder.state()).toBe("failed");
    online = true;
    await embedder.load();
    expect(embedder.state()).toBe("ready");
    expect(attempts).toEqual([{ dtype: "q8" }, {}, { dtype: "q8" }, {}]);
    await embedder.dispose();
    expect(embedder.state()).toBe("idle");
  });

  it("aborts waiting queries on signal without cancelling the download or running inference later", async () => {
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => (finish = resolve));
    const calls: string[][] = [];
    const embedder = createTransformersEmbedder("Xenova/all-MiniLM-L6-v2", {
      pipeline: async () => {
        await gate;
        return extractor(384, calls);
      }
    });

    const controller = new AbortController();
    const pending = embedder.embed(["timed out query"], controller.signal);
    controller.abort();
    await expect(pending).rejects.toThrow(/aborted/i);

    // Download continues and completes cleanly; the aborted query never runs ONNX inference.
    finish();
    await embedder.load();
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toEqual([]);
    expect((await embedder.embed(["fresh query"])).length).toBe(1);
    expect(calls).toEqual([["fresh query"]]);
  });

  it("caches models under BOTNOTE_MODEL_CACHE_DIR, else the first writable default", () => {
    expect(resolveModelCacheDir({ BOTNOTE_MODEL_CACHE_DIR: "/data/models" }, () => false)).toBe("/data/models");
    expect(resolveModelCacheDir({}, () => true)).toMatch(/\.cache\/botnote\/models$/);
    expect(resolveModelCacheDir({}, (dir) => dir === "/app/.cache/models")).toBe("/app/.cache/models");
    expect(resolveModelCacheDir({}, () => false)).toMatch(/botnote-models$/);
  });

  it("installs the pinned runtime on demand into the cache dir, deduplicates installs, and reuses the cache", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "botnote-runtime-test-"));
    try {
      const fakeMod: TransformersModule = {
        env: { cacheDir: "", allowLocalModels: true },
        pipeline: async () => extractor(384, [])
      };
      let installs = 0;
      let finishInstall!: () => void;
      const installGate = new Promise<void>((resolve) => (finishInstall = resolve));
      const installedSpecs: string[] = [];

      const runtimeDeps = {
        importPreinstalled: async () => {
          throw new Error("Cannot find package");
        },
        importFromDir: async () => fakeMod,
        installer: async (_dir: string, spec: string) => {
          installs++;
          installedSpecs.push(spec);
          await installGate;
        }
      };

      const embedder = createTransformersEmbedder("Xenova/all-MiniLM-L6-v2", {
        cacheDir,
        runtime: runtimeDeps
      });

      const loadA = embedder.load();
      // Concurrent caller on another embedder sharing the same cacheDir deduplicates the install.
      const loadB = ensureTransformersModule(cacheDir, { deps: runtimeDeps });
      await expect.poll(() => embedder.state()).toBe("installing");
      finishInstall();
      await Promise.all([loadA, loadB]);

      expect(installs).toBe(1);
      expect(installedSpecs).toEqual([`${LOCAL_RUNTIME_PACKAGE}@${LOCAL_RUNTIME_VERSION}`]);
      expect(embedder.state()).toBe("ready");
      expect(fakeMod.env.cacheDir).toBe(cacheDir);
      expect(fakeMod.env.allowLocalModels).toBe(false);

      // Subsequent load against the same cacheDir hits the marker and skips installing.
      let secondInstalling = false;
      await ensureTransformersModule(cacheDir, {
        onInstalling: () => {
          secondInstalling = true;
        },
        deps: runtimeDeps
      });
      expect(secondInstalling).toBe(false);
      expect(installs).toBe(1);

      // Pre-installed runtime wins immediately without touching cacheDir or installer.
      const preinstalled = await ensureTransformersModule(cacheDir, {
        deps: {
          ...runtimeDeps,
          importPreinstalled: async () => fakeMod
        }
      });
      expect(preinstalled).toBe(fakeMod);
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it("prunes onnxruntime-web and other-platform binaries while keeping the active platform", () => {
    const dir = mkdtempSync(join(tmpdir(), "botnote-prune-test-"));
    try {
      const nm = join(dir, "node_modules");
      mkdirSync(join(nm, "onnxruntime-web", "dist"), { recursive: true });
      writeFileSync(join(nm, "onnxruntime-web", "dist", "ort.wasm"), "wasm");
      for (const [os, arch] of [
        ["linux", "x64"],
        ["linux", "arm64"],
        ["darwin", "arm64"],
        ["win32", "x64"]
      ]) {
        const p = join(nm, "onnxruntime-node", "bin", "napi-v6", os!, arch!);
        mkdirSync(p, { recursive: true });
        writeFileSync(join(p, "onnxruntime_binding.node"), "bin");
      }

      pruneRuntimeDir(dir, "linux", "x64");

      expect(existsSync(join(nm, "onnxruntime-web"))).toBe(false);
      expect(existsSync(join(nm, "onnxruntime-node", "bin", "napi-v6", "linux", "x64", "onnxruntime_binding.node"))).toBe(true);
      expect(existsSync(join(nm, "onnxruntime-node", "bin", "napi-v6", "linux", "arm64"))).toBe(false);
      expect(existsSync(join(nm, "onnxruntime-node", "bin", "napi-v6", "darwin"))).toBe(false);
      expect(existsSync(join(nm, "onnxruntime-node", "bin", "napi-v6", "win32"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("fitting vectors to 384 dimensions", () => {
  it("cuts and renormalizes a longer Matryoshka vector, and refuses everything else", () => {
    const long = Array.from({ length: 768 }, (_, i) => (i % 7) - 3);
    const fitted = fitEmbedding(long, "nomic-embed-text");
    expect(fitted.length).toBe(384);
    expect(norm(fitted)).toBeCloseTo(1, 6);
    // Direction is kept: the cut is a scaled prefix.
    expect(fitted[1]! / fitted[0]!).toBeCloseTo(long[1]! / long[0]!, 6);

    const native = constant(0.1);
    expect(fitEmbedding(native, "all-minilm")).toBe(native);

    expect(() => fitEmbedding(constant(0.1, 768), "all-mpnet-base-v2")).toThrow(/expected 384/);
    expect(() => fitEmbedding(constant(0.1, 1024), "bge-m3")).toThrow(/expected 384/);
    expect(() => fitEmbedding(constant(0.1, 512), "voyage-3-lite")).toThrow(/expected 384/);
    expect(() => fitEmbedding(constant(0.1, 256), "text-embedding-3-small")).toThrow(/384-dimension/);
    expect(() => fitEmbedding(undefined, "x")).toThrow(/no embedding/);
    expect(() => fitEmbedding(constant(0, 1024), "voyage-4-lite")).toThrow(/zero/);
  });

  it("knows the Matryoshka families, whatever the prefix or tag", () => {
    for (const model of [
      "nomic-embed-text",
      "nomic-embed-text:latest",
      "qwen3-embedding:0.6b",
      "qwen/qwen3-embedding-8b",
      "gemini-embedding-001",
      "google/gemini-embedding-001",
      "openai/text-embedding-3-small",
      "text-embedding-3-large",
      "voyage-4-lite",
      "voyage-3.5-lite",
      "voyage-3-large",
      "voyage-code-3",
      "snowflake-arctic-embed:l",
      "snowflake-arctic-embed2",
      "mxbai-embed-large"
    ]) {
      expect(supportsMatryoshka(model), model).toBe(true);
    }
    for (const model of ["all-minilm", "bge-m3", "voyage-3-lite", "text-embedding-ada-002", "all-mpnet-base-v2"]) {
      expect(supportsMatryoshka(model), model).toBe(false);
    }
  });

  it("stores a 768-dimension answer from a Matryoshka model as a unit 384-dimension vector", async () => {
    const target = await provider(vectors(Array.from({ length: 768 }, (_, i) => (i < 384 ? 2 : 9))));
    await storeSettings({ provider: "openai_compatible", model: "nomic-embed-text", baseUrl: target.url });
    const svc = new EmbeddingService(db, { allowPrivateUrls: true });
    await svc.reloadConfig();
    const e = await note("mrl");
    svc.enqueue(e.id, "mrl\nbody");
    await svc.drain(5000);
    const stored = (await get(S, db, e.id))?.bodyVec;
    expect(stored?.length).toBe(384);
    expect(norm(stored!)).toBeCloseTo(1, 5);
    expect(target.bodies[0]?.dimensions).toBe(384);
  });

  it("refuses a non-Matryoshka model of the wrong size and says why", async () => {
    const target = await provider(vectors(constant(0.1, 768)));
    await storeSettings({ provider: "openai_compatible", model: "all-mpnet-base-v2", baseUrl: target.url });
    const logs: string[] = [];
    const svc = new EmbeddingService(db, { allowPrivateUrls: true, logger: (m) => logs.push(m) });
    await svc.reloadConfig();
    expect(await svc.embedQuery("hello")).toBeNull();
    expect(logs.join("\n")).toMatch(/returned 768 dimensions; expected 384/);
  });
});

describe("the dimensions parameter", () => {
  it("asks once more without it when an endpoint refuses it, then stops sending it", async () => {
    const target = await provider((req, res, body) => {
      if ("dimensions" in (JSON.parse(body) as object)) {
        res.statusCode = 400;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ error: { message: "unknown field: dimensions" } }));
        return;
      }
      vectors(constant(0.3, 768))(req, res, body);
    });
    await storeSettings({ provider: "openai_compatible", model: "nomic-embed-text", baseUrl: target.url });
    const logs: string[] = [];
    const svc = new EmbeddingService(db, { allowPrivateUrls: true, logger: (m) => logs.push(m) });
    await svc.reloadConfig();

    expect((await svc.embedQuery("first"))?.length).toBe(384);
    expect(target.bodies.map((b) => "dimensions" in b)).toEqual([true, false]);
    expect((await svc.embedQuery("second"))?.length).toBe(384);
    expect(target.bodies.map((b) => "dimensions" in b)).toEqual([true, false, false]);
    expect(logs.join("\n")).toMatch(/refused the dimensions parameter/);
  });

  it("keeps sending it when the refusal had another cause", async () => {
    const target = await provider((_req, res) => {
      res.statusCode = 422;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: { message: "input too long" } }));
    });
    await storeSettings({ provider: "openai_compatible", model: "nomic-embed-text", baseUrl: target.url });
    const svc = new EmbeddingService(db, { allowPrivateUrls: true });
    await svc.reloadConfig();
    expect(await svc.embedQuery("first")).toBeNull();
    expect(await svc.embedQuery("second")).toBeNull();
    expect(target.bodies.map((b) => "dimensions" in b)).toEqual([true, false, true, false]);
  });

  it("sends encoding_format: float to OpenAI-compatible endpoints (Gemini, Ollama), and base64 without dimensions to Voyage AI", async () => {
    const gemini = await provider(vectors(constant(0.2, 384)));
    await storeSettings({
      provider: "openai_compatible",
      model: "gemini-embedding-001",
      baseUrl: gemini.url,
      apiKey: "gm-key"
    });
    const geminiSvc = new EmbeddingService(db, { allowPrivateUrls: true });
    await geminiSvc.reloadConfig();
    expect((await geminiSvc.embedQuery("hello"))?.length).toBe(384);
    expect(gemini.bodies[0]?.encoding_format).toBe("float");
    expect(gemini.bodies[0]?.dimensions).toBe(384);

    const voyage = await provider(vectors(constant(0.2, 1024)));
    await storeSettings({
      provider: "openai_compatible",
      model: "voyage-4-lite",
      baseUrl: `http://api.voyageai.com:${voyage.port}/v1`,
      apiKey: "pa-voyage"
    });
    const voyageSvc = new EmbeddingService(db, { allowPrivateUrls: true, resolveHost: async () => ["127.0.0.1"] });
    await voyageSvc.reloadConfig();
    expect((await voyageSvc.embedQuery("hello"))?.length).toBe(384);
    expect(voyage.bodies.length).toBe(1);
    expect("dimensions" in voyage.bodies[0]!).toBe(false);
    expect(voyage.bodies[0]?.encoding_format).toBe("base64");
  });
});

describe("rebuilding the index", () => {
  it("leaves updated_at alone when only the vector is written or cleared", async () => {
    const e = await note("timestamps");
    const before = (await get(S, db, e.id))!.updatedAt;
    await new Promise((r) => setTimeout(r, 20));
    await setBodyVec(db, e.id, constant(0.05));
    expect((await get(S, db, e.id))!.updatedAt).toEqual(before);
    expect(await clearEmbeddings(S, db)).toBe(1);
    expect((await get(S, db, e.id))!.updatedAt).toEqual(before);
    expect((await get(S, db, e.id))!.bodyVec).toBeNull();

    // A real edit still moves it, with or without a vector change.
    await db.execute(sql`UPDATE entities SET body = 'edited' WHERE id = ${e.id}`);
    expect((await get(S, db, e.id))!.updatedAt.getTime()).toBeGreaterThan(before.getTime());
  });

  it("clears every vector across all entity kinds and embeds them again with the current model", async () => {
    const OLD = constant(1 / Math.sqrt(384));
    const NEW = constant(-1 / Math.sqrt(384));
    let current = OLD;
    const svc = new EmbeddingService(db, { embedBatchFn: async (texts) => texts.map(() => current) });
    const rows = [
      await note("a"),
      await note("b"),
      await write(S, db, {
        kind: "worklog",
        title: null,
        body: "shipped v1",
        tags: [],
        status: "open",
        actorKind: "human",
        metadata: {}
      }),
      await write(S, db, {
        kind: "objective",
        title: "Q1 goal",
        body: "grow adoption",
        tags: [],
        status: "open",
        actorKind: "human",
        metadata: {}
      })
    ];
    await svc.enqueueMissing();
    await svc.drain(5000);
    for (const row of rows) {
      expect((await get(S, db, row.id))?.bodyVec?.[0]).toBeCloseTo(OLD[0]!, 5);
    }

    current = NEW;
    const result = await svc.reindex(S);
    expect(result).toMatchObject({ cleared: 4, enqueued: 4 });
    await svc.drain(5000);
    for (const row of rows) {
      expect((await get(S, db, row.id))?.bodyVec?.[0]).toBeCloseTo(NEW[0]!, 5);
    }
    // Idempotent: a second rebuild clears and queues the same rows again.
    expect(await svc.reindex(S)).toMatchObject({ cleared: 4, enqueued: 4 });
    await svc.drain(5000);
  });

  it("never lets a batch from before the rebuild write its old-model vectors", async () => {
    const OLD = constant(1 / Math.sqrt(384));
    const NEW = constant(-1 / Math.sqrt(384));
    let model: "old" | "new" = "old";
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let calls = 0;
    const svc = new EmbeddingService(db, {
      embedBatchFn: async (texts) => {
        const using = model;
        calls++;
        if (using === "old") await held;
        return texts.map(() => (using === "old" ? OLD : NEW));
      }
    });
    const rows = [await note("one"), await note("two")];
    await svc.enqueueMissing();
    await expect.poll(() => calls).toBe(1);

    model = "new";
    const result = await svc.reindex(S);
    expect(result.cleared).toBe(0);
    expect(result.enqueued).toBe(2);
    release();
    await svc.drain(5000);

    for (const row of rows) {
      expect((await get(S, db, row.id))?.bodyVec?.[0]).toBeCloseTo(NEW[0]!, 5);
    }
    expect(svc.pendingCount()).toBe(0);
  });

  it("is a POST for the owner that answers with the counts and the new settings, and refuses when search is off", async () => {
    const svc = new EmbeddingService(db, { embedBatchFn: async (texts) => texts.map(() => constant(0.05)) });
    await ensureOwner(db);
    const app = await buildServer({ db, embedding: svc, logLevel: "silent", auth: open });
    apps.push(app);
    await app.ready();
    const e = await note("indexed");
    await svc.enqueueMissing();
    await svc.drain(5000);

    const res = await app.inject({ method: "POST", url: "/v1/settings/embedding/reindex", payload: {} });
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json() as {
      cleared: number;
      enqueued: number;
      pendingCount: number;
      settings: { totalCount: number; dimensions: number };
    };
    expect(body).toMatchObject({ cleared: 1, enqueued: 1 });
    expect(typeof body.pendingCount).toBe("number");
    expect(body.settings).toMatchObject({ totalCount: 1, dimensions: 384 });
    await svc.drain(5000);
    expect((await get(S, db, e.id))?.bodyVec?.length).toBe(384);

    const off = new EmbeddingService(db);
    await db.execute(sql`UPDATE embedding_settings SET enabled = false`);
    await off.reloadConfig();
    await ensureOwner(db);
    const offApp = await buildServer({ db, embedding: off, logLevel: "silent", auth: open });
    apps.push(offApp);
    await offApp.ready();
    const refused = await offApp.inject({ method: "POST", url: "/v1/settings/embedding/reindex", payload: {} });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ error: "embeddings_disabled" });
    expect((await get(S, db, e.id))?.bodyVec?.length).toBe(384);
  });
});

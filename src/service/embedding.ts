import OpenAI from "openai";
import { and, asc, gt, inArray, isNull, sql } from "drizzle-orm";
import type { Database } from "../db/client.js";
import { entities as entitiesTable, VECTOR_DIMENSIONS } from "../db/schema.js";
import {
  clearEmbeddings,
  DEFAULT_EMBEDDING_MODEL,
  DEFAULT_EMBEDDING_PROVIDER,
  getEmbeddingSettings,
  previewSecret
} from "./embedding_settings.js";
import {
  createTransformersEmbedder,
  type LocalEmbedder,
  type LocalEmbedderFactory,
  type LocalModelState
} from "./embedding_local.js";
import { DEFAULT_LOCAL_EMBEDDING_MODEL, fitEmbedding, isValidLocalModelId } from "./embedding_models.js";
import {
  assertEmbeddingBaseUrl,
  createEmbeddingTransport,
  systemResolve,
  type EmbeddingTransport,
  type EmbeddingUrlPolicy,
  type ResolveHost
} from "./embedding_url.js";
import { setBodyVec } from "./entities.js";
import { DEFAULT_SCOPE, type Scope } from "./scope.js";
import type { EmbeddingProvider } from "./types.js";

export const EMBED_MODEL = DEFAULT_EMBEDDING_MODEL;
export const EMBED_DIM = VECTOR_DIMENSIONS;

export interface EmbedFn {
  (text: string): Promise<number[]>;
}

/** Embeds several texts in one provider round-trip; output order matches input. */
export interface EmbedBatchFn {
  (texts: string[]): Promise<number[][]>;
}

type EmbedCall = (texts: string[], signal: AbortSignal) => Promise<number[][]>;

// OpenAI accepts an input array; a 4k-row backfill becomes ~40 calls instead
// of 4k. The size cap keeps a batch well under the request token budget.
export const EMBED_BATCH_MAX_TEXTS = 100;
export const EMBED_BATCH_MAX_CHARS = 200_000;
/**
 * Longest text sent for one entity, in ASCII-equivalent characters (see
 * `embeddingSize`). Embedding models take about 8k tokens; anything longer is
 * rejected outright, so the head of a long entry is embedded instead.
 */
export const EMBED_MAX_TEXT_CHARS = 24_000;
export const EMBED_REQUEST_TIMEOUT_MS = 15_000;
/** A CPU batch of the built-in model takes longer than one HTTP round-trip. */
export const EMBED_LOCAL_BATCH_TIMEOUT_MS = 120_000;
/** A search waits less than a backfill batch before it goes on with BM25 alone. */
export const EMBED_QUERY_TIMEOUT_MS = 5_000;
/** Rows one sweep may queue. The next sweep takes the next slice. */
export const EMBED_SWEEP_LIMIT = 10_000;
const SWEEP_PAGE_SIZE = 500;
const MAX_ATTEMPTS = 3;
export const EMBED_FAILURE_COOLDOWN_MS = 30 * 60 * 1000;
export const EMBED_FAILURE_COOLDOWN_MAX_MS = 24 * 60 * 60 * 1000;
const COOLDOWN_MAX_ENTRIES = 50_000;
/** The OpenAI client refuses to start without a key; a keyless endpoint never sees this one. */
const KEYLESS_PLACEHOLDER = "botnote-keyless";

/**
 * Size of a text in ASCII-equivalent characters. Tokenizers spend roughly one
 * token on four ASCII characters but one or more on a single CJK character,
 * so a plain character count would let non-Latin text through at several
 * times the model's limit.
 */
export function embeddingSize(text: string): number {
  let size = 0;
  for (let i = 0; i < text.length; i++) size += charSize(text.charCodeAt(i));
  return size;
}

function charSize(code: number): number {
  if (code < 0x80) return 1;
  return code < 0x800 ? 3 : 6;
}

/** Trim a text and cut it to what one embedding request accepts. */
export function prepareEmbeddingText(raw: string, maxSize = EMBED_MAX_TEXT_CHARS): string {
  const text = raw.trim();
  if (text.length * 6 <= maxSize) return text;
  let size = 0;
  for (let i = 0; i < text.length; i++) {
    size += charSize(text.charCodeAt(i));
    if (size > maxSize) {
      const splitsPair = i > 0 && (text.charCodeAt(i - 1) & 0xfc00) === 0xd800;
      return text.slice(0, splitsPair ? i - 1 : i).trimEnd();
    }
  }
  return text;
}

function describeError(err: unknown): string {
  const parts: string[] = [];
  let current: unknown = err;
  for (let depth = 0; depth < 4 && current != null; depth++) {
    const message = current instanceof Error ? current.message : String(current);
    if (message && !parts.includes(message)) parts.push(message);
    current = current instanceof Error ? current.cause : null;
  }
  return parts.join(": ");
}

interface Job {
  id: string;
  /** null until the worker reads the row, so a long backlog holds ids only. */
  text: string | null;
  attempts: number;
  /** Retried alone after its batch failed, so one bad text cannot poison the others. */
  solo: boolean;
}

export interface EmbeddingRuntimeStatus {
  enabled: boolean;
  provider: EmbeddingProvider;
  model: string;
  baseUrl: string | null;
  dimensions: number;
  apiKeyConfigured: boolean;
  apiKeySource: "settings" | "environment" | "injected" | null;
  apiKeyPreview: string | null;
  reason:
    | "ready"
    | "disabled"
    | "missing_api_key"
    | "missing_base_url"
    | "blocked_base_url"
    | "invalid_model"
    | "injected"
    | "not_loaded";
  /** The built-in model's download/load state; null for an HTTP provider. */
  modelStatus: LocalModelState | null;
}

function assertVector(vec: number[] | undefined): number[] {
  if (!vec) throw new Error("embedding provider returned no embedding");
  if (vec.length !== EMBED_DIM) {
    throw new Error(`embedding provider returned ${vec.length} dimensions; expected ${EMBED_DIM}`);
  }
  return vec;
}

function storedProvider(value: string): EmbeddingProvider {
  return value === "openai_compatible" || value === "local" ? value : "openai";
}

/**
 * Voyage AI names the size parameter `output_dimension` (with no 384 size) and
 * rejects `encoding_format: "float"`, accepting only `"base64"` or omitted.
 */
function isVoyageHost(baseUrl: string | null): boolean {
  if (!baseUrl) return false;
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return host === "voyageai.com" || host.endsWith(".voyageai.com");
  } catch {
    return false;
  }
}

/** An endpoint that refuses a request parameter answers 400 or 422. */
function refusedRequest(err: unknown): boolean {
  return err instanceof OpenAI.APIError && (err.status === 400 || err.status === 422);
}

/**
 * Embedding worker. The queue is in-memory on purpose (a restart drops it);
 * durability comes from `enqueueMissing`, which the daemon runs at start and on
 * a periodic sweep so rows left with body_vec NULL are always picked up again.
 */
export class EmbeddingService {
  private embedBatch: EmbedCall | null;
  /** Fits a provider vector to the stored size, or throws. Set with `embedBatch`. */
  private fit: (vec: number[] | undefined) => number[] = assertVector;
  /** Waited for, without a timeout, before a batch: the built-in model's first download. */
  private prepareBatch: (() => Promise<void>) | null = null;
  private batchTimeoutMs: number;
  private injected = false;
  private queue: Job[] = [];
  private pending = new Map<string, Job>();
  /** Keyed by id; the value is the job object, so a batch from before a reindex cannot release its successor. */
  private inFlight = new Map<string, Job>();
  /**
   * Bumped by every config reload and reindex. A batch started under an older
   * generation throws its vectors away: they come from a model that is no
   * longer configured, or for rows a reindex has just cleared.
   */
  private generation = 0;
  /** The write of the batch that last passed its generation check; a reindex waits for it. */
  private writing: Promise<unknown> = Promise.resolve();
  private local: LocalEmbedder | null = null;
  private localFactory: LocalEmbedderFactory;
  private localBatchTimeoutMs: number;
  /** Ids embedded while a sweep SELECT is in flight, so the sweep does not re-queue them from its stale snapshot. */
  private activeSweepCompleted = new Set<Set<string>>();
  /** Rows the worker gave up on, and when a sweep may try each again. */
  private cooldown = new Map<string, { failures: number; until: number }>();
  private working = false;
  private envApiKey: string | undefined;
  private transport: EmbeddingTransport | null = null;
  private urlPolicy: EmbeddingUrlPolicy;
  private requestTimeoutMs: number;
  private queryTimeoutMs: number;
  private now: () => number;
  /** The daemon runs one embedding worker; its provider config is read from
   *  this workspace's embedding_settings row (the default workspace today). */
  private scope: Scope;
  private status: EmbeddingRuntimeStatus = {
    enabled: false,
    provider: DEFAULT_EMBEDDING_PROVIDER,
    model: DEFAULT_EMBEDDING_MODEL,
    baseUrl: null,
    dimensions: EMBED_DIM,
    apiKeyConfigured: false,
    apiKeySource: null,
    apiKeyPreview: null,
    reason: "not_loaded",
    modelStatus: null
  };

  constructor(
    private db: Database["db"],
    opts: {
      apiKey?: string | undefined;
      embedFn?: EmbedFn;
      embedBatchFn?: EmbedBatchFn;
      logger?: (msg: string) => void;
      scope?: Scope;
      /** Let a custom base URL reach private and loopback addresses. */
      allowPrivateUrls?: boolean;
      resolveHost?: ResolveHost;
      requestTimeoutMs?: number;
      queryTimeoutMs?: number;
      /** Builds the in-process embedder for the `local` provider; tests pass a fake. */
      localEmbedder?: LocalEmbedderFactory;
      localBatchTimeoutMs?: number;
      now?: () => number;
    } = {}
  ) {
    this.envApiKey = opts.apiKey;
    this.scope = opts.scope ?? DEFAULT_SCOPE;
    this.log = opts.logger ?? (() => undefined);
    this.urlPolicy = {
      allowPrivate: opts.allowPrivateUrls ?? false,
      resolve: opts.resolveHost ?? systemResolve
    };
    this.requestTimeoutMs = opts.requestTimeoutMs ?? EMBED_REQUEST_TIMEOUT_MS;
    this.queryTimeoutMs = opts.queryTimeoutMs ?? EMBED_QUERY_TIMEOUT_MS;
    this.batchTimeoutMs = this.requestTimeoutMs;
    this.localBatchTimeoutMs = opts.localBatchTimeoutMs ?? EMBED_LOCAL_BATCH_TIMEOUT_MS;
    this.localFactory =
      opts.localEmbedder ?? ((model) => createTransformersEmbedder(model, { log: (msg) => this.log(msg) }));
    this.now = opts.now ?? Date.now;
    const single = opts.embedFn;
    const batch = opts.embedBatchFn ?? (single && ((texts) => Promise.all(texts.map((t) => single(t)))));
    if (batch) {
      this.injected = true;
      this.embedBatch = (texts) => batch(texts);
      this.status = {
        enabled: true,
        provider: DEFAULT_EMBEDDING_PROVIDER,
        model: EMBED_MODEL,
        baseUrl: null,
        dimensions: EMBED_DIM,
        apiKeyConfigured: true,
        apiKeySource: "injected",
        apiKeyPreview: "injected",
        reason: "injected",
        modelStatus: null
      };
    } else {
      this.embedBatch = null;
    }
  }

  private log: (msg: string) => void;

  setLogger(logger: (msg: string) => void): void {
    this.log = logger;
  }

  /** What a base URL has to pass before it is saved for this worker. */
  baseUrlPolicy(): EmbeddingUrlPolicy {
    return this.urlPolicy;
  }

  async reloadConfig(): Promise<EmbeddingRuntimeStatus> {
    if (this.injected) return this.status;

    const settings = await getEmbeddingSettings(this.scope, this.db);
    const provider = storedProvider(settings.provider);
    const custom = provider === "openai_compatible";
    const local = provider === "local";
    const settingsKey = local ? null : settings.apiKey?.trim() || null;
    // The environment key is OpenAI's. A custom endpoint only ever gets a key
    // that was saved for it, and the built-in model needs none.
    const envKey = provider === "openai" ? this.envApiKey?.trim() || null : null;
    const apiKey = settingsKey ?? envKey;
    const apiKeySource = settingsKey ? "settings" : envKey ? "environment" : null;
    const model = settings.model.trim() || (local ? DEFAULT_LOCAL_EMBEDDING_MODEL : EMBED_MODEL);
    const baseUrl = local ? null : settings.baseUrl?.trim() || null;

    this.generation++;
    const previous = this.transport;
    this.transport = null;
    this.embedBatch = null;
    this.prepareBatch = null;
    this.fit = assertVector;
    this.batchTimeoutMs = this.requestTimeoutMs;
    this.cooldown.clear();
    if (previous) void previous.close().catch(() => undefined);

    const off = (reason: EmbeddingRuntimeStatus["reason"]): EmbeddingRuntimeStatus => {
      this.useLocalModel(null);
      this.status = {
        enabled: false,
        provider,
        model,
        baseUrl,
        dimensions: EMBED_DIM,
        apiKeyConfigured: Boolean(apiKey),
        apiKeySource,
        apiKeyPreview: previewSecret(apiKey),
        reason,
        modelStatus: null
      };
      return this.status;
    };

    if (!settings.enabled) return off("disabled");
    if (local) return this.startLocal(model, off);
    this.useLocalModel(null);
    if (!custom && !apiKey) return off("missing_api_key");
    if (custom && !baseUrl) return off("missing_base_url");
    if (custom && baseUrl) {
      try {
        await assertEmbeddingBaseUrl(baseUrl, this.urlPolicy);
      } catch (err) {
        this.log(`embeddings are off: ${describeError(err)}`);
        return off("blocked_base_url");
      }
    }

    // Without a custom base URL the destination is OpenAI's, or whatever the
    // operator put in the SDK's own environment: neither is user input.
    const transport = createEmbeddingTransport(
      custom ? this.urlPolicy : { ...this.urlPolicy, allowPrivate: true },
      { stripAuthorization: !apiKey }
    );
    const client = new OpenAI({
      apiKey: apiKey ?? KEYLESS_PLACEHOLDER,
      ...(custom && baseUrl ? { baseURL: baseUrl } : {}),
      timeout: this.requestTimeoutMs,
      // The worker retries on its own schedule, and a search must not wait.
      maxRetries: 0,
      fetch: transport.fetch as unknown as NonNullable<ConstructorParameters<typeof OpenAI>[0]>["fetch"]
    });
    this.transport = transport;
    const voyage = custom && isVoyageHost(baseUrl);
    const request = (texts: string[], signal: AbortSignal, withDimensions: boolean) =>
      client.embeddings.create(
        {
          model,
          input: texts,
          // openai-node defaults to base64 and unconditionally decodes it.
          // Gemini rejects base64 (400) and several compatible servers mishandle
          // it; Voyage rejects "float" and accepts base64.
          ...(custom && !voyage ? { encoding_format: "float" as const } : {}),
          ...(withDimensions ? { dimensions: EMBED_DIM } : {})
        },
        { signal }
      );
    // Asked for 384 dimensions first. An endpoint that refuses the parameter
    // (older Ollama, Voyage) is asked again without it, once, and from then on
    // its native size is fitted down instead.
    let sendDimensions = !voyage;
    this.embedBatch = async (texts, signal) => {
      let res: Awaited<ReturnType<typeof request>>;
      if (!sendDimensions) {
        res = await request(texts, signal, false);
      } else {
        try {
          res = await request(texts, signal, true);
        } catch (err) {
          if (!custom || !refusedRequest(err)) throw err;
          try {
            res = await request(texts, signal, false);
          } catch {
            throw err;
          }
          sendDimensions = false;
          this.log(
            `${baseUrl} refused the dimensions parameter for ${model}; requesting its native size and fitting it to ${EMBED_DIM}`
          );
        }
      }
      if (res.data.length !== texts.length) {
        throw new Error(
          `embedding provider returned ${res.data.length} embeddings for ${texts.length} inputs`
        );
      }
      const ordered = [...res.data].sort((a, b) => a.index - b.index);
      return ordered.map((d) => d.embedding);
    };
    this.fit = (vec) => fitEmbedding(vec, model);
    this.status = {
      enabled: true,
      provider,
      model,
      baseUrl,
      dimensions: EMBED_DIM,
      apiKeyConfigured: Boolean(apiKey),
      apiKeySource,
      apiKeyPreview: previewSecret(apiKey),
      reason: "ready",
      modelStatus: null
    };
    return this.status;
  }

  /** Keep the loaded built-in model for `model`, or drop it to free its memory. */
  private useLocalModel(model: string | null): LocalEmbedder | null {
    if (this.local && this.local.model !== model) {
      const old = this.local;
      this.local = null;
      void old.dispose().catch(() => undefined);
    }
    if (model && !this.local) this.local = this.localFactory(model);
    return this.local;
  }

  private startLocal(
    model: string,
    off: (reason: EmbeddingRuntimeStatus["reason"]) => EmbeddingRuntimeStatus
  ): EmbeddingRuntimeStatus {
    if (!isValidLocalModelId(model)) {
      this.log(`embeddings are off: "${model}" is not a Hugging Face model id (org/model)`);
      return off("invalid_model");
    }
    const embedder = this.useLocalModel(model)!;
    // Start the first download now, so the first search does not pay for it.
    // A failure is logged; the next batch or search tries again.
    void embedder.load().catch((err) => this.log(`local model ${model} failed to load: ${describeError(err)}`));
    this.prepareBatch = () => embedder.load();
    this.batchTimeoutMs = this.localBatchTimeoutMs;
    this.embedBatch = async (texts, signal) => {
      const vectors = await embedder.embed(texts, signal);
      if (vectors.length !== texts.length) {
        throw new Error(`local model returned ${vectors.length} embeddings for ${texts.length} inputs`);
      }
      return vectors;
    };
    this.fit = (vec) => fitEmbedding(vec, model);
    this.status = {
      enabled: true,
      provider: "local",
      model,
      baseUrl: null,
      dimensions: EMBED_DIM,
      apiKeyConfigured: false,
      apiKeySource: null,
      apiKeyPreview: null,
      reason: "ready",
      modelStatus: null
    };
    return this.status;
  }

  runtimeStatus(): EmbeddingRuntimeStatus {
    if (this.status.provider === "local" && this.status.enabled && this.local) {
      return { ...this.status, modelStatus: this.local.state() };
    }
    return this.status;
  }

  isEnabled(): boolean {
    return this.embedBatch != null;
  }

  /** One provider call that gives up, and aborts the request, after `timeoutMs`. */
  private async call(embed: EmbedCall, texts: string[], timeoutMs: number): Promise<number[][]> {
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error(`embedding request timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    });
    try {
      return await Promise.race([embed(texts, controller.signal), timedOut]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Queue one entity; a second call for an id still waiting replaces its text.
   * New text gets a fresh start, whatever the old text's failures were.
   */
  enqueue(id: string, text: string): void {
    this.cooldown.delete(id);
    this.add(id, text);
    this.tick();
  }

  private add(id: string, raw: string | null): boolean {
    if (!this.embedBatch) return false;
    const text = raw === null ? null : prepareEmbeddingText(raw);
    if (text === "") return false;
    const waiting = this.pending.get(id);
    if (waiting) {
      if (text !== null) waiting.text = text;
      return false;
    }
    const job: Job = { id, text, attempts: 0, solo: false };
    this.queue.push(job);
    this.pending.set(id, job);
    return true;
  }

  /**
   * The query's vector, or null when there is none to be had in time: the
   * caller searches with BM25 alone. A timeout abandons the request, never the
   * built-in model's download, which goes on for the next search.
   */
  async embedQuery(text: string): Promise<number[] | null> {
    const embed = this.embedBatch;
    const fit = this.fit;
    if (!embed) return null;
    const prepared = prepareEmbeddingText(text);
    if (!prepared) return null;
    try {
      const [vec] = await this.call(embed, [prepared], this.queryTimeoutMs);
      return fit(vec);
    } catch (err) {
      this.log(`query embed failed: ${describeError(err)}`);
      return null;
    }
  }

  async drain(timeoutMs = 30000): Promise<void> {
    const start = Date.now();
    while (this.queue.length > 0 || this.working) {
      if (Date.now() - start > timeoutMs) {
        throw new Error(`drain timeout after ${timeoutMs}ms; ${this.queue.length} jobs pending`);
      }
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  pendingCount(): number {
    return this.queue.length + this.inFlight.size;
  }

  /**
   * Throw away every stored vector in the workspace and embed it all again
   * with the configured model. Work queued or in flight under the old config
   * is dropped first, and a batch already writing is waited for, so no
   * old-model vector lands after the clear.
   */
  async reindex(
    scope: Scope,
    limit = EMBED_SWEEP_LIMIT
  ): Promise<{ cleared: number; enqueued: number; pendingCount: number }> {
    this.generation++;
    this.queue = [];
    this.pending.clear();
    this.inFlight.clear();
    this.cooldown.clear();
    await this.writing;
    const cleared = await clearEmbeddings(scope, this.db);
    const queued = await this.enqueueMissing(limit, { retryFailed: true });
    return { cleared, ...queued };
  }

  private release(job: Job): void {
    if (this.inFlight.get(job.id) === job) this.inFlight.delete(job.id);
  }

  /** A batch from an older generation: its rows go back on the queue, to be read and embedded afresh. */
  private discard(batch: Job[]): void {
    for (const job of batch) {
      this.release(job);
      this.add(job.id, null);
    }
  }

  private coolingDown(id: string): boolean {
    const entry = this.cooldown.get(id);
    return entry !== undefined && entry.until > this.now();
  }

  /** Keep a row the worker gave up on out of the sweeps for a while, longer each time. */
  private startCooldown(id: string): number {
    const failures = (this.cooldown.get(id)?.failures ?? 0) + 1;
    const delay = Math.min(EMBED_FAILURE_COOLDOWN_MS * 2 ** (failures - 1), EMBED_FAILURE_COOLDOWN_MAX_MS);
    this.cooldown.delete(id);
    this.cooldown.set(id, { failures, until: this.now() + delay });
    if (this.cooldown.size > COOLDOWN_MAX_ENTRIES) {
      const oldest = this.cooldown.keys().next().value;
      if (oldest !== undefined) this.cooldown.delete(oldest);
    }
    return delay;
  }

  /** Drop queued work and release the HTTP transport and any loaded local model. */
  async close(): Promise<void> {
    this.generation++;
    this.queue = [];
    this.pending.clear();
    this.inFlight.clear();
    this.embedBatch = null;
    this.prepareBatch = null;
    const transport = this.transport;
    this.transport = null;
    const local = this.local;
    this.local = null;
    await Promise.all([
      transport?.close().catch(() => undefined),
      local?.dispose().catch(() => undefined)
    ]);
  }

  /**
   * Queue up to `limit` entities whose body_vec is still NULL, skipping ids
   * already waiting or in flight. Safe to call repeatedly: the daemon runs it
   * at start and on a periodic sweep. Only ids are read here, a page at a
   * time; the worker loads each batch's text when it gets to it. A row the
   * worker gave up on sits out a growing cooldown, so a text the provider
   * keeps rejecting is not paid for again every sweep; `retryFailed` (the
   * owner's backfill button) takes those rows anyway.
   */
  async enqueueMissing(
    limit = EMBED_SWEEP_LIMIT,
    opts: { retryFailed?: boolean } = {}
  ): Promise<{ enqueued: number; pendingCount: number }> {
    if (!this.embedBatch) return { enqueued: 0, pendingCount: this.pendingCount() };
    const completedDuringSweep = new Set<string>();
    this.activeSweepCompleted.add(completedDuringSweep);
    let enqueued = 0;
    let after: string | null = null;
    try {
      while (enqueued < limit) {
        const page: Array<{ id: string }> = await this.db
          .select({ id: entitiesTable.id })
          .from(entitiesTable)
          .where(
            and(
              isNull(entitiesTable.bodyVec),
              sql`length(btrim(coalesce(${entitiesTable.title}, '') || ${entitiesTable.body}, E' \\n\\r\\t')) > 0`,
              after ? gt(entitiesTable.id, after) : undefined
            )
          )
          .orderBy(asc(entitiesTable.id))
          .limit(SWEEP_PAGE_SIZE);
        for (const row of page) {
          if (enqueued >= limit) break;
          if (this.pending.has(row.id) || this.inFlight.has(row.id) || completedDuringSweep.has(row.id)) continue;
          if (!opts.retryFailed && this.coolingDown(row.id)) continue;
          if (this.add(row.id, null)) enqueued++;
        }
        if (page.length < SWEEP_PAGE_SIZE) break;
        after = page[page.length - 1]!.id;
      }
    } finally {
      this.activeSweepCompleted.delete(completedDuringSweep);
    }
    this.tick();
    return { enqueued, pendingCount: this.pendingCount() };
  }

  private tick(): void {
    if (this.working) return;
    if (this.queue.length === 0) return;
    this.working = true;
    this.process()
      .catch((e) => this.log(`worker crashed: ${describeError(e)}`))
      .finally(() => {
        this.working = false;
        if (this.queue.length > 0) setImmediate(() => this.tick());
      });
  }

  /** Read the current text of jobs queued by id. A row that is gone or already embedded gets none. */
  private async hydrate(jobs: Job[]): Promise<void> {
    const lazy = jobs.filter((job) => job.text === null);
    if (lazy.length === 0) return;
    const rows = await this.db
      .select({
        id: entitiesTable.id,
        text: sql<string>`left(coalesce(${entitiesTable.title}, '') || E'\\n' || ${entitiesTable.body}, ${EMBED_MAX_TEXT_CHARS})`
      })
      .from(entitiesTable)
      .where(
        and(
          inArray(
            entitiesTable.id,
            lazy.map((job) => job.id)
          ),
          isNull(entitiesTable.bodyVec)
        )
      );
    const texts = new Map(rows.map((row) => [row.id, prepareEmbeddingText(row.text)]));
    for (const job of lazy) job.text = texts.get(job.id) ?? "";
  }

  private async takeBatch(): Promise<Job[]> {
    const taken: Job[] = [];
    while (this.queue.length > 0 && taken.length < EMBED_BATCH_MAX_TEXTS) {
      const next = this.queue[0]!;
      if (next.solo && taken.length > 0) break;
      this.queue.shift();
      this.pending.delete(next.id);
      this.inFlight.set(next.id, next);
      taken.push(next);
      if (next.solo) break;
    }
    try {
      await this.hydrate(taken);
    } catch (err) {
      // The rows keep body_vec NULL, so the next sweep finds them again.
      for (const job of taken) this.release(job);
      throw err;
    }

    const batch: Job[] = [];
    const overflow: Job[] = [];
    let size = 0;
    for (const job of taken) {
      if (!job.text) {
        this.release(job);
        continue;
      }
      const jobSize = embeddingSize(job.text);
      if (overflow.length > 0 || (batch.length > 0 && size + jobSize > EMBED_BATCH_MAX_CHARS)) {
        overflow.push(job);
        continue;
      }
      batch.push(job);
      size += jobSize;
    }
    for (const job of overflow.reverse()) {
      this.release(job);
      // Queued again with newer text while this batch was being read.
      if (this.pending.has(job.id)) continue;
      this.queue.unshift(job);
      this.pending.set(job.id, job);
    }
    return batch;
  }

  private async process(): Promise<void> {
    while (this.queue.length > 0) {
      if (!this.embedBatch) {
        // Turned off with work waiting. The rows stay without a vector, and a
        // sweep queues them again once embeddings are back.
        this.queue = [];
        this.pending.clear();
        return;
      }
      const generation = this.generation;
      const batch = await this.takeBatch();
      // Read again: the settings may have been saved while the batch was loading.
      const embed = this.embedBatch;
      const fit = this.fit;
      const prepare = this.prepareBatch;
      const timeoutMs = this.batchTimeoutMs;
      if (!embed || generation !== this.generation) {
        this.discard(batch);
        continue;
      }
      if (batch.length === 0) continue;
      try {
        if (prepare) await prepare();
        const vectors = await this.call(
          embed,
          batch.map((j) => j.text!),
          timeoutMs
        );
        if (vectors.length !== batch.length) {
          throw new Error(`got ${vectors.length} embeddings for ${batch.length} texts`);
        }
        const fitted = vectors.map((vec) => fit(vec));
        // Nothing may await between this check and the start of the writes:
        // a reindex bumps the generation and then waits for `writing`.
        if (generation !== this.generation) {
          this.discard(batch);
          continue;
        }
        const write = Promise.all(batch.map((job, i) => setBodyVec(this.db, job.id, fitted[i]!)));
        this.writing = write.catch(() => undefined);
        await write;
        for (const job of batch) {
          for (const set of this.activeSweepCompleted) set.add(job.id);
          this.release(job);
          this.cooldown.delete(job.id);
        }
      } catch (err) {
        if (generation !== this.generation) {
          this.discard(batch);
          continue;
        }
        const reason = describeError(err);
        let maxAttempts = 0;
        for (const job of batch) {
          this.release(job);
          job.attempts += 1;
          maxAttempts = Math.max(maxAttempts, job.attempts);
          if (job.attempts >= MAX_ATTEMPTS) {
            const minutes = Math.round(this.startCooldown(job.id) / 60_000);
            this.log(
              `giving up on ${job.id} after ${job.attempts} attempts (no sweep retries it for ${minutes} min): ${reason}`
            );
            continue;
          }
          job.solo = true;
          if (!this.pending.has(job.id)) {
            this.queue.push(job);
            this.pending.set(job.id, job);
          }
        }
        if (batch.some((j) => j.attempts < MAX_ATTEMPTS)) {
          this.log(`retry ${maxAttempts}/${MAX_ATTEMPTS} for ${batch.length} row(s): ${reason}`);
          await new Promise((r) => setTimeout(r, 200 * 2 ** maxAttempts));
        }
      }
    }
  }
}

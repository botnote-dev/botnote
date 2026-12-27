import { sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { privateEmbeddingUrlsAllowed } from "../src/config.js";
import type { AuthConfig } from "../src/rest/auth.js";
import { buildServer } from "../src/rest/server.js";
import {
  EMBED_FAILURE_COOLDOWN_MS,
  EMBED_MAX_TEXT_CHARS,
  EmbeddingService,
  embeddingSize,
  prepareEmbeddingText
} from "../src/service/embedding.js";
import { getEmbeddingSettings, updateEmbeddingSettings } from "../src/service/embedding_settings.js";
import {
  assertEmbeddingBaseUrl,
  isBlockedAddress,
  type EmbeddingUrlPolicy
} from "../src/service/embedding_url.js";
import { get, write } from "../src/service/entities.js";
import { DEFAULT_SCOPE as S } from "../src/service/scope.js";
import { createTestDb, ensureOwner } from "./test_db.js";

/**
 * BOT-334: the embedding endpoint is typed into settings and receives every
 * note and task body, so where it may point, which key it gets, and how long
 * the worker waits for it are all security properties.
 */

const { db, pool } = createTestDb();

const PUBLIC_IP = "93.184.216.34";
const strict: EmbeddingUrlPolicy = { allowPrivate: false, resolve: async () => [PUBLIC_IP] };
const optedIn: EmbeddingUrlPolicy = { allowPrivate: true, resolve: async () => ["127.0.0.1"] };
const VECTOR = new Array(384).fill(0.25);

const servers: Server[] = [];
const apps: FastifyInstance[] = [];

type Handler = (req: IncomingMessage, res: ServerResponse, body: string) => void;

/** A loopback HTTP server standing in for an embedding provider. */
async function provider(handler: Handler): Promise<{ url: string; port: number; requests: IncomingMessage[] }> {
  const requests: IncomingMessage[] = [];
  const server = createServer((req, res) => {
    requests.push(req);
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => handler(req, res, body));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/v1`, port, requests };
}

// The OpenAI client asks for base64 and decodes it, as the real API answers.
const VECTOR_BASE64 = Buffer.from(new Float32Array(VECTOR).buffer).toString("base64");

const answerWithVectors: Handler = (_req, res, body) => {
  const { input, encoding_format } = JSON.parse(body) as { input: string[]; encoding_format?: string };
  const embedding = encoding_format === "base64" ? VECTOR_BASE64 : VECTOR;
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

/** Put a row in place the way an older release or a restored backup would: without going through the save path. */
async function storeSettings(row: { provider: string; baseUrl: string | null; apiKey: string | null }) {
  await getEmbeddingSettings(S, db);
  await db.execute(sql`
    UPDATE embedding_settings
    SET enabled = true, provider = ${row.provider}, base_url = ${row.baseUrl}, api_key = ${row.apiKey}
    WHERE id = 'default'
  `);
}

function note(title: string, body: string) {
  return write(S, db, {
    kind: "note",
    title,
    body,
    tags: [],
    status: "open",
    actorKind: "human",
    metadata: {}
  });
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

describe("embedding base URL: what counts as a private address", () => {
  it("blocks loopback, private, link-local, multicast and reserved addresses in both families", () => {
    for (const address of [
      "127.0.0.1",
      "127.255.255.254",
      "10.0.0.5",
      "172.16.0.1",
      "172.31.255.255",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "224.0.0.1",
      "240.0.0.1",
      "255.255.255.255",
      "198.18.0.1",
      "::1",
      "::",
      "fc00::1",
      "fd12:3456:789a::1",
      "fe80::1",
      "fe80::1%en0",
      "ff02::1",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "::ffff:10.0.0.1",
      "::ffff:a9fe:a9fe",
      "64:ff9b::7f00:1",
      "64:ff9b::a00:1",
      "2001:db8::1",
      "2002:7f00:1::1",
      "not-an-address"
    ]) {
      expect(isBlockedAddress(address), address).toBe(true);
    }
  });

  it("lets public addresses through", () => {
    for (const address of [
      PUBLIC_IP,
      "8.8.8.8",
      "172.15.255.255",
      "172.32.0.1",
      "192.167.1.1",
      "100.63.255.255",
      "2606:4700:4700::1111",
      "2a00:1450:4001:81b::200e",
      "::ffff:8.8.8.8",
      "64:ff9b::808:808"
    ]) {
      expect(isBlockedAddress(address), address).toBe(false);
    }
  });

  it("reads the opt-in flag from the environment, off by default", () => {
    expect(privateEmbeddingUrlsAllowed({})).toBe(false);
    expect(privateEmbeddingUrlsAllowed({ BOTNOTE_ALLOW_PRIVATE_EMBEDDING_URL: "" })).toBe(false);
    expect(privateEmbeddingUrlsAllowed({ BOTNOTE_ALLOW_PRIVATE_EMBEDDING_URL: "0" })).toBe(false);
    expect(privateEmbeddingUrlsAllowed({ BOTNOTE_ALLOW_PRIVATE_EMBEDDING_URL: "yes" })).toBe(false);
    expect(privateEmbeddingUrlsAllowed({ BOTNOTE_ALLOW_PRIVATE_EMBEDDING_URL: "1" })).toBe(true);
    expect(privateEmbeddingUrlsAllowed({ BOTNOTE_ALLOW_PRIVATE_EMBEDDING_URL: "true" })).toBe(true);
    expect(privateEmbeddingUrlsAllowed({ BOTNOTE_ALLOW_PRIVATE_EMBEDDING_URL: " TRUE " })).toBe(true);
  });
});

describe("embedding base URL: validation", () => {
  const rejected = (url: string, policy = strict) =>
    expect(assertEmbeddingBaseUrl(url, policy)).rejects.toMatchObject({
      statusCode: 400,
      code: "embedding_url_not_allowed"
    });

  it("accepts only http and https", async () => {
    await rejected("ftp://embeddings.example.com/v1");
    await rejected("file:///etc/passwd");
    await rejected("gopher://embeddings.example.com/");
    await rejected("not a url");
    // The scheme rule holds even for an operator who opted in to private hosts.
    await rejected("file:///etc/passwd", optedIn);
    await expect(assertEmbeddingBaseUrl("https://embeddings.example.com/v1", strict)).resolves.toBeUndefined();
    await expect(assertEmbeddingBaseUrl("http://embeddings.example.com/v1", strict)).resolves.toBeUndefined();
  });

  it("refuses credentials in the URL", async () => {
    await rejected("https://user:secret@embeddings.example.com/v1");
  });

  it("refuses literal private addresses in every spelling", async () => {
    await rejected("http://127.0.0.1:11434/v1");
    await rejected("http://localhost:11434/v1");
    await rejected("http://api.localhost/v1");
    await rejected("http://10.1.2.3/v1");
    await rejected("http://192.168.0.10:8000/v1");
    await rejected("http://169.254.169.254/latest/meta-data");
    await rejected("http://[::1]:11434/v1");
    await rejected("http://[fd00::1]/v1");
    await rejected("http://[fe80::1]/v1");
    await rejected("http://[::ffff:127.0.0.1]/v1");
    // Decimal, hex and short forms all parse to 127.0.0.1.
    await rejected("http://2130706433/v1");
    await rejected("http://0x7f.0.0.1/v1");
    await rejected("http://127.1/v1");
  });

  it("refuses a name that resolves to a private address, even next to a public one", async () => {
    await rejected("https://internal.example.com/v1", { allowPrivate: false, resolve: async () => ["10.0.0.7"] });
    await rejected("https://metadata.example.com/v1", {
      allowPrivate: false,
      resolve: async () => ["169.254.169.254"]
    });
    await rejected("https://mixed.example.com/v1", {
      allowPrivate: false,
      resolve: async () => [PUBLIC_IP, "127.0.0.1"]
    });
    await rejected("https://v6.example.com/v1", { allowPrivate: false, resolve: async () => ["fd00::5"] });
  });

  it("allows private and loopback endpoints once the operator opts in", async () => {
    await expect(assertEmbeddingBaseUrl("http://127.0.0.1:11434/v1", optedIn)).resolves.toBeUndefined();
    await expect(assertEmbeddingBaseUrl("http://localhost:11434/v1", optedIn)).resolves.toBeUndefined();
    await expect(assertEmbeddingBaseUrl("http://ollama.internal:11434/v1", optedIn)).resolves.toBeUndefined();
  });

  it("lets a name that does not resolve right now be saved: requests are checked again", async () => {
    const offline: EmbeddingUrlPolicy = {
      allowPrivate: false,
      resolve: async () => {
        throw Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" });
      }
    };
    await expect(assertEmbeddingBaseUrl("https://later.example.com/v1", offline)).resolves.toBeUndefined();
  });
});

describe("embedding settings: the saved key stays with its endpoint", () => {
  it("refuses to save a private base URL without the opt-in, and saves it with", async () => {
    const input = { provider: "openai_compatible" as const, baseUrl: "http://127.0.0.1:11434/v1", apiKey: "k" };
    await expect(updateEmbeddingSettings(S, db, input, strict)).rejects.toMatchObject({
      statusCode: 400,
      code: "embedding_url_not_allowed"
    });
    expect((await getEmbeddingSettings(S, db)).baseUrl).toBeNull();
    // The default policy, with no argument at all, is the strict one.
    await expect(updateEmbeddingSettings(S, db, input)).rejects.toMatchObject({ statusCode: 400 });

    const saved = await updateEmbeddingSettings(S, db, input, optedIn);
    expect(saved).toMatchObject({ provider: "openai_compatible", baseUrl: "http://127.0.0.1:11434/v1", apiKey: "k" });
  });

  it("clears the stored key when the base URL changes without a new key", async () => {
    await updateEmbeddingSettings(
      S,
      db,
      { provider: "openai_compatible", baseUrl: "https://one.example.com/v1", apiKey: "key-for-one" },
      strict
    );
    const moved = await updateEmbeddingSettings(S, db, { baseUrl: "https://two.example.com/v1" }, strict);
    expect(moved.baseUrl).toBe("https://two.example.com/v1");
    expect(moved.apiKey).toBeNull();

    // The endpoint now runs keyless: the environment's OpenAI key is not lent to it.
    const svc = new EmbeddingService(db, { apiKey: "sk-from-environment", resolveHost: strict.resolve });
    expect(await svc.reloadConfig()).toMatchObject({
      reason: "ready",
      apiKeyConfigured: false,
      apiKeySource: null,
      apiKeyPreview: null
    });
  });

  it("keeps a key that arrives in the same request as the new base URL", async () => {
    await updateEmbeddingSettings(
      S,
      db,
      { provider: "openai_compatible", baseUrl: "https://one.example.com/v1", apiKey: "key-for-one" },
      strict
    );
    const moved = await updateEmbeddingSettings(
      S,
      db,
      { baseUrl: "https://two.example.com/v1", apiKey: "key-for-two" },
      strict
    );
    expect(moved.apiKey).toBe("key-for-two");
  });

  it("keeps the key when the endpoint does not change", async () => {
    await updateEmbeddingSettings(
      S,
      db,
      { provider: "openai_compatible", baseUrl: "https://one.example.com/v1", apiKey: "key-for-one" },
      strict
    );
    const same = await updateEmbeddingSettings(
      S,
      db,
      { model: "another-model", enabled: false, baseUrl: "https://one.example.com/v1" },
      strict
    );
    expect(same.apiKey).toBe("key-for-one");
  });

  it("clears an OpenAI key when a provider switch would send it to a custom host", async () => {
    await updateEmbeddingSettings(S, db, { provider: "openai", apiKey: "sk-openai-key" }, strict);
    const switched = await updateEmbeddingSettings(
      S,
      db,
      { provider: "openai_compatible", baseUrl: "https://elsewhere.example.com/v1" },
      strict
    );
    expect(switched.apiKey).toBeNull();

    // A base URL left over in the row counts too: switching the provider alone
    // is what redirects the key.
    await storeSettings({ provider: "openai", baseUrl: "https://stale.example.com/v1", apiKey: "sk-openai-key" });
    const flipped = await updateEmbeddingSettings(S, db, { provider: "openai_compatible" }, strict);
    expect(flipped.apiKey).toBeNull();

    await storeSettings({ provider: "openai", baseUrl: "http://10.0.0.9/v1", apiKey: "sk-openai-key" });
    await expect(updateEmbeddingSettings(S, db, { provider: "openai_compatible" }, strict)).rejects.toMatchObject({
      statusCode: 400
    });
    expect((await getEmbeddingSettings(S, db)).apiKey).toBe("sk-openai-key");
  });
});

describe("embedding runtime: keys and destinations", () => {
  it("never lends the environment's OpenAI key to a custom endpoint", async () => {
    const seen: string[] = [];
    const target = await provider((req, res, body) => {
      seen.push(String(req.headers.authorization));
      answerWithVectors(req, res, body);
    });
    await storeSettings({ provider: "openai_compatible", baseUrl: target.url, apiKey: null });

    // Keyless (Ollama, vLLM, TEI): the request goes out with no Authorization
    // header at all, neither the environment's key nor a placeholder.
    const svc = new EmbeddingService(db, { apiKey: "sk-from-environment", allowPrivateUrls: true });
    const status = await svc.reloadConfig();
    expect(status).toMatchObject({
      enabled: true,
      reason: "ready",
      apiKeyConfigured: false,
      apiKeySource: null,
      apiKeyPreview: null
    });
    expect(await svc.embedQuery("hello")).toEqual(VECTOR);
    expect(target.requests.length).toBe(1);
    expect(seen).toEqual(["undefined"]);

    await storeSettings({ provider: "openai_compatible", baseUrl: target.url, apiKey: "saved-for-this-host" });
    expect((await svc.reloadConfig()).apiKeySource).toBe("settings");
    expect(await svc.embedQuery("hello")).toEqual(VECTOR);
    expect(seen).toEqual(["undefined", "Bearer saved-for-this-host"]);
  });

  it("still uses the environment key for OpenAI itself", async () => {
    const svc = new EmbeddingService(db, { apiKey: "sk-from-environment" });
    const status = await svc.reloadConfig();
    expect(status).toMatchObject({ enabled: true, provider: "openai", apiKeySource: "environment" });
  });

  it("turns embeddings off for a stored private base URL and sends it nothing", async () => {
    const target = await provider(answerWithVectors);
    await storeSettings({ provider: "openai_compatible", baseUrl: target.url, apiKey: "k" });
    const logs: string[] = [];
    const svc = new EmbeddingService(db, { logger: (m) => logs.push(m) });
    const status = await svc.reloadConfig();
    expect(status).toMatchObject({ enabled: false, reason: "blocked_base_url" });
    expect(svc.isEnabled()).toBe(false);
    expect(await svc.embedQuery("hello")).toBeNull();
    expect(target.requests.length).toBe(0);
    expect(logs.join("\n")).toContain("BOTNOTE_ALLOW_PRIVATE_EMBEDDING_URL");
  });

  it("reaches the same endpoint once the operator opts in", async () => {
    const target = await provider(answerWithVectors);
    await storeSettings({ provider: "openai_compatible", baseUrl: target.url, apiKey: "k" });
    const svc = new EmbeddingService(db, { allowPrivateUrls: true });
    expect((await svc.reloadConfig()).reason).toBe("ready");
    expect(await svc.embedQuery("hello")).toEqual(VECTOR);
    expect(target.requests.length).toBe(1);
  });

  it("checks the address again at connect time, so a name cannot be rebound to a private host", async () => {
    const target = await provider(answerWithVectors);
    await storeSettings({
      provider: "openai_compatible",
      baseUrl: `http://rebind.example.com:${target.port}/v1`,
      apiKey: "k"
    });
    let lookups = 0;
    const logs: string[] = [];
    const svc = new EmbeddingService(db, {
      logger: (m) => logs.push(m),
      // Public while the settings are checked, loopback when the request connects.
      resolveHost: async () => (lookups++ === 0 ? [PUBLIC_IP] : ["127.0.0.1"])
    });
    expect((await svc.reloadConfig()).reason).toBe("ready");
    expect(await svc.embedQuery("hello")).toBeNull();
    expect(lookups).toBeGreaterThan(1);
    expect(target.requests.length).toBe(0);
    expect(logs.join("\n")).toContain("resolves to 127.0.0.1");
  });

  it("does not follow a redirect", async () => {
    const inner = await provider(answerWithVectors);
    const front = await provider((_req, res) => {
      res.statusCode = 307;
      res.setHeader("location", `${inner.url}/embeddings`);
      res.end();
    });
    await storeSettings({ provider: "openai_compatible", baseUrl: front.url, apiKey: "secret-key" });
    const logs: string[] = [];
    const svc = new EmbeddingService(db, { allowPrivateUrls: true, logger: (m) => logs.push(m) });
    await svc.reloadConfig();

    expect(await svc.embedQuery("hello")).toBeNull();
    expect(front.requests.length).toBe(1);
    expect(inner.requests.length).toBe(0);
    expect(logs.join("\n")).toMatch(/redirect/i);
  });
});

describe("embedding runtime: timeouts fall back to BM25", () => {
  const open: AuthConfig = { required: false, trustLocalhost: true, trustedProxies: ["loopback"] };

  it("gives up on a provider that never answers and aborts the request", async () => {
    let aborted = false;
    const hung = await provider((req) => {
      req.socket.on("close", () => (aborted = true));
    });
    await storeSettings({ provider: "openai_compatible", baseUrl: hung.url, apiKey: "k" });
    const svc = new EmbeddingService(db, { allowPrivateUrls: true, queryTimeoutMs: 150 });
    await svc.reloadConfig();

    const started = Date.now();
    expect(await svc.embedQuery("hello")).toBeNull();
    expect(Date.now() - started).toBeLessThan(3000);
    expect(hung.requests.length).toBe(1);
    await expect.poll(() => aborted, { timeout: 3000 }).toBe(true);
  });

  it("times out an injected embedder that hangs", async () => {
    const svc = new EmbeddingService(db, { embedFn: () => new Promise<number[]>(() => undefined), queryTimeoutMs: 80 });
    expect(await svc.embedQuery("hello")).toBeNull();
  });

  it("search and note creation answer from BM25 while the provider hangs", async () => {
    const hung = await provider(() => undefined);
    await storeSettings({ provider: "openai_compatible", baseUrl: hung.url, apiKey: "k" });
    const svc = new EmbeddingService(db, { allowPrivateUrls: true, queryTimeoutMs: 150, requestTimeoutMs: 150 });
    await svc.reloadConfig();
    expect(svc.isEnabled()).toBe(true);
    await ensureOwner(db);
    const app = await buildServer({ db, embedding: svc, logLevel: "silent", auth: open });
    apps.push(app);
    await app.ready();

    const started = Date.now();
    const created = await app.inject({
      method: "POST",
      url: "/v1/notes",
      payload: { title: "Pelican migration", body: "pelican routes along the coast" }
    });
    expect(created.statusCode, created.body).toBe(200);
    const found = await app.inject({ method: "POST", url: "/v1/search", payload: { query: "pelican" } });
    expect(found.statusCode, found.body).toBe(200);
    expect(Date.now() - started).toBeLessThan(5000);
    const result = found.json() as { hits: Array<{ entity: { id: string } }>; embeddingUsed: boolean };
    expect(result.embeddingUsed).toBe(false);
    expect(result.hits.map((h) => h.entity.id)).toContain(created.json().id);
    await svc.drain(10000);
  });

  it("a batch that times out is retried, then left for a later sweep", async () => {
    const e = await note("slow", "body");
    let calls = 0;
    const svc = new EmbeddingService(db, {
      embedBatchFn: () => {
        calls++;
        return new Promise<number[][]>(() => undefined);
      },
      requestTimeoutMs: 40
    });
    expect((await svc.enqueueMissing()).enqueued).toBe(1);
    await svc.drain(10000);
    expect(calls).toBe(3);
    expect((await get(S, db, e.id))?.bodyVec).toBeNull();
    expect(svc.pendingCount()).toBe(0);
  });
});

describe("embedding worker: oversized text", () => {
  it("cuts text to what the model accepts, counting non-Latin characters as larger", () => {
    expect(prepareEmbeddingText("  short  ")).toBe("short");
    expect(prepareEmbeddingText("a".repeat(100_000)).length).toBe(EMBED_MAX_TEXT_CHARS);
    const cjk = prepareEmbeddingText("記".repeat(100_000));
    expect(cjk.length).toBe(EMBED_MAX_TEXT_CHARS / 6);
    expect(embeddingSize(cjk)).toBeLessThanOrEqual(EMBED_MAX_TEXT_CHARS);
    const cyrillic = prepareEmbeddingText("ж".repeat(100_000));
    expect(cyrillic.length).toBe(EMBED_MAX_TEXT_CHARS / 3);
    // An emoji is two UTF-16 units; the cut never lands between them.
    const emoji = prepareEmbeddingText("a" + "😀".repeat(50_000));
    expect(emoji.endsWith("😀")).toBe(true);
    expect(embeddingSize(emoji)).toBeLessThanOrEqual(EMBED_MAX_TEXT_CHARS);
    expect(prepareEmbeddingText("abcdef", 3)).toBe("abc");
  });

  it("embeds the head of an oversized entity instead of failing on it forever", async () => {
    const huge = await note("Huge", "word ".repeat(40_000));
    const direct = await note("Direct", "x");
    const sizes: number[] = [];
    const svc = new EmbeddingService(db, {
      embedBatchFn: async (texts) => {
        for (const text of texts) {
          sizes.push(embeddingSize(text));
          if (embeddingSize(text) > EMBED_MAX_TEXT_CHARS) throw new Error("maximum context length exceeded");
        }
        return texts.map(() => VECTOR);
      }
    });
    svc.enqueue(direct.id, "記".repeat(60_000));
    expect((await svc.enqueueMissing()).enqueued).toBe(1);
    await svc.drain(10000);

    expect(sizes.length).toBe(2);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(EMBED_MAX_TEXT_CHARS);
    expect(Math.min(...sizes)).toBeGreaterThan(EMBED_MAX_TEXT_CHARS - 10);
    expect((await get(S, db, huge.id))?.bodyVec?.length).toBe(384);
    expect((await get(S, db, direct.id))?.bodyVec?.length).toBe(384);
    expect(await svc.embedQuery("q".repeat(200_000))).toEqual(VECTOR);
    expect(sizes.at(-1)).toBe(EMBED_MAX_TEXT_CHARS);
  });
});

describe("embedding worker: failures back off", () => {
  it("keeps a row the provider rejects out of the sweeps, for longer each time", async () => {
    const good = await note("fine", "ok");
    const bad = await note("poison", "rejected every time");
    let clock = 1_000_000;
    let poisonCalls = 0;
    const svc = new EmbeddingService(db, {
      now: () => clock,
      embedBatchFn: async (texts) => {
        if (texts.some((t) => t.includes("poison"))) {
          poisonCalls++;
          throw new Error("provider rejected input");
        }
        return texts.map(() => VECTOR);
      }
    });

    expect((await svc.enqueueMissing()).enqueued).toBe(2);
    await svc.drain(10000);
    expect((await get(S, db, good.id))?.bodyVec?.length).toBe(384);
    expect((await get(S, db, bad.id))?.bodyVec).toBeNull();
    const firstRound = poisonCalls;
    expect(firstRound).toBe(3);

    // Sweep after sweep inside the cooldown costs no provider call.
    for (let sweep = 0; sweep < 5; sweep++) {
      clock += 10 * 60 * 1000 - 1;
      if (clock - 1_000_000 >= EMBED_FAILURE_COOLDOWN_MS) break;
      expect((await svc.enqueueMissing()).enqueued).toBe(0);
    }
    await svc.drain(5000);
    expect(poisonCalls).toBe(firstRound);

    clock = 1_000_000 + EMBED_FAILURE_COOLDOWN_MS + 1000;
    expect((await svc.enqueueMissing()).enqueued).toBe(1);
    await svc.drain(10000);
    expect(poisonCalls).toBe(firstRound + 3);

    // The second failure doubles the wait.
    const secondFailure = clock;
    clock = secondFailure + EMBED_FAILURE_COOLDOWN_MS + 1000;
    expect((await svc.enqueueMissing()).enqueued).toBe(0);
    clock = secondFailure + 2 * EMBED_FAILURE_COOLDOWN_MS + 5000;
    expect((await svc.enqueueMissing()).enqueued).toBe(1);
    await svc.drain(10000);
  });

  it("gives an edited entity, and an owner's manual backfill, a fresh try", async () => {
    const bad = await note("poison", "rejected");
    let reject = true;
    const svc = new EmbeddingService(db, {
      embedBatchFn: async (texts) => {
        if (reject) throw new Error("provider rejected input");
        return texts.map(() => VECTOR);
      }
    });
    expect((await svc.enqueueMissing()).enqueued).toBe(1);
    await svc.drain(10000);
    expect((await svc.enqueueMissing()).enqueued).toBe(0);

    expect((await svc.enqueueMissing(100, { retryFailed: true })).enqueued).toBe(1);
    await svc.drain(10000);
    expect((await svc.enqueueMissing()).enqueued).toBe(0);

    reject = false;
    svc.enqueue(bad.id, "poison, now edited");
    await svc.drain(10000);
    expect((await get(S, db, bad.id))?.bodyVec?.length).toBe(384);
  });
});

describe("embedding worker: bounded sweep", () => {
  it("queues at most the limit per sweep and reads text only when a batch is taken", async () => {
    const total = 1150;
    await db.execute(sql`
      INSERT INTO entities (kind, title, body, actor_kind)
      SELECT 'note', 'row ' || g, 'original body ' || g, 'human' FROM generate_series(1, ${total}) g
    `);
    await db.execute(sql`INSERT INTO entities (kind, title, body, actor_kind) VALUES ('note', NULL, E' \n\t', 'human')`);

    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const batchSizes: number[] = [];
    const seen: string[] = [];
    const svc = new EmbeddingService(db, {
      embedBatchFn: async (texts) => {
        await gate;
        batchSizes.push(texts.length);
        seen.push(...texts);
        return texts.map(() => VECTOR);
      }
    });

    const first = await svc.enqueueMissing(700);
    expect(first).toEqual({ enqueued: 700, pendingCount: 700 });
    // Already waiting or in flight: a second sweep takes the next slice, not the same rows.
    const second = await svc.enqueueMissing(700);
    expect(second).toEqual({ enqueued: total - 700, pendingCount: total });

    const lastRowResult = await db.execute<{ id: string; title: string; body: string }>(
      sql`SELECT id, title, body FROM entities WHERE kind = 'note' AND title IS NOT NULL ORDER BY id DESC LIMIT 1`
    );
    const lastRow = lastRowResult.rows[0]!;

    // Text is read per batch, so an edit made while a row waits is what gets embedded.
    await db.execute(sql`UPDATE entities SET body = 'edited while queued' WHERE id = ${lastRow.id}`);
    release();
    await svc.drain(30000);

    expect(Math.max(...batchSizes)).toBeLessThanOrEqual(100);
    expect(batchSizes.reduce((a, b) => a + b, 0)).toBe(total);
    expect(seen).toContain(`${lastRow.title}\nedited while queued`);
    expect(seen).not.toContain(`${lastRow.title}\n${lastRow.body}`);
    const missing = await db.execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM entities WHERE body_vec IS NULL AND kind = 'note' AND title IS NOT NULL`
    );
    expect(missing.rows[0]?.n).toBe(0);
    // The blank row is never queued, so it cannot spin the sweep.
    expect((await svc.enqueueMissing()).enqueued).toBe(0);
  });

  it("drops queued work when embeddings are switched off instead of spinning", async () => {
    await db.execute(sql`
      INSERT INTO entities (kind, title, body, actor_kind)
      SELECT 'note', 'row ' || g, 'body', 'human' FROM generate_series(1, 150) g
    `);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const target = await provider((req, res, body) => {
      void gate.then(() => answerWithVectors(req, res, body));
    });
    await storeSettings({ provider: "openai_compatible", baseUrl: target.url, apiKey: "k" });
    const svc = new EmbeddingService(db, { allowPrivateUrls: true });
    await svc.reloadConfig();

    expect((await svc.enqueueMissing()).enqueued).toBe(150);
    await expect.poll(() => target.requests.length, { timeout: 5000 }).toBe(1);
    // Switched off while the first batch is with the provider and 50 rows wait.
    await db.execute(sql`UPDATE embedding_settings SET enabled = false WHERE id = 'default'`);
    expect((await svc.reloadConfig()).reason).toBe("disabled");
    release();

    await svc.drain(5000);
    expect(svc.pendingCount()).toBe(0);
    expect(target.requests.length).toBe(1);
  });
});

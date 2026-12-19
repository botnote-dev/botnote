import { and, eq, sql } from "drizzle-orm";
import type { Database } from "../db/client.js";
import {
  embeddingSettings,
  entities,
  VECTOR_DIMENSIONS,
  type EmbeddingSettings
} from "../db/schema.js";
import {
  DEFAULT_LOCAL_EMBEDDING_MODEL,
  invalidLocalModelError,
  isValidLocalModelId
} from "./embedding_models.js";
import { assertEmbeddingBaseUrl, systemResolve, type EmbeddingUrlPolicy } from "./embedding_url.js";
import type { Scope } from "./scope.js";
import type { UpdateEmbeddingSettingsInput } from "./types.js";

export const DEFAULT_EMBEDDING_PROVIDER = "openai";
export const DEFAULT_EMBEDDING_MODEL = "text-embedding-3-small";
export const EMBEDDING_SETTINGS_ID = "default";

export interface EmbeddingCoverage {
  totalCount: number;
  embeddedCount: number;
  missingCount: number;
}

function normalizeNullable(value: string | null | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function previewSecret(value: string | null | undefined): string | null {
  if (!value) return null;
  if (value.length <= 12) return "configured";
  return `${value.slice(0, 7)}...${value.slice(-4)}`;
}

function rowFilter(scope: Scope) {
  return and(
    eq(embeddingSettings.id, EMBEDDING_SETTINGS_ID),
    eq(embeddingSettings.workspaceId, scope.workspaceId)
  );
}

export async function getEmbeddingSettings(
  scope: Scope,
  db: Database["db"]
): Promise<EmbeddingSettings> {
  const [existing] = await db.select().from(embeddingSettings).where(rowFilter(scope)).limit(1);
  if (existing) return existing;

  await db
    .insert(embeddingSettings)
    .values({
      id: EMBEDDING_SETTINGS_ID,
      workspaceId: scope.workspaceId,
      enabled: true,
      provider: DEFAULT_EMBEDDING_PROVIDER,
      model: DEFAULT_EMBEDDING_MODEL,
      dimensions: VECTOR_DIMENSIONS
    })
    .onConflictDoNothing();

  const [created] = await db.select().from(embeddingSettings).where(rowFilter(scope)).limit(1);
  if (!created) throw new Error("embedding settings row missing after insert");
  return created;
}

/** Where requests (and the saved key) go: the custom base URL, or null for OpenAI itself. */
function destination(provider: string, baseUrl: string | null): string | null {
  return provider === "openai_compatible" ? baseUrl : null;
}

/** The model a provider switch lands on when the request names none. */
function modelAfterSwitch(provider: string, currentModel: string): string {
  if (provider === "local") return DEFAULT_LOCAL_EMBEDDING_MODEL;
  if (provider === "openai") return DEFAULT_EMBEDDING_MODEL;
  return currentModel;
}

const STRICT_URL_POLICY: EmbeddingUrlPolicy = { allowPrivate: false, resolve: systemResolve };

/**
 * A saved key belongs to the endpoint it was saved for. When the provider or
 * base URL change moves requests elsewhere, the key is dropped unless the
 * same request brings a new one, so nobody can point a stored key at a host
 * of their choosing. A new custom endpoint has to pass `urlPolicy` first.
 */
export async function updateEmbeddingSettings(
  scope: Scope,
  db: Database["db"],
  input: UpdateEmbeddingSettingsInput,
  urlPolicy: EmbeddingUrlPolicy = STRICT_URL_POLICY
): Promise<EmbeddingSettings> {
  const current = await getEmbeddingSettings(scope, db);
  const apiKey = normalizeNullable(input.apiKey);
  const baseUrl = normalizeNullable(input.baseUrl);
  const provider = input.provider ?? current.provider;
  const nextBaseUrl = baseUrl === undefined ? current.baseUrl : baseUrl;
  const target = destination(provider, nextBaseUrl);
  const moved = target !== destination(current.provider, current.baseUrl);
  if (moved && target) await assertEmbeddingBaseUrl(target, urlPolicy);
  const model =
    input.model?.trim() ||
    (provider !== current.provider ? modelAfterSwitch(provider, current.model) : current.model);
  if (provider === "local" && !isValidLocalModelId(model)) throw invalidLocalModelError(model);
  const set = {
    enabled: input.enabled ?? current.enabled,
    provider,
    model,
    baseUrl: nextBaseUrl,
    apiKey: apiKey !== undefined ? apiKey : moved ? null : current.apiKey,
    dimensions: VECTOR_DIMENSIONS
  };

  const [updated] = await db
    .update(embeddingSettings)
    .set(set)
    .where(rowFilter(scope))
    .returning();
  if (!updated) throw new Error("embedding settings update returned no row");
  return updated;
}

export async function embeddingCoverage(
  scope: Scope,
  db: Database["db"]
): Promise<EmbeddingCoverage> {
  const [row] = (
    await db.execute<{
      total_count: string | number;
      embedded_count: string | number;
      missing_count: string | number;
    }>(sql`
      SELECT
        count(*)::int AS total_count,
        count(body_vec)::int AS embedded_count,
        count(*) FILTER (WHERE body_vec IS NULL)::int AS missing_count
      FROM ${entities}
      WHERE workspace_id = ${scope.workspaceId}::uuid
        AND length(btrim(coalesce(title, '') || coalesce(body, ''), E' \n\r\t')) > 0
    `)
  ).rows;

  return {
    totalCount: Number(row?.total_count ?? 0),
    embeddedCount: Number(row?.embedded_count ?? 0),
    missingCount: Number(row?.missing_count ?? 0)
  };
}

/**
 * Drop every stored entity vector in the workspace, so the worker embeds them
 * again with the configured model. Workspace-wide on purpose, like
 * `embeddingCoverage`: it is the owner's maintenance of the search index, it
 * reveals no content, and every row is rebuilt from its own text.
 */
export async function clearEmbeddings(scope: Scope, db: Database["db"]): Promise<number> {
  const result = await db.execute(sql`
    UPDATE ${entities}
    SET body_vec = NULL
    WHERE workspace_id = ${scope.workspaceId}::uuid
      AND body_vec IS NOT NULL
  `);
  return result.rowCount ?? 0;
}

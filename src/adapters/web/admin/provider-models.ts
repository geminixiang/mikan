import { createHash } from "node:crypto";
import type { Api, Model } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { MikanModels } from "../../../harness/models.js";
import { parseJsonSchemaValue } from "../../../file-guards.js";

interface AdminModelAccessStatus {
  status: "available" | "unverified";
}

const CACHE_TTL_MS = 5 * 60 * 1000;
const PROBE_TIMEOUT_MS = 3000;

interface ProviderModelsCacheEntry {
  expiresAt: number;
  modelIds: Set<string>;
}

const providerModelsCache = new Map<string, ProviderModelsCacheEntry>();

const ModelListSchema = Type.Object({
  data: Type.Optional(Type.Array(Type.Object({ id: Type.Optional(Type.Unknown()) }))),
});

export async function resolveAdminModelAccessStatuses(
  registry: MikanModels,
  models: readonly Model<Api>[],
): Promise<Map<string, AdminModelAccessStatus>> {
  const result = new Map<string, AdminModelAccessStatus>();
  const byProvider = new Map<string, Model<Api>[]>();
  for (const model of models) {
    const group = byProvider.get(model.provider) ?? [];
    group.push(model);
    byProvider.set(model.provider, group);
  }

  await Promise.all(
    [...byProvider].map(async ([provider, providerModels]) => {
      const ids = await fetchProviderModelIds(registry, provider, providerModels);
      for (const model of providerModels) {
        result.set(`${model.provider}/${model.id}`, {
          status: ids && (ids.size === 0 || ids.has(model.id)) ? "available" : "unverified",
        });
      }
    }),
  );

  return result;
}

async function fetchProviderModelIds(
  registry: MikanModels,
  provider: string,
  models: readonly Model<Api>[],
): Promise<Set<string> | undefined> {
  if (provider !== "openai" && provider !== "anthropic") return new Set<string>();
  const [baseUrl, ...otherRoutes] = new Set(models.map((model) => model.baseUrl));
  if (!baseUrl || otherRoutes.length || !URL.canParse(baseUrl)) return undefined;
  const endpoint = new URL(baseUrl);
  const prefix = endpoint.pathname.replace(/\/+$/, "");
  endpoint.pathname = `${prefix}${provider === "anthropic" && !prefix.endsWith("/v1") ? "/v1" : ""}/models`;

  const apiKey = await registry.getApiKeyForProvider(provider);
  if (!apiKey) return new Set<string>();

  const cacheKey = `${provider}:${endpoint.href}:${hashApiKey(apiKey)}`;
  const cached = providerModelsCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.modelIds;

  try {
    const headers: Record<string, string> =
      provider === "openai"
        ? { Authorization: `Bearer ${apiKey}` }
        : { "anthropic-version": "2023-06-01", "x-api-key": apiKey };
    const response = await fetch(endpoint.href, {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (!response.ok) return undefined;
    const body = parseJsonSchemaValue(
      await response.text(),
      ModelListSchema,
      (detail) => `${provider} models response is malformed: ${detail}`,
    );
    const modelIds = new Set(
      body.data
        ?.map((model) => model.id)
        .filter((id): id is string => typeof id === "string" && id.length > 0),
    );
    providerModelsCache.set(cacheKey, { expiresAt: Date.now() + CACHE_TTL_MS, modelIds });
    return modelIds;
  } catch {
    return undefined;
  }
}

function hashApiKey(apiKey: string): string {
  return createHash("sha256").update(apiKey).digest("hex").slice(0, 16);
}

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveAdminModelAccessStatuses } from "../adapters/web/admin/provider-models.js";
import { defaultModelsJsonPath, MikanModels } from "../harness/models.js";
import { describe, expect, onTestFinished, test, vi } from "vitest";

function withTempRegistry(config?: unknown): MikanModels {
  const dir = mkdtempSync(join(tmpdir(), "mikan-model-registry-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  if (config !== undefined) writeFileSync(join(dir, "models.json"), JSON.stringify(config));
  return MikanModels.create({
    modelsJsonPath: join(dir, "models.json"),
  });
}

describe("MikanModels.resolve", () => {
  test("resolves custom models from models.json", () => {
    const registry = withTempRegistry({
      providers: {
        "agent-model": {
          api: "openai-completions",
          apiKey: "dev",
          baseUrl: "http://localhost:8080/v1",
          compat: {
            supportsDeveloperRole: false,
            maxTokensField: "max_tokens",
            supportsStore: false,
          },
          models: [
            {
              id: "claude-opus-4-7",
              name: "Claude Opus 4.7",
              input: ["text", "image"],
              reasoning: true,
            },
          ],
        },
      },
    });

    const model = registry.resolve("agent-model", "claude-opus-4-7");

    expect(model.provider).toBe("agent-model");
    expect(model.id).toBe("claude-opus-4-7");
    expect(model.api).toBe("openai-completions");
    expect(model.baseUrl).toBe("http://localhost:8080/v1");
  });

  test("maps a production-shaped provider entry field-for-field (maxOutputTokens alias)", () => {
    const registry = withTempRegistry({
      providers: {
        "agent-model": {
          api: "openai-completions",
          apiKey: "k",
          baseUrl: "http://10.0.0.1:8080/v1",
          compat: {
            supportsDeveloperRole: false,
            maxTokensField: "max_completion_tokens",
            supportsStore: false,
            supportsUsageInStreaming: true,
          },
          models: [
            {
              id: "chatgpt-gpt-5.5",
              name: "GPT-5.5",
              input: ["text", "image"],
              reasoning: true,
              thinkingLevelMap: { xhigh: "xhigh", minimal: "low" },
              contextWindow: 272000,
              maxOutputTokens: 128000,
              cost: { input: 5.0, output: 30.0, cacheRead: 0.5, cacheWrite: 0 },
            },
          ],
        },
      },
    });

    const model = registry.resolve("agent-model", "chatgpt-gpt-5.5");
    expect(model.maxTokens).toBe(128000);
    expect(model.contextWindow).toBe(272000);
    expect(model.thinkingLevelMap).toEqual({ xhigh: "xhigh", minimal: "low" });
    expect(model.compat).toMatchObject({ maxTokensField: "max_completion_tokens" });
    expect(model.cost.input).toBe(5.0);
  });

  test("throws a clear error for unknown models", () => {
    const dir = mkdtempSync(join(tmpdir(), "mikan-empty-model-registry-"));
    try {
      const registry = MikanModels.create({
        modelsJsonPath: join(dir, "models.json"),
      });

      expect(() => registry.resolve("missing", "model")).toThrow('Unknown model "missing/model"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("MikanModels.getApiKeyForProvider", () => {
  test("resolves provider auth without enumerating models and tolerates auth failure", async () => {
    const registry = withTempRegistry({
      providers: {
        custom: {
          api: "openai-completions",
          apiKey: "custom-key",
          models: [{ id: "custom-model" }],
        },
      },
    });
    const models = registry.models;
    const getModels = vi.spyOn(models, "getModels");
    const getAuth = vi.spyOn(models, "getAuth");

    await expect(registry.getApiKeyForProvider("custom")).resolves.toBe("custom-key");
    expect(getAuth).toHaveBeenCalledWith("custom");
    expect(getModels).not.toHaveBeenCalled();
    await expect(registry.getApiKeyForProvider("missing")).resolves.toBeUndefined();

    getAuth.mockRejectedValueOnce(new Error("auth check failed"));
    await expect(registry.getApiKeyForProvider("custom")).resolves.toBeUndefined();
  });
});

describe("MikanModels built-in catalog", () => {
  test("resolves the onboarding default model and its lazy provider adapter", async () => {
    const registry = withTempRegistry();
    const model = registry.resolve("anthropic", "claude-sonnet-4-6");
    expect(model.provider).toBe("anthropic");
    expect(model.id).toBe("claude-sonnet-4-6");

    const { anthropicMessagesApi } =
      await import("@earendil-works/pi-ai/api/anthropic-messages.lazy");
    expect(typeof anthropicMessagesApi).toBe("function");
  });

  test("exposes every lazy provider api subpath the harness imports", async () => {
    const modules = await Promise.all([
      import("@earendil-works/pi-ai/api/anthropic-messages.lazy"),
      import("@earendil-works/pi-ai/api/azure-openai-responses.lazy"),
      import("@earendil-works/pi-ai/api/google-generative-ai.lazy"),
      import("@earendil-works/pi-ai/api/mistral-conversations.lazy"),
      import("@earendil-works/pi-ai/api/openai-completions.lazy"),
      import("@earendil-works/pi-ai/api/openai-responses.lazy"),
    ]);
    for (const module of modules) {
      const factory = Object.values(module)[0];
      expect(typeof factory).toBe("function");
    }
  });
});

describe("MikanModels built-in provider override", () => {
  test("a models.json entry with only baseUrl and apiKey sends a built-in classifier there with that key", async () => {
    const previous = process.env.TYPESAFE_API_KEY;
    delete process.env.TYPESAFE_API_KEY;
    try {
      const registry = withTempRegistry({
        providers: {
          typesafe: { baseUrl: "https://gateway.example.com/v1", apiKey: "gateway-key" },
        },
      });
      const jev = registry.models.getModelOfType("classifier", "typesafe", "jev-latest");

      expect(registry.getError()).toBeUndefined();
      expect(jev?.baseUrl).toBe("https://gateway.example.com/v1");
      expect((await registry.models.getAuth(jev!))?.auth.apiKey).toBe("gateway-key");
    } finally {
      if (previous !== undefined) process.env.TYPESAFE_API_KEY = previous;
    }
  });
});

describe("admin model discovery", () => {
  test.each(["anthropic", "openai"])(
    "%s probes only the configured model route, including after it changes",
    async (provider) => {
      const fetchMock = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async () => Response.json({ data: [] }));
      try {
        for (const host of ["first.example.com", "second.example.com"]) {
          const baseUrl = `https://${host}/gateway/v1`;
          const registry = withTempRegistry({
            providers: { [provider]: { baseUrl, apiKey: "example-key" } },
          });
          const models = registry.models.getModels(provider);
          expect(models.length).toBeGreaterThan(0);
          await resolveAdminModelAccessStatuses(registry, [...models]);
          expect(fetchMock.mock.lastCall?.[0]).toBe(`${baseUrl}/models`);
          expect(fetchMock.mock.lastCall?.[1]?.redirect).toBe("error");
          fetchMock.mockClear();
          const statuses = await resolveAdminModelAccessStatuses(registry, [
            ...models,
            { ...models[0]!, baseUrl: "https://other.example.com" },
          ]);
          expect(fetchMock).not.toHaveBeenCalled();
          expect([...statuses.values()].every(({ status }) => status === "unverified")).toBe(true);
        }
      } finally {
        fetchMock.mockRestore();
      }
    },
  );
});

describe("MikanModels.getAvailable", () => {
  test("delegates provider filtering and isolates one provider failure", async () => {
    const registry = withTempRegistry({
      providers: {
        available: {
          api: "openai-completions",
          apiKey: "available-key",
          models: [{ id: "available-model", name: "Available", input: ["text"] }],
        },
        broken: {
          api: "openai-completions",
          apiKey: "broken-key",
          models: [{ id: "broken-model", name: "Broken", input: ["text"] }],
        },
      },
    });
    const models = registry.models;
    const availableModel = registry.resolve("available", "available-model");
    const getAvailable = vi.spyOn(models, "getAvailable").mockImplementation((providerId) => {
      if (providerId === "broken") return Promise.reject(new Error("auth check failed"));
      if (providerId === "available") return Promise.resolve([availableModel]);
      return Promise.resolve([]);
    });

    const available = await registry.getAvailable();

    expect(available).toContain(availableModel);
    expect(available.some((model) => model.provider === "broken")).toBe(false);
    expect(getAvailable).toHaveBeenCalledWith("available");
    expect(getAvailable).toHaveBeenCalledWith("broken");
  });
});

describe("defaultModelsJsonPath", () => {
  test("lives in the given state directory, not ~/.mikan", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "mikan-model-state-"));
    vi.stubEnv("HOME", join(stateDir, "home"));
    try {
      expect(defaultModelsJsonPath(stateDir)).toBe(join(stateDir, "models.json"));
    } finally {
      vi.unstubAllEnvs();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

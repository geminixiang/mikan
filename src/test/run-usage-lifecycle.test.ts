import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAssistantMessageEventStream,
  createProvider,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type MutableModels,
  type Provider,
} from "@earendil-works/pi-ai";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { expect, test, vi } from "vitest";
import { MikanModels } from "../harness/models.js";
import { MikanAgentSession } from "../harness/session.js";
import { createOfficeAddress } from "../office/index.js";
import { SessionStore } from "../sessions/session-store.js";
import { createWorkspace } from "./workspace-fixture.js";

const checkpoint = "checkpoint";

function usageProvider() {
  const faux = fauxProvider();
  const responses = [
    { cacheWrite1h: undefined, tool: false },
    { cacheWrite1h: 9, tool: false },
    { cacheWrite1h: undefined, tool: false },
    { cacheWrite1h: 7, tool: true },
    { cacheWrite1h: undefined, tool: true },
    { cacheWrite1h: 3, tool: false },
  ];
  const stream: Provider["streamSimple"] = (model) => {
    const response = responses.shift();
    if (!response) throw new Error("Unexpected model request");
    const reason = response.tool ? "toolUse" : "stop";
    const message = {
      ...fauxAssistantMessage(response.tool ? fauxToolCall(checkpoint, {}) : "done", {
        stopReason: reason,
      }),
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 20,
        output: 5,
        cacheRead: 0,
        cacheWrite: 10,
        cacheWrite1h: response.cacheWrite1h,
        reasoning: response.cacheWrite1h === undefined ? undefined : 2,
        totalTokens: 35,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    };
    const events = createAssistantMessageEventStream();
    events.push({ type: "done", reason, message });
    return events;
  };
  return {
    model: faux.getModel(),
    provider: createProvider({
      id: faux.provider.id,
      auth: faux.provider.auth,
      models: faux.models,
      api: { stream, streamSimple: stream },
    }),
  };
}

test("run stats count optional usage breakdowns once across Pi updates", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mikan-usage-lifecycle-"));
  try {
    const office = createWorkspace({
      root: join(dir, "workspace"),
      stateDir: join(dir, "state"),
    }).office(createOfficeAddress("slack", "CUSAGE"));
    const key = office.address.conversationId;
    const store = await SessionStore.open(office, key);
    try {
      const models = MikanModels.create({ modelsJsonPath: join(dir, "models.json") });
      const { model, provider } = usageProvider();
      (models.models as MutableModels).setProvider(provider);
      const samples: (number | undefined)[] = [];
      const tool: ToolRegistration = {
        name: checkpoint,
        description: "Wait for the session to observe this response's usage",
        parameters: { type: "object", properties: {} },
        execute: async () => {
          const expectedTokens = samples.length === 0 ? 35 : 70;
          await vi.waitFor(() => expect(session.getLastRunStats().tokens).toBe(expectedTokens));
          samples.push(session.getLastRunStats().usage.cacheWrite1h);
          return { output: [{ type: "text", text: "Observed" }], details: {} };
        },
      };
      const session = new MikanAgentSession({
        model,
        thinkingLevel: "off",
        tools: [tool],
        models,
        sessionStore: store,
        settings: { compaction: { enabled: false } },
      });

      await session.prompt("No extra usage breakdown");
      expect(session.getLastRunStats().usage).not.toHaveProperty("cacheWrite1h");
      await session.prompt("Record earlier usage");
      const earlier = session.getLastRunStats().usage.cacheWrite1h;
      await session.prompt("No new breakdown after earlier writes");
      const unreported = session.getLastRunStats();
      expect(unreported.tokens).toBe(35);
      expect(unreported.usage).not.toHaveProperty("cacheWrite1h");
      expect(unreported.usage).not.toHaveProperty("reasoning");
      expect(await SessionStore.spend(office, key)).toMatchObject({
        usage: { cacheWrite1h: 9, reasoning: 2, totalTokens: 105 },
      });
      await session.prompt("Take two steps, then finish", { budget: { maxTokens: 106 } });

      expect(await SessionStore.spend(office, key)).toMatchObject({
        usage: { cacheWrite1h: 19, reasoning: 6, cacheWrite: 60, totalTokens: 210 },
      });
      const stats = session.getLastRunStats();
      expect(stats).toMatchObject({
        status: "completed",
        tokens: 105,
        usage: { cacheWrite: 30, reasoning: 4 },
      });
      expect(stats.budgetExceededReason).toBeUndefined();
      expect([earlier, ...samples, stats.usage.cacheWrite1h]).toEqual([9, 7, 7, 10]);
    } finally {
      await store.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

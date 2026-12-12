import { historyReader } from "./fixtures/history-reader.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { Api, Model, MutableModels } from "@earendil-works/pi-ai";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { MikanAgentSession } from "../harness/session.js";
import { MikanModels } from "../harness/models.js";
import { FixtureChatHistory as ChatHistorySync } from "./fixtures/history-session.js";
import { isCommandText } from "../adapters/commands/manifest.js";
import { createOfficeAddress } from "../office/index.js";
import { contextMessages, openSessionAt } from "./session-context.js";
import { createWorkspace } from "./workspace-fixture.js";

test("the run after a busy tool receives and answers the queued token, not the previous prompt", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mikan-slack-busy-regression-"));
  const office = createWorkspace({ root: dir, stateDir: join(dir, "state") }).office(
    createOfficeAddress("slack", "C1"),
  );
  mkdirSync(office.dir, { recursive: true });
  const store = await openSessionAt(join(dir, "session.jsonl"));
  try {
    const models = MikanModels.create({ modelsJsonPath: join(dir, "models.json") });
    const faux = fauxProvider();
    (models.models as MutableModels).setProvider(faux.provider);
    const busy = "QA_BUSY_1789148623670";
    const queued = "QA_QUEUED_1789148623670";
    const requested: string[] = [];
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("busy", {}), { stopReason: "toolUse" }),
      fauxAssistantMessage(busy),
      (context) => {
        const latest = context.messages.findLast((message) => message.role === "user");
        const text = JSON.stringify(latest);
        requested.push(text);
        return fauxAssistantMessage(text.includes(queued) ? queued : busy);
      },
    ]);
    const tool: ToolRegistration = {
      name: "busy",
      description: "Deterministic completed busy task",
      parameters: Type.Object({}),
      execute: async () => ({ output: [{ type: "text", text: "done" }], details: {} }),
    };
    const session = new MikanAgentSession({
      systemPrompt: "Reply with the current user token.",
      model: faux.getModel() as Model<Api>,
      thinkingLevel: "off",
      tools: [tool],
      models,
      sessionStore: store,
    });
    const sync = new ChatHistorySync({ isCommandText });
    const entries = [
      {
        date: new Date().toISOString(),
        ts: "1000.1",
        user: "U1",
        text: `Use busy, then reply ${busy}`,
        isMessagingBot: false,
      },
      {
        date: new Date().toISOString(),
        ts: "1000.2",
        user: "U1",
        text: `Reply ${queued}`,
        isMessagingBot: false,
      },
    ];
    writeFileSync(office.logPath, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    await sync.syncSessionManager({
      office,
      chat: historyReader(office),
      sessionKey: "C1",
      sessionManager: store,
      currentMessageId: "1000.1",
    });
    await session.prompt(`Use busy, then reply ${busy}`);
    await sync.syncSessionManager({
      office,
      chat: historyReader(office),
      sessionKey: "C1",
      sessionManager: store,
      currentMessageId: "1000.2",
    });
    await session.prompt(`Reply ${queued}`);
    expect(requested).toHaveLength(1);
    expect(requested[0]).toContain(queued);
    expect(
      JSON.stringify(
        (await contextMessages(session)).findLast((message) => message.role === "assistant"),
      ),
    ).toContain(queued);
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

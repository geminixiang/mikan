import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { ROOT_CONVERSATION_ID, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { createSandboxTools } from "../harness/tools/pi-tools.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished, expect, test, vi } from "vitest";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { Api, Model, MutableModels, TranscriptContext } from "@earendil-works/pi-ai";
import { MikanAgentSession } from "../harness/session.js";
import { MikanModels } from "../harness/models.js";
import { createSubagentTool } from "../harness/tools/subagent.js";
import type { MikanToolContext } from "../harness/types.js";
import { createOfficeAddress } from "../office/index.js";

import { SessionStore } from "../sessions/session-store.js";
import { createWorkspace } from "./workspace-fixture.js";

const delegate = (...tasks: string[]) =>
  fauxAssistantMessage(
    tasks.map((task) => fauxToolCall("subagent", { label: task, task })),
    { stopReason: "toolUse" },
  );

const toolResults = (context: TranscriptContext) =>
  context.messages.filter((message) => message.role === "toolResult").map((m) => JSON.stringify(m));

test("a managed DM delegates only coding tools under the current receipt and instance", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mikan-dm-child-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const models = MikanModels.create({ modelsJsonPath: join(dir, "models.json") });
  const faux = fauxProvider();
  (models.models as MutableModels).setProvider(faux.provider);
  const office = createWorkspace({
    root: join(dir, "workspace"),
    stateDir: join(dir, "state"),
  }).office(createOfficeAddress("slack", "D1"));
  const store = await SessionStore.open(office, "D1");
  const env = new NodeExecutionEnv({ cwd: dir });
  const toolContext: MikanToolContext = { env: () => env };
  const session = new MikanAgentSession({
    model: faux.getModel() as Model<Api>,
    models,
    sessionStore: store,
    tools: [createSubagentTool(toolContext), ...createSandboxTools()],
    toolContext,
    thinkingLevel: "off",
    systemPrompt: "parent",
  });
  toolContext.subagents = session.subagentHost();
  const fence = {
    instance: store.getSessionId(),
    workId: "private-work",
    conversation: ROOT_CONVERSATION_ID,
    current: () => true,
    claim: () => "refused",
    acknowledge: () => false,
    resume: false,
  };
  const check = store.ownsToolInvocation.bind(store);
  const denied: boolean[] = [];
  let sibling: ToolExecutionApi | undefined;
  vi.spyOn(store, "ownsToolInvocation").mockImplementation(async (claim, api, ctx, name) => {
    if (api.conversationId !== fence.conversation) {
      if (sibling) {
        denied.push(
          await check(claim, { ...api, conversationId: sibling.conversationId }, ctx, name),
          await check(claim, { ...api, taskId: sibling.taskId }, ctx, name),
        );
      }
      sibling = api;
      denied.push(
        await check(claim, api, ctx, "attach"),
        await check(claim, api, ctx, "subagent"),
        await check(claim, { ...api, caller: "tools" }, ctx, name),
        await check({ ...claim, workId: "other-work" }, api, ctx, name),
        await check({ ...claim, instance: "old" }, api, ctx, name),
      );
    }
    return check(claim, api, ctx, name);
  });
  let result: string[] = [];
  faux.setResponses([
    delegate("write a file"),
    fauxAssistantMessage(fauxToolCall("write", { path: "child.txt", content: "child data" }), {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage("written"),
    delegate("read the file"),
    fauxAssistantMessage(fauxToolCall("read", { path: "child.txt" }), { stopReason: "toolUse" }),
    (ctx) => ((result = toolResults(ctx)), fauxAssistantMessage("child finished")),
    fauxAssistantMessage("done"),
  ]);
  try {
    await session.prompt("delegate", { requestId: fence.workId, taskFence: fence });
    expect(result.at(-1)).toContain("child data");
    expect(readFileSync(join(dir, "child.txt"), "utf8")).toBe("child data");
    expect(denied).toEqual(Array(12).fill(false));
  } finally {
    await store.close();
  }
});

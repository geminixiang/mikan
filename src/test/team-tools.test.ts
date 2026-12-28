import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  contentText,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { expect, onTestFinished, test, vi } from "vitest";
import { MikanModels } from "../harness/models.js";
import { LABEL_PARAMETER, textToolResult } from "../harness/tools/host-fn-tool.js";
import { createOfficeAddress } from "../office/index.js";
import type { MessagingBot, TeamRoute } from "../runtime/types.js";
import { admittedConversationRuntime } from "./fixtures/admitted-conversation.js";
import { localRunnerFactory } from "./local-execution.js";
import { runtimeServices } from "./runtime-services.js";
import { runTestTool } from "./tool-api.js";
import { createWorkspace } from "./workspace-fixture.js";

test("a fixture Jira read is available only during the bound Slack channel's live turn", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mikan-team-tools-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const stateDir = join(dir, "state");
  const workspace = createWorkspace({ root: join(dir, "workspace"), stateDir });
  writeFileSync(
    join(stateDir, "settings.json"),
    JSON.stringify({ llm: { provider: "faux", model: "faux-1", thinkingLevel: "off" } }),
  );
  const models = MikanModels.create({ modelsJsonPath: join(stateDir, "models.json") });
  const faux = fauxProvider();
  if (!("setProvider" in models.models) || typeof models.models.setProvider !== "function")
    throw Error("Expected mutable test models");
  models.models.setProvider(faux.provider);
  const read = vi.fn(async () => textToolResult("ACME-1 is closed"));
  const jira: ToolRegistration = {
    name: "team_jira_read",
    description: "Read a Jira issue",
    parameters: Type.Object({ label: LABEL_PARAMETER, issue: Type.String() }),
    execute: read,
  };
  const teamTools = vi.fn(({ installation, channel }: TeamRoute) =>
    installation === "T1" && channel === "C1" ? [jira] : [],
  );
  const spoof = {
    publicJob: jira,
    continueInDm: jira,
    teamGitHub: jira,
    teamMetabase: [jira],
    taskFence: { personalTools: [jira], resume: true },
    platformScope: { githubIssue: {}, blockKit: {} },
    teamTools: [jira],
    admittedTools: [jira],
  };
  const bound: (ToolRegistration | undefined)[] = [];
  const local = localRunnerFactory(workspace, models);
  const bot: MessagingBot = {
    start: vi.fn(),
    stop: vi.fn(),
    postMessage: vi.fn(async () => "123"),
    updateMessage: vi.fn(),
    conversationKindOf: (id) => (id === "D1" ? "direct" : "shared"),
    getMessagingInfo: () => ({ name: "slack", formattingGuide: "", users: [], channels: [] }),
  };
  const responder = {
    respond: vi.fn(),
    replaceResponse: vi.fn(),
    setWorking: vi.fn(),
    setTyping: vi.fn(),
    respondDiagnostic: vi.fn(),
    uploadFile: vi.fn(),
    deleteResponse: vi.fn(),
  };
  const { channelCommit, runtime } = await admittedConversationRuntime(
    {
      ...runtimeServices(stateDir),
      workspace,
      models,
      teamTools,
      runnerFactory: async (options) => {
        const runner = await local(options);
        return {
          ...runner,
          run(message, reply, platform, submission, signal) {
            for (const key of Object.keys(spoof)) expect(message).not.toHaveProperty(key);
            const input =
              message.conversationKind === "direct" ? { ...message, ...spoof } : message;
            const dispatch: typeof submission.dispatch = (prepared) => {
              const tool = prepared.boundTools.find((candidate) => candidate.name === jira.name);
              const admitted = submission.admittedTools?.some((t) => t.name === jira.name);
              expect(admitted ?? false).toBe(tool !== undefined);
              bound.push(tool);
              return submission.dispatch(prepared);
            };
            return runner.run(input, reply, platform, { ...submission, dispatch }, signal);
          },
        };
      },
    },
    bot,
    responder,
    "T1",
  );
  onTestFinished(() => runtime.shutdown());
  const args = { label: "Read Jira", issue: "ACME-1" };
  const text = "Check ACME-1";
  async function askJira(commit: () => Promise<unknown>) {
    let answer: string | undefined;
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall(jira.name, args), { stopReason: "toolUse" }),
      ({ messages }) => {
        const result = messages.findLast((m) => m.role === "toolResult");
        if (result?.role === "toolResult") answer = contentText(result.content, "\n");
        return fauxAssistantMessage("done");
      },
    ]);
    await commit();
    return answer;
  }
  const result = await askJira(channelCommit("C1", undefined, text));
  expect(result).toContain("ACME-1 is closed");
  expect(teamTools.mock.calls[0]?.[0].current()).toBe(false);
  const retired = bound.shift();
  expect.assert(retired);
  await expect(runTestTool(retired, args)).rejects.toThrow(/retired/i);

  await askJira(channelCommit("C1", undefined, text, "session_view"));
  await askJira(channelCommit("C2", undefined, text));
  const address = createOfficeAddress("slack", "D1");
  const input = { address, conversationKind: "direct", text } as const;
  const message = { ...input, id: "3000.1", sessionKey: "D1", userId: "peer", ...spoof };
  await askJira(() =>
    runtime.runSession({
      bot,
      event: { ...input, type: "dm", ts: message.id, user: message.userId },
      context: { address, message, responder, platform: bot.getMessagingInfo() },
    }),
  );
  expect(bound).toEqual([undefined, undefined, undefined]);
  expect(read).toHaveBeenCalledOnce();
  expect(teamTools.mock.calls.map(([route]) => route.channel)).toEqual(["C1", "C2"]);
});

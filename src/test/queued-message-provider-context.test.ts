import { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  contentText,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import type { Context, MutableModels } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { connectNativeReceipts } from "../adapters/native-receipts.js";
import type { ConnectNativeSource } from "../adapters/types.js";
import { createIdentity } from "../identity/index.js";
import type { Cause, VerifiedInteraction } from "../identity/types.js";
import { storedOfficeRecords } from "../office/scope.js";
import { startTurnJournal } from "../runtime/turn-journal.js";
import { installSessionStorage } from "../sessions/session-store.js";
import { createGlobalSettingsFile } from "../settings/index.js";
import type {
  ConversationContext,
  ConversationEvent,
  ConversationResponder,
  MessagingBot,
  MessagingInfo,
} from "../runtime/types.js";
import { MikanModels } from "../harness/models.js";
import { createOfficeAddress } from "../office/index.js";
import { createConversationRuntime } from "../runtime/conversation-runtime.js";
import { runtimeServices } from "./runtime-services.js";
import { localRunnerFactory } from "./local-execution.js";
import { createWorkspace, settingsStore } from "./workspace-fixture.js";

const BUSY_TEXT = "busy-queue e2e: run `sleep 10`, then reply with this token: QA_BUSY_TOKEN";
const QUEUED_TEXT = "queue test: reply with this token directly: QA_QUEUED_TOKEN";
const testAddress = createOfficeAddress("slack", "C123");

let workingDir: string;
let conversationDir: string;

beforeEach(() => {
  vi.clearAllMocks();
  workingDir = join(
    tmpdir(),
    `mikan-queued-provider-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  const stateDir = join(workingDir, "state");
  mkdirSync(stateDir, { recursive: true });
  createGlobalSettingsFile(settingsStore(stateDir));
  conversationDir = createWorkspace({ root: workingDir, stateDir }).office(testAddress).ensure();
});

afterEach(() => {
  if (existsSync(workingDir)) rmSync(workingDir, { recursive: true, force: true });
});

const testPlatform: MessagingInfo = {
  name: "slack",
  formattingGuide: "",
  channels: [],
  users: [],
  trustModel: "membership",
};

const bot: MessagingBot = {
  start: vi.fn().mockResolvedValue(undefined),
  stop: vi.fn().mockResolvedValue(undefined),
  postMessage: vi.fn().mockResolvedValue("TS"),
  updateMessage: vi.fn().mockResolvedValue(undefined),
  conversationKindOf: () => "shared",
  getMessagingInfo: vi.fn().mockReturnValue(testPlatform),
};

function logMessage(entry: {
  ts: string;
  text: string;
  isMessagingBot: boolean;
  date: string;
}): void {
  appendFileSync(
    join(conversationDir, "log.jsonl"),
    `${JSON.stringify({ user: entry.isMessagingBot ? "bot" : "U1", userName: entry.isMessagingBot ? undefined : "alice", ...entry })}\n`,
    "utf-8",
  );
}

function makeResponder(onFinalResponse?: () => void): ConversationResponder {
  return {
    respond: vi.fn().mockResolvedValue(undefined),
    replaceResponse: vi.fn().mockImplementation(async () => onFinalResponse?.()),
    respondDiagnostic: vi.fn().mockResolvedValue(undefined),
    setTyping: vi.fn().mockResolvedValue(undefined),
    setWorking: vi.fn().mockResolvedValue(undefined),
    uploadFile: vi.fn().mockResolvedValue(undefined),
    deleteResponse: vi.fn().mockResolvedValue(undefined),
  };
}

function makeEventAndContext(
  ts: string,
  text: string,
  responder: ConversationResponder,
): { event: ConversationEvent; context: ConversationContext } {
  const event: ConversationEvent = {
    address: testAddress,
    type: "message",
    conversationKind: "shared",
    ts,
    user: "U1",
    text,
    sessionKey: "C123",
  };
  return {
    event,
    context: {
      address: testAddress,
      message: {
        address: testAddress,
        id: ts,
        sessionKey: "C123",
        conversationKind: "shared",
        userId: "U1",
        userName: "alice",
        text,
        attachments: [],
      },
      responder,
      platform: testPlatform,
    },
  };
}

function createFauxModels(): { models: MikanModels; faux: ReturnType<typeof fauxProvider> } {
  const stateDir = join(workingDir, "state");
  writeFileSync(
    join(stateDir, "settings.json"),
    JSON.stringify({
      llm: { provider: "faux", model: "faux-1", thinkingLevel: "off" },
      sandbox: { workspace: { doorPolicy: "trusted", layout: "full" } },
    }),
  );
  const models = MikanModels.create({ modelsJsonPath: join(stateDir, "models.json") });
  const faux = fauxProvider();
  (models.models as MutableModels).setProvider(faux.provider);
  return { models, faux };
}

function userTextsOf(context: Context): string[] {
  return context.messages
    .filter((message) => message.role === "user")
    .map((message) =>
      typeof message.content === "string"
        ? message.content
        : message.content.map((part) => (part.type === "text" ? part.text : "")).join("\n"),
    );
}

describe("queued message provider context", () => {
  test("the queued turn's last provider-facing user message is the queued one", async () => {
    const { models, faux } = createFauxModels();
    const workspace = createWorkspace({ root: workingDir, stateDir: join(workingDir, "state") });
    const runtime = createConversationRuntime({
      models,
      ...runtimeServices(workspace.stateDir),
      runnerFactory: localRunnerFactory(workspace, models),
    });

    const captured: Context[] = [];
    let busyStarted = false;
    let releaseBusy!: () => void;
    const busyGate = new Promise<void>((resolve) => (releaseBusy = resolve));

    faux.setResponses([
      async (context) => {
        captured.push(structuredClone(context));
        busyStarted = true;
        await busyGate;
        return fauxAssistantMessage("QA_BUSY_TOKEN");
      },
      async (context) => {
        captured.push(structuredClone(context));
        return fauxAssistantMessage("QA_QUEUED_TOKEN");
      },
    ]);

    logMessage({
      ts: "1000.0003",
      text: BUSY_TEXT,
      isMessagingBot: false,
      date: "2026-05-01T00:00:02.000Z",
    });
    const busy = makeEventAndContext(
      "1000.0003",
      BUSY_TEXT,
      makeResponder(() =>
        logMessage({
          ts: "1000.0005",
          text: "QA_BUSY_TOKEN",
          isMessagingBot: true,
          date: "2026-05-01T00:00:12.000Z",
        }),
      ),
    );
    const busyRun = runtime.handleEvent(busy.event, bot, busy.context);
    await vi.waitFor(() => expect(busyStarted).toBe(true));

    logMessage({
      ts: "1000.0004",
      text: QUEUED_TEXT,
      isMessagingBot: false,
      date: "2026-05-01T00:00:03.000Z",
    });
    const queued = makeEventAndContext("1000.0004", QUEUED_TEXT, makeResponder());
    const queuedRun = runtime.handleEvent(queued.event, bot, queued.context);

    releaseBusy();
    await busyRun;
    await queuedRun;

    expect(captured).toHaveLength(2);
    const queuedTurnUserTexts = userTextsOf(captured[1]!);
    const lastUser = queuedTurnUserTexts.at(-1);
    expect(lastUser).toContain("QA_QUEUED_TOKEN");
    expect(lastUser).not.toContain("QA_BUSY_TOKEN");
    expect(queuedTurnUserTexts.filter((text) => text.includes(BUSY_TEXT))).toHaveLength(1);
  });
});

test.each(["slack", "telegram"] as const)(
  "%s ordinary DM can look up its earlier tool result without running it again",
  async (platform) => {
    const { models, faux } = createFauxModels();
    const stateDir = join(workingDir, "state");
    const workspace = createWorkspace({ root: workingDir, stateDir });
    const journal = startTurnJournal(
      join(stateDir, "private-receipts.sqlite"),
      storedOfficeRecords(stateDir, installSessionStorage, workspace),
    );
    const result = "Fixture tally: 17 accepted, 3 need review.";
    const execute = vi.fn(async () => ({
      output: [{ type: "text" as const, text: result }],
      details: undefined,
    }));
    const commits: (() => Promise<void>)[] = [];
    let connect!: ConnectNativeSource;
    const runtime = createConversationRuntime<VerifiedInteraction, Cause>(
      {
        models,
        ...runtimeServices(stateDir),
        runnerFactory: localRunnerFactory(workspace, models, [
          () => ({
            tools: [
              {
                name: "report",
                description: "Read the fixture tally",
                parameters: Type.Object({ label: Type.String() }),
                execute,
              },
            ],
            bindRun() {},
          }),
        ]),
      },
      (install) => {
        connect = (source) =>
          install({
            source,
            journal,
            queue: (commit) => commits.push(commit),
            ...createIdentity({
              evidence: source.evidence,
              hostRecords: journal.facts,
              clock: Date.now,
            }),
          });
      },
    );
    try {
      const submit = await connectNativeReceipts(connect, {
        platform,
        installation: "fixture",
        locate: async () => undefined,
      });
      const replies = new Map<string, string>();
      let serial = 0;
      const say = async (employee: number, text: string) => {
        const channel = platform === "slack" ? `D${employee}` : String(employee);
        const user = platform === "slack" ? `U${employee}` : channel;
        const occurrence = String(++serial);
        const address = createOfficeAddress(platform, channel);
        workspace.office(address).ensure();
        await submit(
          {
            office: address,
            installation: "fixture",
            user,
            peer: user,
            kind: "direct",
            origin: "own_message",
            occurrence,
          },
          {
            text,
            thread: null,
            materialize: async () => [],
            async reply(answer, confirm) {
              replies.set(occurrence, answer);
              confirm?.({ channel, message: `reply-${occurrence}` });
            },
          },
        );
        expect(commits).toHaveLength(1);
        await commits.shift()!();
        return replies.get(occurrence);
      };
      faux.setResponses([
        fauxAssistantMessage(fauxToolCall("report", { label: "Read report" }), {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage(""),
      ]);
      await say(1, "查一下驗收結果");
      const followUp = async (employee: number, toolCallId: string) => {
        let lookup: string | undefined;
        let contextHasResult = false;
        faux.setResponses([
          ({ messages }) => {
            contextHasResult = JSON.stringify(messages).includes(result);
            return fauxAssistantMessage(
              fauxToolCall(
                "history",
                { label: "Read earlier session", action: "read", session: "current" },
                { id: toolCallId },
              ),
              { stopReason: "toolUse" },
            );
          },
          ({ messages }) => {
            const tool = messages.find(
              (message) => message.role === "toolResult" && message.toolCallId === toolCallId,
            );
            if (tool?.role !== "toolResult" || tool.isError)
              throw new Error("Missing successful history lookup");
            lookup = contentText(tool.content, "\n");
            const earlier = lookup.includes(result) ? result : undefined;
            return fauxAssistantMessage(
              earlier ? `Earlier result: ${earlier}` : "No earlier report in this DM.",
            );
          },
        ]);
        const reply = await say(employee, "剛才結果呢");
        expect(lookup).toBeDefined();
        return { lookup, reply, contextHasResult };
      };
      const own = await followUp(1, "same-dm-history");
      const other = await followUp(2, "other-dm-history");
      expect(own.lookup, "same DM history must contain the original tool result").toContain(result);
      expect(own.reply).toContain(`Earlier result: ${result}`);
      expect(own.contextHasResult).toBe(true);
      expect(other.contextHasResult).toBe(false);
      expect(other.lookup).not.toContain(result);
      expect(other.reply).toContain("No earlier report in this DM.");
      expect(execute).toHaveBeenCalledTimes(1);
    } finally {
      await runtime.shutdown();
      journal.close();
    }
  },
);

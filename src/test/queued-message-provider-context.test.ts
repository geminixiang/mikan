import { listenSlackReceipts } from "../adapters/slack/live-receipts.js";
import type { SlackSocketEventArgs } from "../adapters/slack/types.js";
import { isRecord } from "../unknown-values.js";
import { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  contentText,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  getCurrentTools,
  getCurrentSystemPrompt,
} from "@earendil-works/pi-ai";
import type { Context, MutableModels } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { connectNativeReceipts } from "../adapters/native-receipts.js";
import { connectPublicListener } from "../adapters/public-occurrence.js";
import type { ConnectNativeSource } from "../adapters/types.js";
import { createIdentity } from "../identity/index.js";
import type { Cause, VerifiedInteraction } from "../identity/types.js";
import { officeInstallations } from "../office/installations.js";
import { storedOfficeRecords } from "../office/scope.js";
import type { OfficeAddress } from "../office/types.js";
import {
  InterruptedReceiptExecution,
  admittedWorkTools,
  admittedOwnerWork,
  cloudReadTools,
  cloudContext,
} from "../runtime/live-receipts.js";
import { NativeIngress } from "../runtime/native-ingress.js";
import { SessionLifecycle } from "../runtime/session-lifecycle.js";
import { startTurnJournal } from "../runtime/turn-journal.js";
import {
  installSessionStorage,
  personalToolInvocations,
  SessionStore,
} from "../sessions/session-store.js";
import { privateResponseParts } from "../adapters/response-parts.js";
import { disclosePrivateReply } from "../harness/tools/secret-redaction.js";
import { identityFixture } from "./identity-fixture.js";
import { createGlobalSettingsFile } from "../settings/index.js";
import type {
  ConversationContext,
  ConversationEvent,
  ConversationMessage,
  ConversationResponder,
  MessagingBot,
  MessagingInfo,
} from "../runtime/types.js";
import { MikanAgentSession } from "../harness/session.js";
import { RUN_CAUSE_CUSTOM_TYPE } from "../runtime/types.js";
import { MikanModels } from "../harness/models.js";
import { createOfficeAddress } from "../office/index.js";
import { createConversationRuntime } from "../runtime/conversation-runtime.js";
import { registeredScheduleFiles } from "./fixtures/registered-schedule-files.js";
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
  const office = createWorkspace({ root: workingDir, stateDir }).office(testAddress);
  office.ensure();
  conversationDir = office.stateDir;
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

interface NativeDmMessage {
  office: OfficeAddress;
  user: string;
  occurrence: string;
  text: string;
}

async function sendNativeDm(
  submit: Awaited<ReturnType<typeof connectNativeReceipts>>,
  commits: (() => Promise<void>)[],
  { office, user, occurrence, text }: NativeDmMessage,
) {
  const replies: string[] = [];
  await submit(
    {
      office,
      user,
      peer: user,
      occurrence,
      installation: "fixture",
      kind: "direct",
      origin: "own_message",
    },
    {
      text,
      thread: null,
      materialize: async () => [],
      async reply(answer, confirm) {
        replies.push(answer);
        confirm?.({ channel: office.conversationId, message: `reply-${occurrence}` });
      },
    },
  );
  expect(commits).toHaveLength(1);
  await commits.shift()!();
  return replies;
}

test.each([
  { conversation: "C123", thread: undefined },
  { conversation: "C123", thread: "1000.00" },
  { conversation: "D123", thread: undefined },
  { conversation: "D123", thread: "1000.00" },
])(
  "Slack → queued web → Slack preserves history order and isolates owner tools in $conversation / $thread",
  async ({ conversation, thread }) => {
    const { models, faux } = createFauxModels();
    const stateDir = join(workingDir, "state");
    const workspace = createWorkspace({ root: workingDir, stateDir });
    const address = createOfficeAddress("slack", conversation);
    const office = workspace.office(address);
    office.ensure();
    const installations = officeInstallations(workspace, installSessionStorage);
    const ingress = new NativeIngress();
    const journal = startTurnJournal(
      join(stateDir, "turns.sqlite"),
      installations.officeRecords,
      ingress.evidence,
      SessionStore.settledAnswer,
    );
    const native = ingress.bind({ journal, installations, loginDecision: async () => undefined });
    const kind = conversation.startsWith("D") ? "direct" : "shared";
    const prompts: string[][] = [];
    const viewerLogs: string[][] = [];
    const ownerButtons: boolean[] = [];
    let viewerChat: ConversationMessage["chat"];
    const create = localRunnerFactory(workspace, models);
    const runtime = createConversationRuntime<VerifiedInteraction, Cause>(
      {
        ...runtimeServices(stateDir),
        models,
        personalTools: admittedWorkTools(journal, personalToolInvocations()),
        runnerFactory: async (options) => {
          const runner = await create(options);
          const run = runner.run.bind(runner);
          runner.run = async (message, ...args) => {
            if (message.id.startsWith("viewer:")) {
              viewerChat = message.chat;
              const lines = await viewerChat?.read({ offset: 0, limit: Number.MAX_SAFE_INTEGER });
              viewerLogs.push(lines?.map((line) => line.text) ?? []);
            }
            return run(message, ...args);
          };
          return runner;
        },
      },
      native.mountLive,
      native.mountPublic,
    );
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const queue = vi.spyOn(SessionLifecycle.prototype, "enqueue");
    try {
      faux.setResponses(
        Array.from({ length: 4 }, () => async (context: Context) => {
          ownerButtons.push(
            getCurrentTools(context.messages).some((tool) => tool.name === "owner_button"),
          );
          prompts.push(
            userTextsOf(context)
              .join("\n")
              .match(/HISTORY-[A-Z]/g) ?? [],
          );
          if (prompts.length === 1) await gate;
          return fauxAssistantMessage("done");
        }),
      );
      const slack = native.platform("slack");
      if (!slack.connectLive) throw Error("Missing Slack intake");
      const submit = await connectNativeReceipts(slack.connectLive, {
        platform: "slack",
        installation: "fixture",
        locate: async () => undefined,
      });
      const channel = connectPublicListener("slack", slack.connectPublic, () => "fixture");
      const viewer = connectPublicListener("slack", native.connectViewer, () => "session-view");
      function log(ts: string, text: string, threadTs = thread) {
        appendFileSync(office.logPath, `${JSON.stringify({ ts, threadTs, user: "U1", text })}\n`);
      }
      const reply = vi.fn(async () => {});
      function say(id: string, text: string) {
        const web = id.startsWith("viewer:");
        if (!web && kind === "direct")
          return submit(
            {
              office: address,
              user: "U1",
              peer: "U1",
              occurrence: `slack:${conversation}:${id}`,
              installation: "fixture",
              kind,
              origin: "own_message",
            },
            {
              text,
              thread: thread ?? null,
              materialize: async () => [],
              reply,
              replyWithButton: vi.fn(),
            },
          );
        return (web ? viewer : channel)({
          conversation,
          thread,
          kind,
          text,
          occurrence: id,
          nativeId: id,
          actor: "U1",
          nativeHumanInput: web ? undefined : true,
          type: web ? "session_view" : "message",
          materialize: async () => [],
          bot: { ...bot, conversationKindOf: () => kind },
          responder: makeResponder(),
        })();
      }
      const root = thread ? ["HISTORY-R"] : [];
      if (thread) log(thread, "HISTORY-R");
      log("1000.01", "HISTORY-X", "another-thread");
      log("1000.02", "HISTORY-A");
      if (kind === "direct") log("1000.03", "HISTORY-P");
      const a = say("1000.02", "HISTORY-A");
      await vi.waitFor(() => expect(prompts).toHaveLength(1));
      if (kind === "shared") log("1000.03", "HISTORY-P");
      const w = say("viewer:fixture:submission", "HISTORY-W");
      await vi.waitFor(() => expect(queue).toHaveBeenCalledTimes(2));
      if (kind === "shared") log("1000.04", "HISTORY-B");
      const b = say("1000.04", "HISTORY-B");
      await vi.waitFor(() => expect(queue).toHaveBeenCalledTimes(3));
      log("1000.05", "HISTORY-F");
      release();
      await Promise.all([a, w, b]);
      if (kind === "direct") {
        await vi.waitFor(() => expect(reply).toHaveBeenCalledTimes(2));
        log("1000.04", "HISTORY-B");
      }
      log("1000.06", "HISTORY-B");
      await say("viewer:fixture:later", "HISTORY-V");
      const before = [...root, "HISTORY-A", "HISTORY-P", "HISTORY-W"];
      expect(prompts).toEqual([
        [...root, "HISTORY-A"],
        before,
        [...before, "HISTORY-B"],
        [...before, "HISTORY-B", "HISTORY-F", "HISTORY-B", "HISTORY-V"],
      ]);
      expect(ownerButtons).toEqual([kind === "direct", false, kind === "direct", false]);
      expect(viewerLogs[0]).toEqual([...root, "HISTORY-X", "HISTORY-A", "HISTORY-P"]);
      await expect(viewerChat?.read({ offset: 0, limit: 1 })).rejects.toThrow(/admitted work/);
    } finally {
      release();
      queue.mockRestore();
      native.stop();
      await runtime.shutdown(0);
      journal.close();
    }
  },
);

test.each(["before marker", "before prompt", "during tool"])(
  "Slack DM interrupted %s: recovery after backfill represents the input once on the next web turn",
  async (cut) => {
    const stateDir = join(workingDir, "state");
    const workspace = createWorkspace({ root: workingDir, stateDir });
    const address = createOfficeAddress("slack", "D123");
    const office = workspace.office(address);
    office.ensure();
    const installations = officeInstallations(workspace, installSessionStorage);
    const entered = vi.fn();
    const reply = vi.fn(async (_text: string) => {});
    const placed = cut === "during tool";
    const prompt = vi.spyOn(MikanAgentSession.prototype, "prompt");
    const resume = vi.spyOn(MikanAgentSession.prototype, "continueInterrupted");
    const marker = vi.spyOn(SessionStore.prototype, "appendCustomEntry");
    const interrupted = new InterruptedReceiptExecution("fixture interruption");
    if (cut === "before marker") marker.mockRejectedValueOnce(interrupted);
    if (cut === "before prompt") prompt.mockRejectedValueOnce(interrupted);
    async function boot() {
      const { models, faux } = createFauxModels();
      const ingress = new NativeIngress();
      const journal = startTurnJournal(
        join(stateDir, "turns.sqlite"),
        installations.officeRecords,
        ingress.evidence,
        SessionStore.settledAnswer,
      );
      const native = ingress.bind({
        journal,
        installations,
        loginDecision: async () => undefined,
      });
      const commits: (() => Promise<void>)[] = [];
      const runtime = createConversationRuntime<VerifiedInteraction, Cause>(
        {
          ...runtimeServices(stateDir),
          models,
          runnerFactory: localRunnerFactory(workspace, models, [
            () => ({
              tools: [
                {
                  name: "slow",
                  description: "Wait until interrupted",
                  parameters: Type.Object({}),
                  execute: async (_params, _api, { abortSignal }) => {
                    entered();
                    return new Promise<never>((_, reject) =>
                      abortSignal?.addEventListener("abort", () =>
                        reject(new Error("interrupted")),
                      ),
                    );
                  },
                },
              ],
              bindRun() {},
            }),
          ]),
        },
        (install) =>
          native.mountLive((options) =>
            install({ ...options, queue: (commit) => commits.push(commit) }),
          ),
        native.mountPublic,
      );
      const slack = native.platform("slack");
      if (!slack.connectLive) throw Error("Missing Slack intake");
      const submit = await connectNativeReceipts(slack.connectLive, {
        platform: "slack",
        installation: "fixture",
        locate: async () => ({ peer: "U1", reply }),
      });
      return {
        submit,
        commits,
        native,
        faux,
        async close() {
          native.stop();
          await runtime.shutdown(0);
          journal.close();
        },
      };
    }
    try {
      const initial = await boot();
      try {
        const { submit, commits, faux } = initial;
        faux.setResponses([
          placed
            ? fauxAssistantMessage(fauxToolCall("slow", {}), { stopReason: "toolUse" })
            : fauxAssistantMessage("unexpected"),
        ]);
        const first = sendNativeDm(submit, commits, {
          office: address,
          user: "U1",
          occurrence: "slack:D123:1000.02",
          text: "HISTORY-A",
        });
        const failed = expect(first).rejects.toBeInstanceOf(InterruptedReceiptExecution);
        if (placed) {
          await vi.waitFor(() => expect(entered).toHaveBeenCalledOnce());
          const session = prompt.mock.contexts[0];
          if (!(session instanceof MikanAgentSession)) throw Error("No interrupted session");
          await session.sessionStore.close();
        }
        await failed;
      } finally {
        await initial.close();
      }
      prompt.mockClear();
      for (const [ts, text] of [
        ["1000.02", "HISTORY-A"],
        ["1000.03", "HISTORY-P"],
      ])
        appendFileSync(office.logPath, `${JSON.stringify({ ts, text, user: "U1" })}\n`);
      const reopened = await boot();
      try {
        const { commits, faux, native } = reopened;
        expect(commits).toHaveLength(1);
        const seen: string[][] = [];
        faux.setResponses(
          Array.from({ length: 2 }, () => async (context: Context) => {
            seen.push(
              userTextsOf(context)
                .join("\n")
                .match(/HISTORY-[A-Z]/g) ?? [],
            );
            return fauxAssistantMessage("done");
          }),
        );
        await commits[0]!();
        expect(prompt).not.toHaveBeenCalled();
        expect(resume).toHaveBeenCalledTimes(Number(placed));
        expect(reply).toHaveBeenCalledTimes(Number(placed));
        if (placed) expect(reply.mock.calls[0]![0]).not.toContain("Text only");
        expect(seen).toEqual(placed ? [["HISTORY-A"]] : []);
        const viewer = connectPublicListener("slack", native.connectViewer, () => "session-view");
        await viewer({
          conversation: "D123",
          kind: "direct",
          actor: "U1",
          occurrence: "viewer:fixture:next",
          nativeId: "viewer:fixture:next",
          type: "session_view",
          text: "HISTORY-W",
          materialize: async () => [],
          bot,
          responder: makeResponder(),
        })();
        expect(seen.at(-1)).toEqual(["HISTORY-A", "HISTORY-P", "HISTORY-W"]);
        const session = await SessionStore.inspect(office, "D123");
        if (!session) throw Error("Missing recovered session");
        const entries = await session.getEntries();
        const cause = entries.filter(
          (entry) =>
            entry.type === "custom" &&
            entry.customType === RUN_CAUSE_CUSTOM_TYPE &&
            isRecord(entry.data) &&
            entry.data.messageId === "1000.02",
        );
        expect(cause).toHaveLength(cut === "before marker" ? 0 : 1);
        expect(
          entries.filter(
            (entry) => entry.type === "message" && entry.history?.messageId === "1000.02",
          ),
        ).toHaveLength(placed ? 0 : 1);
        if (placed)
          expect(entries[entries.indexOf(cause[0]!) + 1]).toMatchObject({
            type: "message",
            message: { role: "user" },
          });
      } finally {
        await reopened.close();
      }
    } finally {
      prompt.mockRestore();
      resume.mockRestore();
      marker.mockRestore();
    }
  },
);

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
      let serial = 0;
      const say = async (employee: number, text: string) => {
        const channel = platform === "slack" ? `D${employee}` : String(employee);
        const user = platform === "slack" ? `U${employee}` : channel;
        const office = createOfficeAddress(platform, channel);
        workspace.office(office).ensure();
        const replies = await sendNativeDm(submit, commits, {
          office,
          user,
          occurrence: String(++serial),
          text,
        });
        return replies.at(-1);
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

test.each(["/new", "/admin"])(
  "a personal reminder %s reaches the model as an event, not a command",
  async (command) => {
    const { models, faux } = createFauxModels();
    const stateDir = join(workingDir, "state");
    const workspace = createWorkspace({ root: workingDir, stateDir });
    const address = createOfficeAddress("slack", "D1");
    workspace.office(address).ensure();
    const journal = startTurnJournal(
      join(stateDir, "reminders.sqlite"),
      storedOfficeRecords(stateDir, installSessionStorage, workspace),
      undefined,
      undefined,
      { connectSchedules: registeredScheduleFiles(stateDir, "fixture", ["D1"]) },
    );
    const commits: (() => Promise<void>)[] = [];
    let connect!: ConnectNativeSource;
    let tick!: () => void;
    const runtime = createConversationRuntime<VerifiedInteraction, Cause>(
      {
        ...runtimeServices(stateDir),
        models,
        personalTools: admittedWorkTools(journal, personalToolInvocations()),
        runnerFactory: localRunnerFactory(workspace, models, undefined, journal.pendingSchedule),
      },
      (install) => {
        connect = (source) =>
          install({
            source,
            journal,
            ...createIdentity({
              evidence: source.evidence,
              hostRecords: journal.facts,
              clock: Date.now,
            }),
            queue: (commit) => commits.push(commit),
            installRegisteredTick: (registeredTick) => {
              tick = registeredTick;
            },
          });
      },
    );
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const delivered: string[] = [];
      const submit = await connectNativeReceipts(connect, {
        platform: "slack",
        installation: "fixture",
        locate: async (office, thread) => {
          expect([office, thread]).toEqual(["D1", null]);
          return {
            peer: "U1",
            async reply(answer, confirm) {
              delivered.push(answer);
              confirm?.({ channel: "D1", message: "1000.2" });
            },
          };
        },
      });
      const due = Date.now() + 60_000;
      const corrected = due + 60_000;
      faux.setResponses([
        fauxAssistantMessage(
          fauxToolCall("event", {
            type: "one-shot",
            personal: true,
            text: command,
            at: new Date(due).toISOString(),
          }),
          { stopReason: "toolUse" },
        ),
        ({ messages }) => {
          const result = messages.findLast((message) => message.role === "toolResult");
          expect(result?.role === "toolResult" && !result.isError).toBe(true);
          expect(result?.role === "toolResult" && contentText(result.content, "\n")).toContain(
            "Scheduled",
          );
          return fauxAssistantMessage("Reminder saved.");
        },
      ]);
      const nativeReplies = await sendNativeDm(submit, commits, {
        office: address,
        user: "U1",
        occurrence: "1000.1",
        text: "Set my reminder",
      });
      expect(nativeReplies).toEqual([expect.stringContaining("Reminder saved.")]);
      tick();
      expect(commits).toHaveLength(0);

      faux.setResponses([
        fauxAssistantMessage(fauxToolCall("event", { action: "list" }), { stopReason: "toolUse" }),
        ({ messages }) => {
          const result = messages.findLast((message) => message.role === "toolResult");
          if (!result || result.isError) throw Error("Could not list events");
          const { events } = JSON.parse(contentText(result.content, "\n"));
          expect(events).toHaveLength(1);
          expect(events[0].personalSchedule).toBe(true);
          return fauxAssistantMessage(
            fauxToolCall("event", {
              action: "update",
              filename: events[0].filename,
              type: "one-shot",
              at: new Date(corrected).toISOString(),
              text: command,
            }),
            { stopReason: "toolUse" },
          );
        },
        ({ messages }) => {
          const result = messages.findLast((message) => message.role === "toolResult");
          if (!result || result.isError) throw Error("Could not edit event");
          expect(contentText(result.content, "\n")).toContain("Updated");
          return fauxAssistantMessage("Reminder edited.");
        },
      ]);
      expect(
        await sendNativeDm(submit, commits, {
          office: address,
          user: "U1",
          occurrence: "1000.3",
          text: "A minute later, please",
        }),
      ).toEqual([expect.stringContaining("Reminder edited.")]);
      vi.setSystemTime(due + 1);
      tick();
      expect(commits).toHaveLength(0);

      faux.setResponses([
        (context) => {
          const text = userTextsOf(context).at(-1);
          expect(text).toContain("Event Trigger Mode");
          expect(text).toContain("[EVENT]: " + command);
          expect(text).not.toContain("[unknown]");
          const names = getCurrentTools(context.messages).map((t) => t.name);
          expect(names.filter((name) => name === "event")).toHaveLength(1);
          expect(names).not.toContain("schedule_once");
          expect(names).not.toContain("schedule_periodic");
          return fauxAssistantMessage("Time for your reminder.");
        },
      ]);
      vi.setSystemTime(corrected + 1);
      tick();
      expect(commits).toHaveLength(1);
      await commits.shift()!();
      expect(delivered).toEqual([expect.stringContaining("Time for your reminder.")]);
      tick();
      expect(commits).toHaveLength(0);
    } finally {
      vi.useRealTimers();
      await runtime.shutdown();
      journal.close();
    }
  },
);

for (const platform of ["slack", "telegram"] as const) {
  test.each([false, true])(
    platform + " reports a job outcome once (restart during destination lookup: %s)",
    async (restart) => {
      const { models, faux } = createFauxModels();
      const stateDir = join(workingDir, "state");
      const workspace = createWorkspace({ root: workingDir, stateDir });
      const path = join(stateDir, "jobs.sqlite");
      const slack = platform === "slack";
      const channel = slack ? "D1" : "42";
      const peer = slack ? "U1" : channel;
      const thread = slack ? "100.1" : "topic-71";
      const occurrence = slack ? "100.2" : "81";
      const office = createOfficeAddress(platform, channel);
      workspace.office(office).ensure();
      const installation = "fixture";
      const key = channel + ":" + thread;
      await (await SessionStore.open(workspace.office(office), key)).close();
      const runnerFactory = vi.fn(localRunnerFactory(workspace, models));
      const command = "PRIVATE_INVENTORY_COMMAND";
      const answer = "Inventory analysis complete.";
      const prompts: string[] = [];
      faux.setResponses([
        (context) => {
          prompts.push(userTextsOf(context).at(-1) ?? "");
          return fauxAssistantMessage(answer);
        },
      ]);
      const openJobs = vi.fn((): never => {
        throw new Error("Unexpected job launch");
      });
      const replies: { epoch: number; destination: unknown[]; text: string }[] = [];
      let child: unknown;
      for (const epoch of [0, 1, 2]) {
        const journal = startTurnJournal(
          path,
          storedOfficeRecords(stateDir, installSessionStorage, workspace),
          undefined,
          SessionStore.settledAnswer,
          { disclosePrivateReply, planPrivateReply: privateResponseParts },
        );
        const commits: Promise<void>[] = [];
        let connect!: ConnectNativeSource;
        let tick!: () => void;
        const runtime = createConversationRuntime<VerifiedInteraction, Cause>(
          {
            ...runtimeServices(stateDir),
            models,
            personalTools: admittedWorkTools(journal, personalToolInvocations(), openJobs),
            personalContext: (run, tools) => cloudContext(run, journal, tools),
            runnerFactory,
          },
          (install) => {
            connect = (source) =>
              install({
                source,
                journal,
                ...createIdentity({
                  evidence: source.evidence,
                  hostRecords: journal.facts,
                  clock: Date.now,
                }),
                queue: (commit) => commits.push(commit()),
                installRegisteredTick: (run) => {
                  tick = run;
                },
              });
          },
        );
        let release!: () => void;
        const lookup = new Promise<void>((resolve) => {
          release = resolve;
        });
        let enter!: () => void;
        const entered = new Promise<void>((resolve) => {
          enter = resolve;
        });
        const locating = vi.fn();
        const cut = restart && epoch === 0;
        const db = new DatabaseSync(path, { readOnly: true });
        try {
          await connectNativeReceipts(connect, {
            platform,
            installation,
            async locate(target, parent, original) {
              locating(target, parent, original);
              enter();
              if (cut) await lookup;
              return {
                peer,
                async reply(text, confirm) {
                  replies.push({ epoch, destination: [target, parent, original], text });
                  confirm?.({ channel: target, message: slack ? "101.2" : "82" });
                },
              };
            },
          });
          if (epoch === 0) {
            const { identity, interaction } = identityFixture();
            const dm = interaction({ office, installation, user: peer, peer, occurrence });
            const parent = journal.start({
              platform,
              installation,
              privateOfficeId: channel,
              privatePeerId: peer,
              ownerUserId: peer,
              occurrenceId: occurrence,
              replyThreadId: thread,
              encodedCause: identity.persistenceFor(identity.attestDM(dm)).encodeCause(),
            })!;
            const engine = await parent.withOffice((scope) =>
              SessionStore.engineRegistration(scope.sessionStorage(), key),
            );
            expect(parent.attachEngine(engine!.instance, engine!.conversation)).toBe(true);
            const job = parent.registerJob(command)!;
            expect(parent.settle()).toBe(true);
            expect(job.complete({ status: "exited", exitCode: 17 })).toBe(true);
          }
          tick();
          expect(commits).toHaveLength(epoch === 0 || (epoch === 1 && restart) ? 1 : 0);
          if (cut) {
            await Promise.race([entered, ...commits]);
            expect(locating).toHaveBeenCalledWith(channel, thread, occurrence);
            expect(replies).toEqual([]);
            expect(prompts).toEqual([]);
          } else {
            await Promise.all(commits);
          }
          const rows = db
            .prepare(
              "SELECT j.child,t.settled,t.fence FROM personal_jobs j LEFT JOIN turns t ON t.work=j.child",
            )
            .all();
          if (epoch === 0) child = rows[0]?.child;
          expect(child).toEqual(expect.any(String));
          expect(rows).toEqual([
            {
              child,
              settled: cut ? null : expect.any(Number),
              fence: restart && epoch > 0 ? 1 : 0,
            },
          ]);
          if (restart)
            expect(
              db.prepare("SELECT work FROM pi_sessions WHERE work=?").get(String(child)),
            ).toBeUndefined();
          expect(db.prepare("SELECT id FROM replies").all()).toEqual([]);
          if (epoch === 2) expect(locating).not.toHaveBeenCalled();
        } finally {
          db.close();
          journal.close();
          release();
          await Promise.all(commits).finally(() => runtime.shutdown());
        }
      }
      if (restart) expect(runnerFactory).not.toHaveBeenCalled();
      expect(openJobs).not.toHaveBeenCalled();
      expect(prompts).toEqual(
        restart
          ? []
          : [
              expect.stringContaining(
                'Job PRIVATE_INVENTORY_COMMAND: {"status":"exited","exitCode":17}',
              ),
            ],
      );
      expect(replies).toEqual([
        {
          epoch: restart ? 1 : 0,
          destination: [channel, thread, occurrence],
          text: expect.any(String),
        },
      ]);
      const text = replies[0]!.text;
      expect(text).not.toContain(command);
      expect(text).not.toContain("Text only");
      if (restart) {
        expect(text).toBe(
          "A background job exited with code 17. I couldn't confirm delivery of the follow-up analysis. Check the original conversation and results before running it again.",
        );
        expect(text).not.toContain(answer);
      } else {
        expect(text).toContain(answer);
      }
    },
  );
}

test.each([
  "login alone",
  "repeat login",
  "other tool first",
  "other tool last",
  "generic github",
  "mixed login",
  "both aliases",
])("real Pi tool registration gates GitHub continuation: %s", async (mode) => {
  const { models, faux } = createFauxModels();
  const stateDir = join(workingDir, "state");
  const workspace = createWorkspace({ root: workingDir, stateDir });
  const address = createOfficeAddress("slack", "D1");
  workspace.office(address).ensure();
  const journal = startTurnJournal(
    join(stateDir, "github.sqlite"),
    storedOfficeRecords(stateDir, installSessionStorage, workspace),
  );
  let connect!: ConnectNativeSource,
    tick!: () => void,
    work = "";
  const commits: (() => Promise<void>)[] = [];
  const replies: string[] = [];
  const done = vi.fn();
  const ask = async (candidate: object, service: string) => {
    const prompt = admittedOwnerWork(journal, candidate)?.loginPrompt;
    if (!prompt) throw Error("no prompt");
    work = prompt.work;
    await prompt.send("https://example.invalid", service);
    return "Login sent";
  };
  const personal = admittedWorkTools(journal, personalToolInvocations(), undefined, ask);
  const packs: string[][] = [];
  const runtime = createConversationRuntime<VerifiedInteraction, Cause>(
    {
      ...runtimeServices(stateDir),
      models,
      personalContext: (run, tools) => cloudContext(run, journal, tools),
      personalTools: (run) => {
        const tools = personal(run);
        packs.push(tools.map((t) => t.name));
        return tools;
      },
      runnerFactory: localRunnerFactory(workspace, models, [
        () => ({
          tools: [
            {
              name: "report",
              description: "Prior action",
              parameters: Type.Object({ label: Type.String() }),
              execute: async () => ({
                output: [{ type: "text" as const, text: "Done" }],
                details: undefined,
              }),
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
          ...createIdentity({
            evidence: source.evidence,
            hostRecords: journal.facts,
            clock: Date.now,
          }),
          queue: (fn) => commits.push(fn),
          installRegisteredTick: (fn) => {
            tick = fn;
          },
          pendingGitHub: () => [
            {
              version: "test",
              office: "D1",
              installation: "fixture",
              peer: "U1",
              thread: null,
              occurrence: "1000.1",
              work,
              done,
            },
          ],
          githubCurrent: () => true,
        });
    },
  );
  try {
    const submit = await connectNativeReceipts(connect, {
      platform: "slack",
      installation: "fixture",
      locate: async () => ({
        peer: "U1",
        reply: async (text, confirm) => {
          replies.push(text);
          confirm?.({ channel: "D1", message: "1001.2" });
        },
      }),
    });
    const offer = vi.fn(async () => {});
    faux.setResponses([
      ...(mode === "other tool first"
        ? [
            fauxAssistantMessage(fauxToolCall("report", { label: "Prior" }), {
              stopReason: "toolUse",
            }),
          ]
        : []),
      fauxAssistantMessage(
        mode === "generic github"
          ? fauxToolCall("request_login", { service: "github" })
          : fauxToolCall("request_github_login", {}),
        { stopReason: "toolUse" },
      ),
      ...(mode === "mixed login" || mode === "both aliases"
        ? [
            fauxAssistantMessage(
              fauxToolCall("request_login", {
                service: mode === "mixed login" ? "google_cloud" : "github",
              }),
              { stopReason: "toolUse" },
            ),
          ]
        : []),
      ...(mode === "repeat login"
        ? [
            fauxAssistantMessage(fauxToolCall("request_github_login", {}), {
              stopReason: "toolUse",
            }),
          ]
        : []),
      ...(mode === "other tool last"
        ? [
            fauxAssistantMessage(fauxToolCall("report", { label: "After" }), {
              stopReason: "toolUse",
            }),
          ]
        : []),
      fauxAssistantMessage("Waiting for confirmation"),
    ]);
    await submit(
      {
        office: address,
        user: "U1",
        peer: "U1",
        occurrence: "1000.1",
        installation: "fixture",
        kind: "direct",
        origin: "own_message",
      },
      {
        text: "Find my pending PRs",
        thread: null,
        materialize: async () => [],
        offerLogin: offer,
        reply: async (text, confirm) => {
          replies.push(text);
          confirm?.({ channel: "D1", message: "1000.2" });
        },
      },
    );
    await commits.shift()!();
    expect(offer).toHaveBeenCalledTimes(mode === "mixed login" ? 2 : 1);
    expect(replies.at(-1)).toContain("Waiting for confirmation");
    expect(replies.at(-1)).not.toContain("Text only");
    expect(offer).toHaveBeenCalledWith("https://example.invalid", "github");
    if (mode === "mixed login")
      expect(offer).toHaveBeenCalledWith("https://example.invalid", "google_cloud");
    tick();
    if (mode.startsWith("other tool") || mode === "mixed login") {
      expect(done).toHaveBeenCalledWith("unsafe");
      expect(commits).toHaveLength(0);
      return;
    }
    expect(done).toHaveBeenCalledWith("accepted");
    expect(commits).toHaveLength(1);
    faux.setResponses([
      (ctx) => {
        expect(userTextsOf(ctx).at(-1)).toContain("Find my pending PRs");
        expect(packs).toHaveLength(2);
        expect(packs[0]).toContain("request_github_login");
        expect(packs[1]).not.toContain("request_github_login");
        expect(packs[0]).toContain("request_login");
        expect(packs[1]).not.toContain("request_login");
        return fauxAssistantMessage("Resumed PR review.");
      },
    ]);
    await commits.shift()!();
    tick();
    expect(commits).toHaveLength(0);
    expect(replies.at(-1)).toContain("Resumed PR review.");
    expect(replies.at(-1)).not.toContain("Text only");
  } finally {
    await runtime.shutdown();
    journal.close();
  }
});

async function personalSlack() {
  const handlers = new Map<string, (args: SlackSocketEventArgs) => unknown>();
  const posted: {
    ts: string;
    channel: string;
    thread_ts?: string;
    text: string;
    blocks: unknown[];
  }[] = [];
  const replies = new Map<string, string>();
  let serial = 0;
  const source = await listenSlackReceipts({
    current: () => true,
    socket: { on: (name, fn) => handlers.set(name, fn) },
    ordinaryAction: async () => {
      throw Error("Unexpected ordinary action");
    },
    web: {
      auth: { test: async () => ({ ok: true, team_id: "fixture", user_id: "bot" }) },
      conversations: {
        info: async ({ channel }) => ({
          ok: true,
          channel: { id: channel, is_im: true, user: "U1" },
        }),
      },
      users: {
        info: async () => ({
          ok: true,
          user: { id: "U1", team_id: "fixture", is_bot: false, is_app_user: false },
        }),
      },
      chat: {
        postMessage: async (input) => {
          const ts = "200." + String(++serial);
          if ("blocks" in input && Array.isArray(input.blocks) && typeof input.text === "string")
            posted.push({
              ts,
              channel: input.channel,
              thread_ts: input.thread_ts,
              text: input.text,
              blocks: input.blocks,
            });
          else if ("text" in input && typeof input.text === "string") replies.set(ts, input.text);
          return { ok: true, channel: input.channel, ts, message: { thread_ts: input.thread_ts } };
        },
        update: async (input) => {
          const { channel, ts } = input;
          if (!replies.has(ts) || !("text" in input) || typeof input.text !== "string")
            throw Error("Unexpected edit");
          replies.set(ts, input.text);
          return { ok: true, channel, ts };
        },
      },
    },
  });
  const ack = async () => {};
  const message = (
    ts: string,
    channel = "D1",
    text = "Please set up the dependencies.",
    thread_ts?: string,
  ) =>
    handlers.get("message")!({
      ack,
      body: { team_id: "fixture" },
      event: {
        type: "message",
        channel_type: "im",
        channel,
        ts,
        user: "U1",
        text,
        thread_ts,
      },
    });
  function click(index: number) {
    const msg = posted[index]!;
    const block = msg.blocks.at(-1);
    if (!isRecord(block) || !Array.isArray(block.elements) || !isRecord(block.elements[0]))
      throw Error("No button");
    return handlers.get("block_actions")!({
      ack,
      body: {
        type: "block_actions",
        team: { id: "fixture" },
        channel: { id: "D1" },
        user: { id: "U1" },
        message: msg,
        container: { channel_id: "D1", message_ts: msg.ts, thread_ts: msg.thread_ts },
        actions: [{ ...block.elements[0], action_ts: "300." + String(index + 1) }],
      },
    });
  }
  return { source, posted, replies, message, click };
}

test.each(["unlinked", "linked", "recovery", "job"])(
  "Slack clone and install: Cloud access on a verified GitHub continuation (%s)",
  async (mode) => {
    const { models, faux } = createFauxModels();
    const stateDir = join(workingDir, "state");
    const workspace = createWorkspace({ root: workingDir, stateDir });
    workspace.office(createOfficeAddress("slack", "D1")).ensure();
    const job = mode === "job";
    const linked = mode === "linked";
    const live = linked || mode === "unlinked";
    const call = (name: string, args: Record<string, string> = {}) =>
      fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
    const thread = "100.1";
    const origin = {
      installation: "fixture",
      office: "D1",
      peer: "U1",
      thread,
      occurrence: "slack:D1:100.2",
    };
    const request = "Clone my private repository and install its dependencies from GAR.";
    const done = vi.fn();
    let work = "";
    const services: string[] = [];
    const githubCurrent = vi.fn(() => true);
    const cloudAccount = vi.fn(() =>
      linked && done.mock.calls.length
        ? { generation: "hidden-generation", computerReads: true }
        : undefined,
    );
    async function boot() {
      const slack = await personalSlack();
      const journal = startTurnJournal(
        join(stateDir, "continuation.sqlite"),
        storedOfficeRecords(stateDir, installSessionStorage, workspace),
        slack.source.evidence,
        SessionStore.settledAnswer,
      );
      const commits: (() => Promise<void>)[] = [];
      let tick!: () => void;
      const engine = personalToolInvocations();
      const personalTools = admittedWorkTools(
        journal,
        engine,
        (_projection, registration) => ({
          lease: {
            async startJob(command) {
              registration.register(command)!.complete({ status: "exited", exitCode: 0 });
              return { finished: Promise.resolve(), async signal() {} };
            },
          },
        }),
        async (candidate, service) => {
          services.push(service);
          const prompt = admittedOwnerWork(journal, candidate)?.loginPrompt;
          if (!prompt) throw Error("Missing verified login destination");
          work ||= prompt.work;
          await prompt.send("https://example.invalid", service);
          return "Login sent";
        },
      );
      const runtime = createConversationRuntime<VerifiedInteraction, Cause>(
        {
          ...runtimeServices(stateDir),
          models,
          personalTools: (run) =>
            personalTools(run).concat(
              cloudReadTools(run, journal, engine, {
                cloudReads: true,
                cloudAccount,
                async readCloudRepository() {
                  throw Error("Unexpected metadata request");
                },
              }),
            ),
          personalContext: (run, tools) =>
            cloudContext(run, journal, tools, {
              cloudDownloads: true,
              cloudMcpConfigured: async () => true,
              cloudAccount,
              loginState: (_, service) =>
                service === "github" && done.mock.calls.length ? "linked" : "not linked",
            }),
          runnerFactory: localRunnerFactory(workspace, models),
        },
        (install) =>
          install({
            source: slack.source,
            journal,
            ...createIdentity({
              evidence: slack.source.evidence,
              hostRecords: journal.facts,
              clock: Date.now,
            }),
            queue: (fn) => commits.push(fn),
            installRegisteredTick: (fn) => {
              tick = fn;
            },
            pendingGitHub: () => (work ? [{ ...origin, work, version: "confirmed", done }] : []),
            githubCurrent,
          }),
      );
      return {
        slack,
        commits,
        tick,
        async close() {
          await runtime.shutdown();
          journal.close();
        },
      };
    }
    let host = await boot();
    try {
      faux.setResponses([
        job ? call("start_job", { command: "inventory" }) : call("request_github_login"),
        fauxAssistantMessage("Waiting."),
      ]);
      await host.slack.message("100.2", "D1", request, thread);
      await host.commits.shift()!();
      if (!job)
        expect(host.slack.posted).toMatchObject([
          { channel: "D1", thread_ts: thread, text: expect.stringContaining("Connect GitHub") },
        ]);
      host.tick();
      if (!job) expect(done).toHaveBeenCalledWith("accepted");
      expect(host.commits).toHaveLength(1);
      if (mode === "recovery") {
        await host.close();
        host = await boot();
        expect(host.commits).toHaveLength(1);
      }
      const { slack, commits, tick } = host;
      cloudAccount.mockClear();
      let child: Context | undefined;
      faux.setResponses([
        (ctx) => {
          child = ctx;
          if (!live) return fauxAssistantMessage("Finished.");
          return linked
            ? call("request_login", { service: "github" })
            : call("request_login", { service: "google_cloud" });
        },
        ...(linked ? [] : [call("request_login", { service: "github" })]),
        call("request_login", { service: "gmail" }),
        fauxAssistantMessage("Waiting for confirmation."),
      ]);
      await commits.shift()!();
      tick();
      expect(commits).toHaveLength(0);
      if (!child) throw Error("Missing child prompt");
      const input = userTextsOf(child).at(-1);
      const tools = getCurrentTools(child.messages);
      const prompt = getCurrentSystemPrompt(child.messages);
      expect(input).toContain(job ? "inventory" : request);
      if (job) expect(input).toContain("[JOB]");
      if (!job) expect(githubCurrent).toHaveBeenCalledWith("fixture", "U1", "D1", "confirmed");
      const names = tools.map((t) => t.name);
      expect(prompt).not.toContain("google_cloud_mcp.list_servers");
      expect(names).not.toContain("request_github_login");
      expect(names).not.toContain("propose_install");
      expect(names).not.toContain("describe_gar_repository");
      if (!live) {
        expect(names).not.toContain("request_login");
        expect(cloudAccount).not.toHaveBeenCalled();
        expect(slack.posted).toHaveLength(0);
        return;
      }
      const status = prompt.split("\n").find((line) => line.includes("GitHub: linked")) ?? "";
      expect
        .soft(status)
        .toContain(linked ? "Google Cloud: linked" : "Google Cloud: no confirmed link");
      expect(status).toContain(linked ? "IAM not checked" : "service=google_cloud");
      expect(prompt).not.toContain("propose_install");
      expect(names).toContain("bash");
      expect.soft(prompt).not.toContain("For GitHub sign-in");
      const login = tools.find((t) => t.name === "request_login");
      expect(login?.description).not.toContain("google_cloud_mcp");
      expect
        .soft(login?.parameters)
        .toMatchObject({ properties: { service: { const: "google_cloud" } } });
      expect
        .soft(cloudAccount)
        .toHaveBeenCalledWith({ platform: "slack", installation: "fixture", user: "U1" }, "D1");
      expect.soft(services).toEqual(linked ? ["github"] : ["github", "google_cloud"]);
      if (linked) expect(slack.posted).toHaveLength(1);
      else
        expect(slack.posted.slice(1)).toMatchObject([
          {
            channel: "D1",
            thread_ts: thread,
            text: expect.stringContaining("Connect Google Cloud"),
          },
        ]);
    } finally {
      await host.close();
    }
  },
);

test("a verified owner button starts one turn without live DM authority and a stale listener cannot replay it", async () => {
  const { models, faux } = createFauxModels();
  const stateDir = join(workingDir, "state");
  const workspace = createWorkspace({ root: workingDir, stateDir });
  workspace.office(createOfficeAddress("slack", "D1")).ensure();
  const slack = await personalSlack();
  const open = () =>
    startTurnJournal(
      join(stateDir, "buttons.sqlite"),
      storedOfficeRecords(stateDir, installSessionStorage, workspace),
      slack.source.evidence,
    );
  const journal = open();
  const personal = admittedWorkTools(journal, personalToolInvocations());
  const commits: (() => Promise<void>)[] = [];
  const offices: (string | undefined)[] = [];
  const runtime = createConversationRuntime<VerifiedInteraction, Cause>(
    {
      ...runtimeServices(stateDir),
      models,
      runnerFactory: localRunnerFactory(workspace, models),
      personalTools: (run) => {
        offices.push(admittedOwnerWork(journal, run)?.liveOffice);
        return personal(run);
      },
    },
    (install) =>
      install({
        source: slack.source,
        journal,
        ...createIdentity({
          evidence: slack.source.evidence,
          hostRecords: journal.facts,
          clock: Date.now,
        }),
        queue: (fn) => commits.push(fn),
      }),
  );
  try {
    faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall("owner_button", { actionId: "proceed", text: "Proceed?" }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Please review."),
    ]);
    await slack.message("100.1");
    await commits.shift()!();
    await slack.message("100.1");
    expect(commits).toHaveLength(0);
    await slack.click(0);
    await slack.click(0);
    expect(commits).toHaveLength(1);
    faux.setResponses([fauxAssistantMessage("Received.")]);
    await commits.shift()!();
    expect(offices).toEqual(["D1", undefined]);
  } finally {
    await runtime.shutdown();
    journal.close();
  }
  const reopened = open();
  try {
    expect(reopened.recorded("slack", "fixture", "D1", "slack:D1:100.1")).toBe(true);
    await slack.click(0);
    expect(commits).toHaveLength(0);
  } finally {
    reopened.close();
  }
});

test("Pi shows current Cloud capabilities before acting and limits lookup to the linked DM", async () => {
  const { models, faux } = createFauxModels();
  const stateDir = join(workingDir, "state");
  const workspace = createWorkspace({ root: workingDir, stateDir });
  workspace.office(createOfficeAddress("slack", "D1")).ensure();
  workspace.office(createOfficeAddress("slack", "D2")).ensure();
  let cloudReads = false;
  let cloudDownloads = true;
  const cloudMcpConfigured = vi.fn(async () => true);
  const slack = await personalSlack();
  const journal = startTurnJournal(
    join(stateDir, "lookup.sqlite"),
    storedOfficeRecords(stateDir, installSessionStorage, workspace),
    slack.source.evidence,
    SessionStore.settledAnswer,
    { disclosePrivateReply, planPrivateReply: privateResponseParts },
  );
  const engine = personalToolInvocations();
  const commits: (() => Promise<void>)[] = [];
  let linked = false;
  const personal = admittedWorkTools(journal, engine, undefined, async () => "Login sent");
  let loginEnabled = true;
  let computerReads = false;
  const withoutLogin = admittedWorkTools(journal, engine);
  const cloudAccount = vi.fn((_person: object, office: string) =>
    linked && office === "D1"
      ? {
          computerReads,
          generation: "hidden-generation",
          account: "hidden-id",
          label: "hidden-label",
        }
      : undefined,
  );
  const name = "projects/acme-lab/locations/us-central1/repositories/tools";
  const readCloudRepository = vi.fn(
    async (_work: object, resource: string, _signal: AbortSignal, current: () => boolean) => {
      if (!current() || resource !== name) throw Error("Invalid read");
      return { name, format: "PYTHON" } as const;
    },
  );
  const runtime = createConversationRuntime<VerifiedInteraction, Cause>(
    {
      ...runtimeServices(stateDir),
      models,
      runnerFactory: localRunnerFactory(workspace, models),
      personalContext: (run, tools) =>
        cloudContext(run, journal, tools, {
          cloudDownloads,
          cloudMcpConfigured,
          cloudAccount,
          loginState: () => (linked && run.conversationId === "D1" ? "linked" : "not linked"),
        }),
      personalTools: (run) =>
        (loginEnabled ? personal : withoutLogin)(run).concat(
          cloudReadTools(run, journal, engine, {
            cloudReads,
            cloudAccount,
            readCloudRepository,
          }),
        ),
    },
    (install) =>
      install({
        source: slack.source,
        journal,
        ...createIdentity({
          evidence: slack.source.evidence,
          hostRecords: journal.facts,
          clock: Date.now,
        }),
        queue: (fn) => commits.push(fn),
      }),
  );
  const tool = "describe_gar_repository";
  const answers: string[] = [];
  const ask = fauxAssistantMessage(fauxToolCall(tool, { name }), { stopReason: "toolUse" });
  function answer({ messages }: Context) {
    const reply = messages.findLast((m) => m.role === "toolResult");
    if (reply?.role === "toolResult")
      answers.push(reply.isError ? "unavailable" : contentText(reply.content, "\n"));
    return fauxAssistantMessage("Done.");
  }
  async function beforeAction(ts: string, channel = "D1"): Promise<Record<string, string>> {
    let descriptions: Record<string, string> = {};
    let transcript = "";
    let prompt = "";
    faux.setResponses([
      ({ messages }) => {
        transcript = JSON.stringify(messages);
        descriptions = Object.fromEntries(
          getCurrentTools(messages).map((t) => [t.name, t.description]),
        );
        prompt = getCurrentSystemPrompt(messages);
        return fauxAssistantMessage("OK");
      },
    ]);
    await slack.message(ts, channel);
    await commits.shift()!();
    expect(transcript).not.toContain("hidden-");
    if (channel === "D2") expect(transcript).not.toContain("Google Cloud: linked");
    expect(prompt).not.toContain('Each tool requires a "label"');
    expect(prompt).not.toContain("Install packages as needed");
    expect(descriptions).not.toHaveProperty("mcp__owner__list_connections");
    return { ...descriptions, currentStatus: prompt };
  }
  try {
    const first = await beforeAction("100.1");
    expect(first.request_login).toContain("google_cloud_mcp");
    expect(first.request_login).toContain("google_cloud for Artifact Registry packages only");
    expect(cloudMcpConfigured).toHaveBeenCalledOnce();
    expect(first.currentStatus).toContain("GitHub: not linked");
    expect([...slack.replies.values()]).toEqual(["OK"]);
    expect(first.currentStatus).toContain("no confirmed link");
    expect(first.currentStatus).toContain("service=google_cloud");
    expect(first.currentStatus).toContain("before installing");
    expect(first.currentStatus).toContain("After Google Cloud confirmation");
    expect(first.currentStatus).not.toContain("propose_install");
    linked = true;
    cloudMcpConfigured.mockResolvedValueOnce(false);
    const legacy = await beforeAction("100.15");
    expect(legacy.request_login).not.toContain("google_cloud_mcp");
    expect(legacy.currentStatus).toContain("Google Cloud MCP: unavailable");
    expect(legacy.currentStatus).toContain("computer access needs confirmation");
    expect(legacy.currentStatus).toContain("service=google_cloud");
    computerReads = true;
    const second = await beforeAction("100.2");
    expect(second.currentStatus).toContain("GitHub: linked");
    expect(second.currentStatus).toContain("Google Cloud: linked");
    expect(second.currentStatus).toContain("Google Cloud MCP: linked");
    expect(second.currentStatus).toContain("google_cloud_mcp.list_servers");
    expect(second.currentStatus).not.toContain("Google Cloud is deliberately absent");
    expect(second).not.toHaveProperty("propose_install");
    expect(second.currentStatus).not.toContain("propose_install");
    expect(second.currentStatus).toContain("operator-approved");
    expect(second.currentStatus).toContain("does not guarantee");
    expect(second.currentStatus).toContain("IAM not checked");
    expect(second.currentStatus).toContain("gcloud");
    expect(second.currentStatus).toContain("list_connections");
    expect(second).not.toHaveProperty(tool);
    expect(second.request_login).toContain("google_cloud_mcp");
    expect(second.request_login).not.toContain("google_cloud for gcloud");
    expect(second.currentStatus).toContain("Artifact Registry only");
    expect(second.currentStatus).toContain("uv and npm");
    expect(second.currentStatus).toContain("Cloud Logging");
    expect(second.currentStatus).toContain("Cloud Run");
    expect(second.currentStatus).toContain("search_actions");
    expect(second.currentStatus).not.toContain("describe_gar_repository");
    cloudDownloads = false;
    const restricted = await beforeAction("100.25");
    expect(restricted.currentStatus).toContain("package relay unavailable");
    expect(restricted.currentStatus).not.toContain("call request_login with service=google_cloud");
    cloudDownloads = true;
    const sibling = await beforeAction("100.3", "D2");
    expect(sibling.currentStatus).toContain("GitHub: not linked");
    expect(sibling.currentStatus).toContain("Google Cloud MCP: not linked");
    expect(sibling.currentStatus).toContain("no confirmed link");
    expect(cloudAccount).toHaveBeenCalledWith(
      { platform: "slack", installation: "fixture", user: "U1" },
      "D2",
    );
    cloudReads = true;
    loginEnabled = false;
    const readOnly = await beforeAction("100.4");
    expect(readOnly).not.toHaveProperty("request_login");
    expect(readOnly.currentStatus).toContain("Google Cloud: linked");
    expect(readOnly).not.toHaveProperty("propose_install");
    expect(readOnly.currentStatus).toContain("describe_gar_repository");
    expect(readOnly[tool]).toContain("does not grant package access");
    expect(readOnly[tool]).toContain("not required for installation");
    faux.setResponses([ask, answer]);
    await slack.message("100.5");
    await commits.shift()!();
    linked = false;
    const revoked = await beforeAction("100.6");
    expect(revoked.currentStatus).toContain("no confirmed link");
    expect(revoked).not.toHaveProperty(tool);
    faux.setResponses([ask, answer]);
    await slack.message("100.7");
    await commits.shift()!();
    const lastReply = [...slack.replies.values()].at(-1);
    expect(lastReply).toContain("Done.");
    expect(lastReply).not.toContain("Text only");
    expect(readCloudRepository).toHaveBeenCalledOnce();
    expect(answers).toEqual([JSON.stringify({ name, format: "PYTHON" }), "unavailable"]);
  } finally {
    await runtime.shutdown();
    journal.close();
  }
});

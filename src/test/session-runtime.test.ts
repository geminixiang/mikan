import { historyReader } from "./fixtures/history-reader.js";
import { createEventTool } from "../harness/tools/event.js";
import { OfficeEventStore } from "../events/index.js";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import type { MutableModels } from "@earendil-works/pi-ai";
import { createOfficeAddress } from "../office/index.js";
import type { Office } from "../office/types.js";
import { createGlobalSettingsFile } from "../settings/index.js";
import type {
  MessagingBot,
  ConversationContext,
  ConversationEvent,
  ConversationResponder,
  MessagingInfo,
} from "../runtime/types.js";
import { MikanModels } from "../harness/models.js";
import { SessionStore } from "../sessions/session-store.js";
import {
  FixtureChatHistory as ChatHistorySync,
  registerFixtureThread as registerThreadSession,
} from "./fixtures/history-session.js";
import { admittedResetRuntime } from "./fixtures/admitted-reset.js";
import { createConversationRuntime } from "../runtime/conversation-runtime.js";
import { createSlackResponder } from "../adapters/slack/context.js";
import type { SlackEvent, SlackResponderBot } from "../adapters/slack/types.js";
import { createRunner } from "../harness/runner.js";
import type { RunnerFactory } from "../runtime/types.js";
import { SessionViewCommandHandler } from "../adapters/commands/session-view.js";
import type { PiAgentWrapper } from "../harness/types.js";
import { isCommandText } from "../adapters/commands/manifest.js";
import { continuedRunId } from "../harness/continued-run.js";
import { runtimeServices } from "./runtime-services.js";
import { localExecution, localRunnerFactory } from "./local-execution.js";
import { createWorkspace, settingsStore } from "./workspace-fixture.js";

const testAddress = createOfficeAddress("slack", "C123");

let workingDir: string;
let office: Office;
let conversationDir: string;

beforeEach(() => {
  vi.clearAllMocks();
  workingDir = join(
    tmpdir(),
    `mikan-session-runtime-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  const stateDir = join(workingDir, "state");
  mkdirSync(stateDir, { recursive: true });
  createGlobalSettingsFile(settingsStore(stateDir));
  office = createWorkspace({ root: workingDir, stateDir }).office(testAddress);
  conversationDir = office.ensure();
});

afterEach(() => {
  if (existsSync(workingDir)) rmSync(workingDir, { recursive: true, force: true });
});

interface MakeRuntimeOptions {
  models?: MikanModels;
  runnerFactory?: RunnerFactory;
}

function makeRuntimeOptions(options: MakeRuntimeOptions = {}) {
  const stateDir = join(workingDir, "state");
  const workspace = createWorkspace({ root: workingDir, stateDir });
  const models =
    options.models ?? MikanModels.create({ modelsJsonPath: join(stateDir, "models.json") });
  return {
    workspace,
    ...runtimeServices(stateDir),
    runnerFactory: options.runnerFactory ?? localRunnerFactory(workspace, models),
    models,
  };
}

function makeRuntime(options: MakeRuntimeOptions = {}) {
  return createConversationRuntime(makeRuntimeOptions(options));
}
function admittedRuntime(options: MakeRuntimeOptions = {}) {
  return admittedResetRuntime(makeRuntimeOptions(options), bot, makeResponder());
}

function fakeRunnerFactory(runner: PiAgentWrapper) {
  return vi.fn<RunnerFactory>(async () => runner);
}

function createFauxModels(): { models: MikanModels; faux: ReturnType<typeof fauxProvider> } {
  const stateDir = join(workingDir, "state");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(
    join(stateDir, "settings.json"),
    JSON.stringify({
      llm: { provider: "faux", model: "faux-1", thinkingLevel: "off" },
      sandbox: { workspace: { doorPolicy: "trusted", layout: "full" } },
    }),
  );

  const models = MikanModels.create({
    modelsJsonPath: join(stateDir, "models.json"),
  });
  const faux = fauxProvider();
  (models.models as MutableModels).setProvider(faux.provider);
  return { models, faux };
}

async function resetCount(key = "C123"): Promise<number> {
  const inspection = await SessionStore.inspect(office, key);
  const entries = (await inspection?.getEntries()) ?? [];
  return entries.filter(
    (entry) =>
      entry.type === "custom" &&
      entry.customType === "mikan.chat_sync" &&
      JSON.stringify(entry.data).includes("resetAt"),
  ).length;
}

async function createSession(key = "C123"): Promise<void> {
  await (await SessionStore.open(office, key)).close();
}

function makeResponder(): ConversationResponder {
  return {
    respond: vi.fn().mockResolvedValue(undefined),
    replaceResponse: vi.fn().mockResolvedValue(undefined),
    respondDiagnostic: vi.fn().mockResolvedValue(undefined),
    setTyping: vi.fn().mockResolvedValue(undefined),
    setWorking: vi.fn().mockResolvedValue(undefined),
    uploadFile: vi.fn().mockResolvedValue(undefined),
    deleteResponse: vi.fn().mockResolvedValue(undefined),
  };
}

const testPlatform: MessagingInfo = {
  name: "slack",
  formattingGuide: "",
  channels: [],
  users: [],
  trustModel: "membership",
};

function makeEventAndContext(ts: string): {
  event: ConversationEvent;
  context: ConversationContext;
} {
  const event: ConversationEvent = {
    address: testAddress,
    type: "message",
    conversationKind: "shared",
    ts,
    user: "U1",
    text: `message ${ts}`,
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
        text: event.text,
        attachments: [],
      },
      responder: makeResponder(),
      platform: testPlatform,
    },
  };
}

const bot: MessagingBot = {
  start: vi.fn().mockResolvedValue(undefined),
  stop: vi.fn().mockResolvedValue(undefined),
  postMessage: vi.fn().mockResolvedValue("TS"),
  updateMessage: vi.fn().mockResolvedValue(undefined),
  conversationKindOf: () => "shared",
  getMessagingInfo: vi.fn().mockReturnValue(testPlatform),
};

function fakeRunner(): PiAgentWrapper {
  return {
    run: vi.fn().mockResolvedValue({ stopReason: "stop" }),
    syncChatHistory: vi.fn(),
    dispose: vi.fn().mockResolvedValue(undefined),
    compact: vi.fn().mockResolvedValue({ compacted: false }),
  };
}

async function sessionText(key: string): Promise<string> {
  return JSON.stringify(await (await SessionStore.inspect(office, key))?.getEntries());
}

describe("ConversationRuntime handleEvent", () => {
  test("Pi receives display data without platform control policy or platform service callbacks", async () => {
    const runner = fakeRunner(),
      runtime = makeRuntime({ runnerFactory: fakeRunnerFactory(runner) });
    const { event, context } = makeEventAndContext("1000.013");
    const service = vi.fn();
    Object.assign((context.platform = { ...context.platform }), {
      trustModel: "open-trigger",
      continuesInterruptedRuns: true,
      service,
      channels: [{ id: "C123", name: "here", service }],
      users: [{ id: "U1", userName: "peer", displayName: "Peer", service }],
    });
    await runtime.handleEvent(event, bot, context);
    const display = vi.mocked(runner.run).mock.calls[0]![2];
    expect(display).not.toHaveProperty("trustModel");
    expect(display).not.toHaveProperty("continuesInterruptedRuns");
    expect(display).not.toHaveProperty("service");
    expect(display.channels).toEqual([{ id: "C123", name: "here" }]);
    expect(display.users).toEqual([{ id: "U1", userName: "peer", displayName: "Peer" }]);
    await runtime.shutdown();
  });

  test("a channel /new commit cannot take another office or sibling session", async () => {
    const { channelCommit } = await admittedRuntime();
    await createSession();
    const foreign = channelCommit("C456");
    await Reflect.apply(foreign, undefined, [testAddress]);
    expect(bot.postMessage).not.toHaveBeenCalled();
    await foreign();
    expect(bot.postMessage).toHaveBeenCalledWith("C456", expect.stringContaining("reset"));
    expect(await resetCount()).toBe(0);
    const thread = channelCommit("C123", "1000.1");
    await Reflect.apply(thread, undefined, ["C123"]);
    await thread();
    expect(await resetCount("C123:1000.1")).toBe(1);
    expect(await resetCount()).toBe(0);
  });

  test("an unadmitted /new cannot reset another office's session", async () => {
    const runtime = makeRuntime();
    await createSession();
    expect(runtime).not.toHaveProperty("handleNewCommand");
    expect(await resetCount()).toBe(0);
  });

  test("replacing factory controls cannot redirect disposal of a materialized session", async () => {
    const runner = fakeRunner();
    const close = runner.dispose;
    const runtime = makeRuntime({ runnerFactory: fakeRunnerFactory(runner) });
    const { event, context } = makeEventAndContext("1000.001");
    await runtime.handleEvent(event, bot, context);
    const foreign = vi.fn().mockResolvedValue(undefined);
    runner.dispose = foreign;
    await runtime.shutdown();
    expect(foreign).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  });
  test("single-flights concurrent runner creation for one runtime key", async () => {
    const runner = fakeRunner();
    let releaseCreate!: () => void;
    const gate = new Promise<void>((resolve) => (releaseCreate = resolve));
    const create = vi.fn<RunnerFactory>(async () => {
      await gate;
      return runner;
    });
    const runtime = makeRuntime({ runnerFactory: create });
    const first = makeEventAndContext("1000.001");
    const second = makeEventAndContext("1000.002");
    first.context.platform = { ...testPlatform, trustModel: "open-trigger" };
    second.context.platform = { ...testPlatform, trustModel: "open-trigger" };

    const left = runtime.runSession({ event: first.event, bot, context: first.context });
    const right = runtime.runSession({ event: second.event, bot, context: second.context });
    await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
    releaseCreate();
    await Promise.all([left, right]);

    expect(runner.run).toHaveBeenCalledTimes(2);
    expect(create).toHaveBeenCalledOnce();
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ trustModel: "open-trigger", signal: expect.any(AbortSignal) }),
    );
    await runtime.shutdown();
  });

  test("normalizes omitted platform trust before runner materialization", async () => {
    const create = fakeRunnerFactory(fakeRunner());
    const runtime = makeRuntime({ runnerFactory: create });
    const { event, context } = makeEventAndContext("1000.01");
    const platformWithoutTrust = { ...context.platform };
    delete platformWithoutTrust.trustModel;
    context.platform = platformWithoutTrust;

    await runtime.handleEvent(event, bot, context);

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ trustModel: "membership", signal: expect.any(AbortSignal) }),
    );
    await runtime.shutdown();
  });

  test("uses runtime models for the default /model command handler", async () => {
    const stateDir = join(workingDir, "state");
    mkdirSync(stateDir, { recursive: true });
    const modelsJsonPath = join(stateDir, "models.json");
    writeFileSync(
      modelsJsonPath,
      JSON.stringify({
        providers: {
          "custom-provider": {
            api: "openai-completions",
            apiKey: "test-key",
            models: [{ id: "custom-model" }],
          },
        },
      }),
    );
    const models = MikanModels.create({
      modelsJsonPath,
    });
    const responder = makeResponder();
    const { runtime, channelCommit } = await admittedResetRuntime(
      makeRuntimeOptions({ models }),
      bot,
      responder,
    );
    const { event, context } = makeEventAndContext("1000.0");
    event.text = "/model custom-provider/custom-model";
    context.message.text = event.text;

    await runtime.handleEvent(event, bot, context);

    expect(context.responder.respondDiagnostic).not.toHaveBeenCalledWith(
      expect.stringContaining("Switched:"),
      expect.anything(),
    );
    await channelCommit("C123", undefined, event.text)();
    expect(responder.respondDiagnostic).toHaveBeenCalledWith(
      expect.stringContaining("Switched: `custom-provider/custom-model`"),
      { style: "muted" },
    );
  });

  test("Slack status pending does not delay actual runtime runner or settlement", async () => {
    const runner = fakeRunner();
    const runtime = makeRuntime({ runnerFactory: fakeRunnerFactory(runner) });
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const status = vi.fn().mockReturnValue(pending);
    const slack: SlackResponderBot & MessagingBot = {
      ...bot,
      getUser: () => undefined,
      getMessagingInfo: () => testPlatform,
      setAssistantStatus: status,
      postInThread: vi.fn(),
      postInThreadBlocks: vi.fn(),
      deleteMessage: vi.fn(),
      tryReserveStreamStart: vi.fn(),
      startMessageStream: vi.fn(),
      appendMessageStream: vi.fn(),
      stopMessageStream: vi.fn(),
      uploadFile: vi.fn(),
      addReaction: vi.fn(),
    };
    const { event, context: base } = makeEventAndContext("1000.05");
    const context = {
      ...base,
      responder: createSlackResponder({ ...event, channel: "C123" } as SlackEvent, slack),
    };
    const done = runtime.handleEvent(event, slack, context);
    try {
      await vi.waitFor(() => expect(runner.run).toHaveBeenCalledTimes(1), { timeout: 200 });
      await done;
      expect(status.mock.calls.map((call) => call[2])).toEqual(["Thinking", ""]);
    } finally {
      release();
      await done;
    }
  });

  test("turn presentation cannot control the adapter lifecycle or publish after settlement", async () => {
    const runner = fakeRunner();
    const runtime = makeRuntime({ runnerFactory: fakeRunnerFactory(runner) });
    const { event, context } = makeEventAndContext("1000.001");
    await runtime.runSession({ event, bot, context });
    const [, sink] = vi.mocked(runner.run).mock.calls[0]!;
    expect(sink).not.toHaveProperty("setWorking");
    expect(sink).not.toHaveProperty("setTyping");
    expect(sink).not.toHaveProperty("deleteResponse");
    await expect(sink.replaceResponse("late")).rejects.toThrow(/retired/i);
    expect(context.responder.replaceResponse).not.toHaveBeenCalled();
    await runtime.shutdown();
  });

  test("driver cannot inject an overflow callback into the adapter", async () => {
    const runner = fakeRunner();
    const foreign = vi.fn(() => "https://foreign.example");
    vi.mocked(runner.run).mockImplementation(async (_message, sink) => {
      await Reflect.apply(sink.replaceResponse, sink, [
        "answer",
        { final: true, createOverflowLink: foreign },
      ]);
      return { stopReason: "stop" };
    });
    const { event, context } = makeEventAndContext("1000.009");
    vi.mocked(context.responder.replaceResponse).mockImplementation(async (_text, options) => {
      options?.createOverflowLink?.();
    });
    const runtime = makeRuntime({ runnerFactory: fakeRunnerFactory(runner) });
    await runtime.runSession({ event, context, bot });
    expect(context.responder.replaceResponse).toHaveBeenCalledOnce();
    expect(foreign).not.toHaveBeenCalled();
    await runtime.shutdown();
  });

  test("only the admitted command can issue its session link without selectors", async () => {
    await createSession();
    let issue: (() => string | undefined) | undefined;
    const options = { ...makeRuntimeOptions(), portalBaseUrl: "https://portal.example" };
    const handler = vi
      .spyOn(SessionViewCommandHandler.prototype, "tryHandle")
      .mockImplementation(async (context) => {
        issue = context.services.issueSessionLink;
        expect(issue).toBeTypeOf("function");
        expect(() => Reflect.apply(issue!, undefined, ["C456"])).toThrow();
        const session = await SessionStore.open(office, "C123");
        try {
          await session.reset();
        } finally {
          await session.close();
        }
        const url = new URL(issue!()!);
        const token = options.sessionViewTokenStore.peek(url.searchParams.get("token")!)!;
        expect(await token.current()).toBe(false);
        await expect(token.inspectSession({ offset: 0, limit: 10 })).rejects.toThrow();
        return true;
      });
    const { runtime, channelCommit } = await admittedResetRuntime(options, bot, makeResponder());
    try {
      await channelCommit("C123", undefined, "/session")();
      expect(handler).toHaveBeenCalled();
      expect(() => issue!()).toThrow(/retired|admitted/i);
    } finally {
      handler.mockRestore();
      await runtime.shutdown();
    }
  });
  test("overflow link is lazy, pinned to the admitted actor and thread, and expires with the turn", async () => {
    const runner = fakeRunner(),
      options = makeRuntimeOptions({ runnerFactory: fakeRunnerFactory(runner) });
    const reply = makeResponder(),
      create = vi.spyOn(options.sessionViewTokenStore, "create");
    let retained: (() => string) | undefined;
    vi.mocked(reply.replaceResponse).mockImplementation(async (_text, opts) => {
      retained = opts?.createOverflowLink;
      expect(retained).toBeDefined();
      expect(retained!()).toBe(retained!());
    });
    vi.mocked(runner.run).mockImplementation(async (message, sink) => {
      message.userId = "other";
      message.sessionKey = "other";
      await sink.replaceResponse("answer", { final: true });
      return { stopReason: "stop" };
    });
    const { runtime, channelCommit } = await admittedResetRuntime(
      { ...options, portalBaseUrl: "https://portal.example" },
      bot,
      reply,
    );
    await channelCommit("C123", "1000.5", "hello")();
    expect(create).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        platform: "slack",
        platformUserId: "peer",
        conversationId: "C123",
        sessionKey: "C123:1000.5",
      }),
    );
    expect(() => retained!()).toThrow(/retired/i);
    await runtime.shutdown();
  });

  test.each(["message", "session_view"] as const)(
    "unbound %s cannot deliver files",
    async (type) => {
      const runner = fakeRunner();
      const { event, context } = makeEventAndContext("1000.002");
      const delivery = vi.fn();
      if (type === "session_view") Object.assign(context.responder, { attachBytes: delivery });
      const outcome = vi.fn();
      vi.mocked(runner.run).mockImplementation(async (_message, sink) => {
        expect(sink).not.toHaveProperty("uploadFile");
        await sink
          .attachBytes(Buffer.from("payload"), "report.txt", undefined, 1)
          .then(() => outcome("delivered"), outcome);
        return { stopReason: "stop" };
      });
      const { runtime, channelCommit } = await admittedResetRuntime(
        makeRuntimeOptions({ runnerFactory: fakeRunnerFactory(runner) }),
        bot,
        context.responder,
      );
      if (type === "session_view") await channelCommit("C123", undefined, event.text, type)();
      else await runtime.runSession({ event, bot, context });
      expect(runner.run).toHaveBeenCalledOnce();
      expect(outcome).toHaveBeenCalledExactlyOnceWith(new Error("No admitted file destination"));
      expect(context.responder.uploadFile).not.toHaveBeenCalled();
      expect(delivery).not.toHaveBeenCalled();
      await runtime.shutdown();
    },
  );

  test("runner construction cannot read another office through the history service or inspect the thread root record", async () => {
    const runner = fakeRunner();
    const create = fakeRunnerFactory(runner);
    const runtime = makeRuntime({ runnerFactory: create });
    const { event, context } = makeEventAndContext("1000.81");
    await runtime.handleEvent(event, bot, context);
    expect(create).toHaveBeenCalledOnce();
    const [options] = create.mock.calls[0]!;
    expect(options).not.toHaveProperty("chatHistory");
    expect(options).not.toHaveProperty("sessionScope");
    expect(Object.keys(options).toSorted()).toEqual([
      "address",
      "sessionKey",
      "signal",
      "threadSessionName",
      "trustModel",
    ]);
  });

  test("waits for chat history persistence before the agent run", async () => {
    const runner = fakeRunner();
    const runtime = makeRuntime({ runnerFactory: fakeRunnerFactory(runner) });
    let releaseSync!: () => void;
    const syncGate = new Promise<void>((resolve) => {
      releaseSync = resolve;
    });
    vi.mocked(runner.syncChatHistory).mockReturnValue(syncGate);
    const order: string[] = [];
    vi.mocked(runner.syncChatHistory).mockImplementation(async () => {
      order.push("sync:start");
      await syncGate;
      order.push("sync:end");
    });
    vi.mocked(runner.run).mockImplementation(async () => {
      order.push("run");
      return { stopReason: "stop" };
    });
    const { event, context } = makeEventAndContext("1000.05");

    const done = runtime.handleEvent(event, bot, context);
    await vi.waitFor(() => expect(order).toEqual(["sync:start"]));
    expect(runner.run).not.toHaveBeenCalled();

    releaseSync();
    await done;
    expect(order).toEqual(["sync:start", "sync:end", "run"]);
  });

  test("two events on one session key run serially, not concurrently", async () => {
    const { models, faux } = createFauxModels();
    const runtime = makeRuntime({ models });

    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => (releaseFirst = resolve));
    faux.setResponses([
      async () => {
        order.push("run1:start");
        await firstGate;
        order.push("run1:end");
        return fauxAssistantMessage("first");
      },
      () => {
        order.push("run2:start");
        return fauxAssistantMessage("second");
      },
    ]);

    const first = makeEventAndContext("1000.1");
    const second = makeEventAndContext("1000.2");

    const firstDone = runtime.handleEvent(first.event, bot, first.context);
    await vi.waitFor(() => expect(order).toContain("run1:start"));
    expect(runtime.isRunning(testAddress, "C123")).toBe(true);
    expect(runtime.getRunningSessions().map((session) => session.sessionKey)).toEqual(["C123"]);

    const secondDone = runtime.handleEvent(second.event, bot, second.context);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(order).not.toContain("run2:start");

    releaseFirst();
    await Promise.all([firstDone, secondDone]);

    expect(order).toEqual(["run1:start", "run1:end", "run2:start"]);
    expect(runtime.isRunning(testAddress, "C123")).toBe(false);
    expect(first.context.responder.replaceResponse).toHaveBeenCalledWith(
      expect.stringContaining("first"),
      expect.anything(),
    );
    expect(second.context.responder.replaceResponse).toHaveBeenCalledWith(
      expect.stringContaining("second"),
      expect.anything(),
    );
  });

  test("reuses the cached session writer across incremental history sync", async () => {
    const { models, faux } = createFauxModels();
    faux.setResponses([fauxAssistantMessage("first reply"), fauxAssistantMessage("second reply")]);
    const { channelCommit } = await admittedRuntime({ models });
    const logPath = join(conversationDir, "log.jsonl");
    writeFileSync(
      logPath,
      `${JSON.stringify({ date: new Date().toISOString(), ts: "1", user: "U2", text: "before first turn" })}\n`,
    );

    await channelCommit("C123", undefined, "message 2")();

    writeFileSync(
      logPath,
      [
        JSON.stringify({
          date: new Date().toISOString(),
          ts: "3",
          user: "U2",
          text: "between turns",
        }),
        JSON.stringify({
          date: new Date().toISOString(),
          ts: "4",
          user: "U1",
          text: "message 4",
        }),
      ].join("\n") + "\n",
      { flag: "a" },
    );
    await channelCommit("C123", undefined, "message 4")();

    const serialized = await sessionText("C123");
    expect(serialized.match(/between turns/g)).toHaveLength(1);
    expect(serialized).toContain("second reply");
  });
});

describe("ConversationRuntime lifecycle", () => {
  test("global refresh defers invalidation until the busy conversation settles", async () => {
    const { models, faux } = createFauxModels();
    const created: PiAgentWrapper[] = [];
    const { runtime, channelCommit } = await admittedRuntime({
      models,
      runnerFactory: async (options) => {
        const runner = await createRunner({
          ...options,
          office,
          models,
          eventTool: createEventTool(new OfficeEventStore(office.eventFiles())),
          execution: localExecution(office),
        });
        vi.spyOn(runner, "dispose");
        created.push(runner);
        return runner;
      },
    });
    let started = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    faux.setResponses([
      async () => {
        started = true;
        await gate;
        return fauxAssistantMessage("first");
      },
      fauxAssistantMessage("second"),
    ]);

    const firstDone = channelCommit(testAddress.conversationId, undefined, "hello")();
    await vi.waitFor(() => expect(started).toBe(true));

    expect(created).toHaveLength(1);
    const oldRunner = created[0]!;
    const dispose = oldRunner.dispose;

    expect(runtime.refreshAllConversations()).toEqual({ busy: [testAddress] });
    expect(runtime.refreshAllConversations()).toEqual({ busy: [testAddress] });
    expect(dispose).not.toHaveBeenCalled();

    release();
    await firstDone;
    expect(dispose).toHaveBeenCalledOnce();
    expect(created).toHaveLength(1);

    await channelCommit(testAddress.conversationId, undefined, "hello again")();

    expect(created).toHaveLength(2);
    expect(created[1]).not.toBe(oldRunner);
  });

  test("unadmitted DM-shaped /new cannot reset the active session", async () => {
    const { models } = createFauxModels();
    const runtime = makeRuntime({ models });
    await createSession();
    const { event, context } = makeEventAndContext("1000.25");
    event.conversationKind = "direct";
    event.text = "/new";
    context.message.conversationKind = "direct";
    context.message.text = "/new";
    await runtime.handleEvent(event, bot, context);
    expect(await resetCount()).toBe(0);
    expect(bot.postMessage).not.toHaveBeenCalledWith(
      "C123",
      "Conversation reset. Send a new message to start fresh.",
    );
  });

  test("new waits for the active run settlement before resetting and disposing", async () => {
    let settle!: () => void;
    const runGate = new Promise<void>((resolve) => (settle = resolve));
    const runner = fakeRunner();
    vi.mocked(runner.run).mockImplementation(async () => {
      await runGate;
      return { stopReason: "stop" };
    });
    const { runtime, channelReset } = await admittedRuntime({
      runnerFactory: fakeRunnerFactory(runner),
    });
    const { event, context } = makeEventAndContext("1000.2");
    const run = runtime.handleEvent(event, bot, context);
    await vi.waitFor(() => expect(runner.run).toHaveBeenCalledOnce());

    const reset = channelReset();
    await vi.waitFor(() => expect(vi.mocked(runner.run).mock.calls[0]?.[4]?.aborted).toBe(true));

    expect(await resetCount()).toBe(0);
    expect(runner.dispose).not.toHaveBeenCalled();
    expect(bot.postMessage).not.toHaveBeenCalledWith(
      "C123",
      "Conversation reset. Send a new message to start fresh.",
    );

    settle();
    await run;
    await reset;

    await vi.waitFor(async () => {
      expect(await resetCount()).toBe(1);
    });
    expect(runner.dispose).toHaveBeenCalledOnce();
    expect(bot.postMessage).toHaveBeenCalledWith(
      "C123",
      "Conversation reset. Send a new message to start fresh.",
    );
  });

  test("idle stop acknowledgement is delivered without writing Office history", async () => {
    const transport = { ...bot, logBotResponse: vi.fn() };
    await makeRuntime({}).handleStop(testAddress, "C123", transport);
    expect(transport.postMessage).toHaveBeenCalledWith(
      "C123",
      expect.stringContaining("Nothing running."),
    );
    expect(transport.logBotResponse).not.toHaveBeenCalled();
  });

  test.each(["stop", "force stop"])(
    "%s delivers Stopped without writing it to Office history",
    async (mode) => {
      const runner = fakeRunner();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      vi.mocked(runner.run).mockImplementation(async () => {
        await gate;
        return { stopReason: "aborted" };
      });
      const runtime = makeRuntime({ runnerFactory: fakeRunnerFactory(runner) });
      const transport = { ...bot, logBotResponse: vi.fn() };
      const { event, context } = makeEventAndContext("1000.3");
      const run = runtime.handleEvent(event, transport, context);
      await vi.waitFor(() => expect(runner.run).toHaveBeenCalledOnce());
      const stop =
        mode === "stop"
          ? runtime.handleStop(testAddress, "C123", transport)
          : runtime.forceStop(testAddress, "C123");
      release();
      await Promise.all([run, stop]);
      if (mode === "stop")
        expect(transport.updateMessage).toHaveBeenCalledWith(
          "C123",
          "TS",
          expect.stringContaining("Stopped."),
        );
      else
        expect(transport.postMessage).toHaveBeenCalledWith(
          "C123",
          expect.stringContaining("Stopped."),
        );
      expect(
        transport.logBotResponse.mock.calls.some(([, text]) => text.includes("Stopped.")),
      ).toBe(false);
    },
  );

  test("force stop keeps a session running until its run settles", async () => {
    const { models, faux } = createFauxModels();
    const runtime = makeRuntime({ models });
    let started = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    faux.setResponses([
      async () => {
        started = true;
        await gate;
        return fauxAssistantMessage("stopped");
      },
    ]);
    const { event, context } = makeEventAndContext("1000.3");
    const run = runtime.handleEvent(event, bot, context);
    await vi.waitFor(() => expect(started).toBe(true));

    runtime.forceStop(testAddress, "C123");
    expect(runtime.isRunning(testAddress, "C123")).toBe(true);

    release();
    await run;
    expect(runtime.isRunning(testAddress, "C123")).toBe(false);
  });

  test("shutdown deadline aborts the run and posts a restart notice", async () => {
    const { models, faux } = createFauxModels();
    const runtime = makeRuntime({ models });
    let started = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    faux.setResponses([
      async () => {
        started = true;
        await gate;
        return fauxAssistantMessage("late");
      },
    ]);
    const { event, context } = makeEventAndContext("1000.4");
    const transport = { ...bot, logBotResponse: vi.fn() };
    const run = runtime.handleEvent(event, transport, context);
    await vi.waitFor(() => expect(started).toBe(true));

    const shutdown = runtime.shutdown(0);
    release();
    await run;
    await shutdown;

    expect(bot.postMessage).toHaveBeenCalledWith(
      "C123",
      expect.stringContaining("Restarting for an update"),
    );
    expect(transport.logBotResponse).not.toHaveBeenCalled();
    expect(runtime.isRunning(testAddress, "C123")).toBe(false);
  });

  test("shutdown leaves a run running when its platform continues interrupted runs", async () => {
    const { models, faux } = createFauxModels();
    const runtime = makeRuntime({ models });
    let started = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    faux.setResponses([
      async () => {
        started = true;
        await gate;
        return fauxAssistantMessage("late");
      },
    ]);
    const { event, context } = makeEventAndContext("1000.5");
    context.platform = { ...testPlatform, continuesInterruptedRuns: true };
    const run = runtime.handleEvent(event, bot, context);
    await vi.waitFor(() => expect(started).toBe(true));

    await runtime.shutdown(0);

    expect(started).toBe(true);
    expect(bot.postMessage).not.toHaveBeenCalledWith(
      "C123",
      expect.stringContaining("Restarting for an update"),
    );
    release();
    await run;
  });

  test("a public message ID cannot skip history sync or smuggle a transcript pin", async () => {
    const runner = fakeRunner();
    const runtime = makeRuntime({ runnerFactory: fakeRunnerFactory(runner) });
    const { event, context } = makeEventAndContext(continuedRunId("C123"));
    context.message.transcriptPin = {};
    Object.assign(context.message, { unregisteredService: vi.fn() });
    await runtime.handleEvent(event, bot, context);
    expect(runner.syncChatHistory).toHaveBeenCalledOnce();
    const turn = vi.mocked(runner.run).mock.calls[0]![0];
    expect(turn.transcriptPin).toBeUndefined();
    expect(turn).not.toHaveProperty("unregisteredService");
  });

  test("new creates a clean session immediately without changing memory", async () => {
    const runner = fakeRunner();
    const { runtime, dmReset } = await admittedRuntime({
      runnerFactory: fakeRunnerFactory(runner),
    });
    const materialize = makeEventAndContext("2");
    await runtime.handleEvent(materialize.event, bot, materialize.context);
    const memoryPath = join(conversationDir, "MEMORY.md");
    writeFileSync(memoryPath, "stable anchor\n");

    await dmReset();

    expect(await resetCount()).toBe(1);
    expect(readFileSync(memoryPath, "utf-8")).toBe("stable anchor\n");
    expect(runner.dispose).toHaveBeenCalledOnce();
    expect(bot.postMessage).toHaveBeenCalledWith(
      "C123",
      "Conversation reset. Send a new message to start fresh.",
    );
  });

  test("new can reset an unmaterialized session without creating a runner", async () => {
    const { runtime, channelReset } = await admittedRuntime();

    await channelReset();

    expect(await resetCount()).toBe(1);
    expect(runtime.getRunningSessions()).toEqual([]);
  });

  test("an old shared top-level session keeps serving new messages", async () => {
    const runner = fakeRunner();
    const runtime = makeRuntime({ runnerFactory: fakeRunnerFactory(runner) });
    await createSession();

    const { event, context } = makeEventAndContext("3");
    await runtime.handleEvent(event, bot, context);

    expect(runner.run).toHaveBeenCalledOnce();
    expect(runner.dispose).not.toHaveBeenCalled();
    expect(await resetCount()).toBe(0);
  });

  test("reset boundary survives recreation without disabling later incremental sync", async () => {
    writeFileSync(
      join(conversationDir, "log.jsonl"),
      [
        JSON.stringify({ date: new Date().toISOString(), ts: "1", user: "U1", text: "old" }),
        JSON.stringify({
          date: new Date().toISOString(),
          ts: "2",
          text: "old reply",
          isMessagingBot: true,
        }),
      ].join("\n") + "\n",
    );
    const sync = new ChatHistorySync({ isCommandText });
    await sync.resetSession({ office, chat: historyReader(office), sessionKey: "C123" });

    const syncOnce = async (file: string) => {
      const session = await SessionStore.open(office, file);
      try {
        await sync.syncSessionManager({
          office,
          chat: historyReader(office),
          sessionKey: "C123",
          sessionManager: session,
        });
      } finally {
        await session.close();
      }
    };

    const freshFile = "C123";
    await syncOnce(freshFile);
    expect(await sessionText(freshFile)).not.toContain('"text":"old"');

    writeFileSync(
      join(conversationDir, "log.jsonl"),
      JSON.stringify({ date: new Date().toISOString(), ts: "3", user: "U1", text: "new" }) + "\n",
      { flag: "a" },
    );
    await syncOnce(freshFile);
    expect(await sessionText(freshFile)).toContain("new");
  });

  test("new resets an idle session immediately", async () => {
    const { models } = createFauxModels();
    const { dmReset } = await admittedRuntime({ models });
    await createSession();

    await dmReset();

    await vi.waitFor(() => {
      expect(bot.postMessage).toHaveBeenCalledWith(
        "C123",
        "Conversation reset. Send a new message to start fresh.",
      );
    });
    expect(await resetCount()).toBe(1);
  });

  test("new and later top-level messages do not wait for a run in another session", async () => {
    let releaseThread!: () => void;
    const threadGate = new Promise<void>((resolve) => (releaseThread = resolve));
    const threadRunner = fakeRunner();
    vi.mocked(threadRunner.run).mockImplementation(async () => {
      await threadGate;
      return { stopReason: "stop" };
    });
    const topLevelRunner = fakeRunner();
    const { runtime, channelReset } = await admittedRuntime({
      runnerFactory: vi.fn<RunnerFactory>(async (options) =>
        options.sessionKey === "C123" ? topLevelRunner : threadRunner,
      ),
    });
    await createSession();
    await registerThreadSession({ office, sessionKey: "C123:1000.5" });
    const thread = makeEventAndContext("task:1000.5");
    thread.event.thread_ts = "1000.5";
    thread.event.sessionKey = "C123:1000.5";
    thread.context.message.sessionKey = "C123:1000.5";
    thread.context.message.threadTs = "1000.5";
    const threadRun = runtime.handleEvent(thread.event, bot, thread.context);
    await vi.waitFor(() => expect(threadRunner.run).toHaveBeenCalledOnce());

    await channelReset();
    const next = makeEventAndContext("1000.6");
    await runtime.handleEvent(next.event, bot, next.context);

    expect(await resetCount()).toBe(1);
    expect(topLevelRunner.run).toHaveBeenCalledOnce();
    expect(runtime.isRunning(testAddress, "C123:1000.5")).toBe(true);
    releaseThread();
    await threadRun;
  });
});

describe("ConversationRuntime compact command", () => {
  async function longChannel(
    runtime: ReturnType<typeof makeRuntime>,
    faux: ReturnType<typeof fauxProvider>,
  ) {
    for (let i = 0; i < 5; i++) {
      faux.setResponses([fauxAssistantMessage(`answer ${i} ${"detail ".repeat(2500)}`)]);
      const { event, context } = makeEventAndContext(`2000.${i}`);
      event.text = `question ${i} ${"context ".repeat(2500)}`;
      context.message.text = event.text;
      await runtime.handleEvent(event, bot, context);
    }
  }

  function compactCommand(text: string) {
    const { event, context } = makeEventAndContext("2000.9");
    event.text = text;
    context.message.text = text;
    return { event, context };
  }

  test("compact summarizes a shared conversation with the given instructions and reports the sizes", async () => {
    const { models, faux } = createFauxModels();
    const runtime = makeRuntime({ models });
    await longChannel(runtime, faux);
    let summaryRequest = "";
    faux.setResponses([
      (context) => {
        summaryRequest = JSON.stringify(context.messages.at(-1));
        return fauxAssistantMessage("SUMMARY: five questions were answered.");
      },
    ]);
    const { event, context } = compactCommand("/compact keep the question numbers");

    await runtime.handleEvent(event, bot, context);

    expect(summaryRequest).toContain("keep the question numbers");
    expect(context.responder.respondDiagnostic).toHaveBeenCalledWith(
      expect.stringMatching(/Context compacted: about [\d,]+ → [\d,]+ tokens/),
      { style: "muted" },
    );
    const inspection = await SessionStore.inspect(office, "C123");
    expect(JSON.stringify((await inspection!.buildSessionContext()).messages[0])).toContain(
      "SUMMARY",
    );
  });

  test("compact reports when there is nothing to compact", async () => {
    const { models, faux } = createFauxModels();
    const runtime = makeRuntime({ models });
    faux.setResponses([fauxAssistantMessage("hi")]);
    const first = makeEventAndContext("2001.1");
    await runtime.handleEvent(first.event, bot, first.context);
    const calls = faux.state.callCount;
    const { event, context } = compactCommand("/compact");

    await runtime.handleEvent(event, bot, context);

    expect(faux.state.callCount).toBe(calls);
    expect(context.responder.respondDiagnostic).toHaveBeenCalledWith(
      expect.stringContaining("Nothing to compact yet"),
      { style: "muted" },
    );
  });
});

describe("ChatHistorySync session scope", () => {
  test("uses a pre-registered empty thread session for event anchors", async () => {
    const channelSession = await SessionStore.open(office, "C123");
    await channelSession.appendMessage({
      role: "user",
      content: [{ type: "text", text: "channel history should not leak" }],
      timestamp: 1,
    });
    await channelSession.close();
    await registerThreadSession({
      office,
      sessionKey: "C123:2000.0001",
    });

    const sessionScope = await new ChatHistorySync({ isCommandText }).resolveSessionScope({
      office,
      chat: historyReader(office),
      sessionKey: "C123:2000.0001",
    });

    expect(sessionScope.threadRootMessage).toBeNull();
    expect(await sessionText("C123:2000.0001")).not.toContain("channel history should not leak");
  });
});

test.each([
  ["/login forget github", "Vault"],
  ["/admin", "Admin"],
])(
  "%s from a session link or button is refused before it can act for the link's issuer",
  async (text) => {
    const runtime = makeRuntime();
    const address = createOfficeAddress("slack", "D123");
    const responder = makeResponder();
    const event: ConversationEvent = {
      address,
      type: "session_view",
      conversationKind: "direct",
      ts: "1700000000.000200",
      user: "U1",
      text,
      sessionKey: "D123",
    };

    await runtime.handleEvent(event, bot, {
      address,
      message: {
        address,
        id: event.ts,
        sessionKey: "D123",
        conversationKind: "direct",
        userId: "U1",
        text,
        attachments: [],
      },
      responder,
      platform: testPlatform,
    });

    const replies = [responder.respond, responder.respondDiagnostic].flatMap(
      (reply) => vi.mocked(reply).mock.calls,
    );
    expect(JSON.stringify(replies)).toContain("only works when you send it in the chat app itself");
  },
);

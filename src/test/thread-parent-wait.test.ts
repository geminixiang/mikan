import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { resolveStopTarget } from "../adapters/shared.js";
import { MikanModels } from "../harness/models.js";
import type {
  ConversationResponder,
  MessagingBot,
  MessagingInfo,
  RunnerFactory,
} from "../runtime/types.js";
import { SessionStore } from "../sessions/session-store.js";
import { createGlobalSettingsFile } from "../settings/index.js";
import { admittedConversationRuntime } from "./fixtures/admitted-conversation.js";
import { runtimeServices } from "./runtime-services.js";
import { createWorkspace, settingsStore } from "./workspace-fixture.js";

const address = { platform: "slack", conversationId: "C123" } as const;
const platform: MessagingInfo = {
  name: "slack",
  formattingGuide: "",
  channels: [],
  users: [],
  trustModel: "membership",
};
type Runner = Awaited<ReturnType<RunnerFactory>>;

interface Turn {
  sessionKey: string;
  id: string;
  text: string;
  signal: AbortSignal;
  finish(): void;
}

async function channel() {
  const dir = mkdtempSync(join(tmpdir(), "mikan-thread-wait-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const stateDir = join(dir, "state");
  mkdirSync(stateDir, { recursive: true });
  createGlobalSettingsFile(settingsStore(stateDir));
  const workspace = createWorkspace({ root: join(dir, "workspace"), stateDir });
  const office = workspace.office(address);
  office.ensure();
  const turns: Turn[] = [];
  const names = new Map<string, string | undefined>();
  const runnerFactory: RunnerFactory = async ({ sessionKey, threadSessionName }) => {
    names.set(sessionKey, threadSessionName);
    const run: Runner["run"] = (message, _responder, _platform, _submission, signal) =>
      new Promise((resolve) => {
        turns.push({
          sessionKey,
          id: message.id,
          text: message.text,
          signal,
          finish: () => resolve({ stopReason: signal.aborted ? "aborted" : "stop" }),
        });
      });
    return {
      run,
      syncChatHistory: async () => {},
      dispose: async () => {},
      compact: async () => ({ compacted: false }),
    };
  };
  const responder: ConversationResponder = {
    respond: vi.fn(async () => {}),
    replaceResponse: vi.fn(async () => {}),
    respondDiagnostic: vi.fn(async () => {}),
    setTyping: vi.fn(async () => {}),
    setWorking: vi.fn(async () => {}),
    uploadFile: vi.fn(async () => {}),
    deleteResponse: vi.fn(async () => {}),
  };
  const bot = {
    start: async () => {},
    stop: async () => {},
    postMessage: vi.fn(async (_channel: string, _text: string) => "TS"),
    postInThread: vi.fn(async (_channel: string, _thread: string, _text: string) => "TS"),
    updateMessage: vi.fn(async () => {}),
    conversationKindOf: () => "shared" as const,
    getMessagingInfo: () => platform,
  } satisfies MessagingBot;
  const { runtime, channelCommit } = await admittedConversationRuntime(
    {
      workspace,
      ...runtimeServices(stateDir),
      models: MikanModels.create({ modelsJsonPath: join(stateDir, "models.json") }),
      runnerFactory,
    },
    bot,
    responder,
  );
  onTestFinished(async () => {
    for (const turn of turns) turn.finish();
    await runtime.shutdown(0);
  });
  const logged = (line: Record<string, unknown>) =>
    appendFileSync(
      office.logPath,
      `${JSON.stringify({ date: "2026-12-27T00:00:00.000Z", ...line })}\n`,
    );
  const say = (text: string, thread?: string) => channelCommit("C123", thread, text)();
  const turn = (text: string) => turns.find((candidate) => candidate.text === text);
  const started = (text: string) => vi.waitFor(() => expect(turn(text)).toBeDefined());
  const waiting = (thread: string) =>
    vi.waitFor(() => expect(runtime.isRunning(address, `C123:${thread}`)).toBe(true));
  const triggerOf = (text: string) => turn(text)?.id ?? "";
  const seedOf = async (sessionKey: string) =>
    JSON.stringify(await (await SessionStore.inspect(office, sessionKey))?.getEntries());
  return {
    runtime,
    bot,
    responder,
    logged,
    say,
    turn,
    started,
    waiting,
    names,
    triggerOf,
    seedOf,
  };
}

const person = { user: "U1", userName: "alice" };
const answer = { user: "bot", isMessagingBot: true, sessionKey: "C123", replyTo: "1000.1" };

test.each([
  ["a person's earlier message", { ts: "1000.1", ...person, text: "old question" }],
  ["an earlier finished answer", { ts: "1000.2", ...answer, text: "old answer" }],
])(
  "a new thread under %s starts while the channel's main run is still going",
  async (_label, root) => {
    const { say, logged, started, turn } = await channel();
    logged(root);
    const main = say("long main task");
    await started("long main task");

    const thread = say("thread question", root.ts);
    await started("thread question");

    expect(turn("thread question")?.sessionKey).toBe(`C123:${root.ts}`);
    expect(turn("long main task")?.signal.aborted).toBe(false);
    turn("thread question")?.finish();
    await thread;
    turn("long main task")?.finish();
    await main;
  },
);

test("a new thread under an answer the main run has not recorded yet shows it is working, waits, and starts with the whole answer", async () => {
  const { say, logged, started, turn, responder, waiting, names, seedOf } = await channel();
  const main = say("long main task");
  await started("long main task");

  expect(responder.setTyping).toHaveBeenCalledTimes(1);
  const thread = say("thread question", "3000.1");
  await waiting("3000.1");
  expect(responder.setTyping).toHaveBeenCalledTimes(2);
  expect(responder.setTyping).toHaveBeenLastCalledWith(true);
  expect(turn("thread question")).toBeUndefined();

  logged({ ts: "3000.1", ...answer, text: "The whole final answer\nwith a second line" });
  turn("long main task")?.finish();
  await main;
  await started("thread question");
  expect(names.get("C123:3000.1")).toBe("[bot]: The whole final answer");
  const seed = await seedOf("C123:3000.1");
  expect(seed).toContain("[bot]: The whole final answer\\nwith a second line");
  turn("thread question")?.finish();
  await thread;
});

test("a waiting thread starts once its root answer is recorded, even though the channel already runs its next message", async () => {
  const { say, logged, started, turn, waiting, names } = await channel();
  const first = say("first main task");
  await started("first main task");
  const second = say("second main task");
  const thread = say("thread question", "3000.1");
  await waiting("3000.1");
  expect(turn("thread question")).toBeUndefined();

  logged({ ts: "3000.1", ...answer, text: "Answer to the first task" });
  turn("first main task")?.finish();
  await first;
  await started("second main task");
  await started("thread question");

  expect(turn("second main task")?.signal.aborted).toBe(false);
  expect(names.get("C123:3000.1")).toBe("[bot]: Answer to the first task");
  turn("thread question")?.finish();
  await thread;
  turn("second main task")?.finish();
  await second;
});

test("a thread whose root never reaches the chat log starts when the main run ends", async () => {
  const { say, started, turn, waiting } = await channel();
  const main = say("long main task");
  await started("long main task");
  const thread = say("thread question", "3000.1");
  await waiting("3000.1");
  expect(turn("thread question")).toBeUndefined();

  turn("long main task")?.finish();
  await main;
  await started("thread question");
  turn("thread question")?.finish();
  await thread;
});

test("stop in a thread that is still waiting cancels that turn and leaves the main run alone", async () => {
  const { runtime, bot, say, started, turn, responder, waiting } = await channel();
  const main = say("long main task");
  await started("long main task");
  const thread = say("thread question", "3000.1");
  await waiting("3000.1");

  const target = resolveStopTarget({ handler: runtime, address, sessionKey: "C123:3000.1" });
  expect(target).toBe("C123:3000.1");
  await runtime.handleStop(address, "C123:3000.1", bot, "3000.1");
  await thread;

  expect(bot.postInThread.mock.calls).toEqual([
    ["C123", "3000.1", expect.stringContaining("Stopped.")],
  ]);
  expect(bot.postMessage).not.toHaveBeenCalled();
  expect(responder.setWorking).toHaveBeenLastCalledWith(false);
  expect(turn("long main task")?.signal.aborted).toBe(false);
  expect(runtime.isRunning(address, "C123:3000.1")).toBe(false);
  turn("long main task")?.finish();
  await main;
  expect(turn("thread question")).toBeUndefined();
});

test("a top-level stop ends the main run and lets the waiting thread turn start", async () => {
  const { runtime, bot, say, started, turn, waiting } = await channel();
  const main = say("long main task");
  await started("long main task");
  const thread = say("thread question", "3000.1");
  await waiting("3000.1");
  expect(turn("thread question")).toBeUndefined();

  const stop = runtime.handleStop(address, "C123", bot);
  await vi.waitFor(() => expect(turn("long main task")?.signal.aborted).toBe(true));
  turn("long main task")?.finish();
  await Promise.all([stop, main]);
  await started("thread question");
  expect(turn("thread question")?.signal.aborted).toBe(false);
  turn("thread question")?.finish();
  await thread;
});

test("a thread under the message the main run is answering waits for that run although its root is recorded", async () => {
  const { say, logged, started, turn, waiting, triggerOf } = await channel();
  const main = say("long main task");
  await started("long main task");
  const root = triggerOf("long main task");
  logged({ ts: root, ...person, text: "long main task" });

  const thread = say("follow-up while it answers", root);
  await waiting(root);
  expect(turn("follow-up while it answers")).toBeUndefined();

  turn("long main task")?.finish();
  await main;
  await started("follow-up while it answers");
  turn("follow-up while it answers")?.finish();
  await thread;
});

test("two first messages of one new thread run one after the other", async () => {
  const { say, logged, started, turn } = await channel();
  logged({ ts: "1000.1", ...person, text: "old question" });
  const main = say("long main task");
  await started("long main task");

  const first = say("first thread message", "1000.1");
  const second = say("second thread message", "1000.1");
  await started("first thread message");
  expect(turn("second thread message")).toBeUndefined();
  turn("first thread message")?.finish();
  await first;
  await started("second thread message");
  turn("second thread message")?.finish();
  await second;
  turn("long main task")?.finish();
  await main;
});

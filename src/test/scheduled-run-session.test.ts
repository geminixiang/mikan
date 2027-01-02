import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { MutableModels } from "@earendil-works/pi-ai";
import { OfficeEventStore } from "../events/index.js";
import * as log from "../log.js";
import { recordGauge, reportUserFacingError } from "../observability/index.js";
import { EventScheduler } from "../events/scheduler.js";
import { MikanModels } from "../harness/models.js";
import { runHistory } from "../harness/tools/history.js";
import { bindScheduleRecovery } from "../office/index.js";
import { officeInstallations } from "../office/installations.js";
import { readOfficeSchedules } from "../office/registered-file.js";
import { storedOfficeRecords } from "../office/scope.js";
import { createConversationRuntime } from "../runtime/conversation-runtime.js";
import { createRegistrationSource, noticeTransportRegistry } from "../runtime/registered-notice.js";
import { startTurnJournal } from "../runtime/turn-journal.js";
import { installSlackStartup } from "../runtime/slack-startup.js";
import type {
  ConnectNotices,
  ConversationEvent,
  ConversationRuntimeOptions,
  MessagingBot,
  NoticeRoute,
  RunnerFactory,
} from "../runtime/types.js";
import type { BoundSessionStorage, WorkspaceProjection } from "../office/types.js";
import { installSessionStorage, SessionStore } from "../sessions/session-store.js";

type StartupTranscript =
  NonNullable<ConversationRuntimeOptions["startupTranscripts"]> extends () => AsyncIterable<infer T>
    ? T
    : never;
type StartupConsumer<R> = Parameters<StartupTranscript["withOffice"]>[0] extends (
  scope: infer S,
) => unknown
  ? (scope: S) => Promise<R>
  : never;
import { createGlobalSettingsFile } from "../settings/index.js";
import { historyReader } from "./fixtures/history-reader.js";
import { localRunnerFactory } from "./local-execution.js";
import { runtimeServices } from "./runtime-services.js";
import { createWorkspace, settingsStore } from "./workspace-fixture.js";

vi.mock("../observability/index.js", async (original) => ({
  ...(await original<typeof import("../observability/index.js")>()),
  reportUserFacingError: vi.fn(),
  recordGauge: vi.fn(),
}));

const address = { platform: "slack", conversationId: "C123" } as const;
const EVERY_SECOND = "* * * * * *";
const POSTED_ID = "1700000000.000200";

type Runner = Awaited<ReturnType<RunnerFactory>>;
function runnerWith(run: Runner["run"]): Runner {
  return {
    run,
    syncChatHistory: async () => {},
    dispose: async () => {},
    compact: async () => ({ compacted: false }),
  };
}
function failsWhenStopped() {
  const run = vi.fn<Runner["run"]>(
    (_message, _responder, _platform, _submission, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("command was killed")));
      }),
  );
  return { run, runner: runnerWith(run) };
}

function installation(scheduledRunner?: Runner) {
  const dir = mkdtempSync(join(tmpdir(), "mikan-scheduled-run-"));
  const stateDir = join(dir, "state");
  mkdirSync(stateDir, { recursive: true });
  createGlobalSettingsFile(settingsStore(stateDir));
  writeFileSync(
    join(stateDir, "settings.json"),
    JSON.stringify({ llm: { provider: "faux", model: "faux-1", thinkingLevel: "off" } }),
  );
  const workspace = createWorkspace({ root: join(dir, "workspace"), stateDir });
  const office = workspace.office(address);
  office.ensure();
  const models = MikanModels.create({ modelsJsonPath: join(stateDir, "models.json") });
  const faux = fauxProvider();
  (models.models as MutableModels).setProvider(faux.provider);
  const records = storedOfficeRecords(stateDir, installSessionStorage, workspace);
  const journal = startTurnJournal(join(stateDir, "journal.sqlite"), records);
  const ports = noticeTransportRegistry(
    journal,
    records,
    officeInstallations(workspace, installSessionStorage).conflictsWithScheduledInstallation,
  );
  let connect!: ConnectNotices;
  const runnerFactory = vi.fn<RunnerFactory>((input) =>
    scheduledRunner && input.trustModel === "open-trigger"
      ? Promise.resolve(scheduledRunner)
      : localRunnerFactory(workspace, models)(input),
  );
  const runtime = createConversationRuntime({
    ...runtimeServices(stateDir),
    models,
    runnerFactory,
    notices: {
      connect: ports.connect,
      install: (fn) => {
        connect = fn;
      },
    },
  });
  const posts: { thread: string | undefined; sessionKey: string; text: string }[] = [];
  const commits: Promise<string>[] = [];
  ports.install("slack", (inspect) => (actual) => {
    const route = inspect(actual);
    if (!route) return undefined;
    return {
      installation: "T1",
      kind: "shared",
      offer: (commit) => {
        commits.push(
          commit().then(
            () => "settled",
            () => "rejected",
          ),
        );
        return "accepted";
      },
      reply: async (text) => {
        posts.push({ thread: route.thread, sessionKey: route.sessionKey, text });
        return POSTED_ID;
      },
    };
  });
  const scheduler = new EventScheduler(
    bindScheduleRecovery(workspace, readOfficeSchedules),
    connect,
  );
  onTestFinished(async () => {
    scheduler.stop();
    await runtime.shutdown(0);
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { office, faux, runtime, ports, connect, scheduler, posts, commits, runnerFactory };
}

const bot: MessagingBot = {
  start: async () => {},
  stop: async () => {},
  postMessage: vi.fn(async () => "TS"),
  updateMessage: vi.fn(async () => {}),
  conversationKindOf: () => "shared",
  getMessagingInfo: () => ({ name: "slack", formattingGuide: "", channels: [], users: [] }),
};

function personTurn(office: ReturnType<typeof installation>["office"], ts: string, text: string) {
  const event: ConversationEvent = {
    address,
    type: "message",
    conversationKind: "shared",
    ts,
    user: "U1",
    text,
    sessionKey: "C123",
  };
  const responder = {
    respond: vi.fn(async () => {}),
    replaceResponse: vi.fn(async () => {}),
    respondDiagnostic: vi.fn(async () => {}),
    setTyping: vi.fn(async () => {}),
    setWorking: vi.fn(async () => {}),
    uploadFile: vi.fn(async () => {}),
    deleteResponse: vi.fn(async () => {}),
  };
  const context = {
    address,
    message: {
      address,
      id: ts,
      sessionKey: "C123",
      conversationKind: "shared" as const,
      userId: "U1",
      userName: "alice",
      text,
      attachments: [],
      chat: historyReader(office),
    },
    responder,
    platform: {
      name: "slack",
      formattingGuide: "",
      channels: [],
      users: [],
      trustModel: "membership" as const,
    },
  };
  return { event, context };
}

async function periodic(office: ReturnType<typeof installation>["office"], text: string) {
  await new OfficeEventStore(office.eventFiles()).create("hourly-report.json", {
    type: "periodic",
    platform: "slack",
    conversationId: "C123",
    text,
    schedule: EVERY_SECOND,
    timezone: "UTC",
  });
}

test("a periodic task shares the main session context and records its confirmed answer once", async () => {
  const { office, faux, runtime, ports, connect, scheduler, posts } = installation();
  const seen: string[] = [];
  const answer = (text: string) => (context: unknown) => {
    seen.push(JSON.stringify(context));
    return fauxAssistantMessage(text);
  };
  faux.setResponses([answer("MAIN-ANSWER-ONE")]);
  const first = personTurn(office, "1000.1", "remember MAIN-SECRET");
  await runtime.handleEvent(first.event, bot, first.context);

  await periodic(office, "PERIODIC-TASK");
  faux.setResponses([answer("PERIODIC-ANSWER")]);
  scheduler.start();
  await ports.ready("slack", connect);
  await vi.waitFor(() => expect(posts).toHaveLength(1), { timeout: 5000 });
  scheduler.stop();

  expect(seen[1]).toContain("PERIODIC-TASK");
  expect(seen[1]).toContain("MAIN-SECRET");
  expect(seen[1]).toContain("MAIN-ANSWER-ONE");
  const [post] = posts;
  expect(post?.text).toContain("PERIODIC-ANSWER");
  expect(post?.thread).toBeUndefined();
  expect(post?.sessionKey).toBe("C123");

  const recorded = readFileSync(office.logPath, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((line) => String(line.text).includes("PERIODIC-ANSWER"));
  expect(recorded).toEqual([
    expect.objectContaining({ ts: POSTED_ID, sessionKey: post?.sessionKey, isMessagingBot: true }),
  ]);

  appendFileSync(
    office.logPath,
    `${JSON.stringify({ ts: "1000.15", user: "U2", userName: "bob", text: "CHANNEL-CHATTER" })}\n`,
  );
  faux.setResponses([answer("MAIN-ANSWER-TWO")]);
  const second = personTurn(office, "1000.2", "what did I ask you to remember?");
  await runtime.handleEvent(second.event, bot, second.context);
  expect(seen[2]).toContain("MAIN-SECRET");
  expect(seen[2]).toContain("PERIODIC-TASK");
  expect(seen[2]).toContain("PERIODIC-ANSWER");
  const range = { offset: 0, limit: 100 };
  const synced = await historyReader(office).read({ ...range, omitSessionAnswers: true });
  expect(synced.map((line) => line.text)).toEqual(["CHANNEL-CHATTER"]);
  expect((await historyReader(office).read(range)).map((line) => line.text)).toEqual([
    expect.stringContaining("PERIODIC-ANSWER"),
    "CHANNEL-CHATTER",
  ]);

  const main = JSON.stringify(await (await SessionStore.inspect(office, "C123"))?.getEntries());
  expect(main).toContain("PERIODIC-TASK");
  expect(main).toContain("PERIODIC-ANSWER");
  const scope = { chat: historyReader(office), office, sessionKey: "C123" };
  expect(await runHistory(scope, { action: "sessions" })).not.toContain("scheduled run");
  const found = await runHistory(scope, { action: "search", query: "PERIODIC-ANSWER" });
  expect(found).toContain("1 matching entries in 1 sessions");
  expect(found).toContain("(main, current,");
  expect(await runHistory(scope, { action: "chat", query: "PERIODIC-ANSWER" })).toContain(
    "1 matching chat messages",
  );
});

test("successive ticks and a one-shot reminder all stay in the main session", async () => {
  const { office, faux, ports, connect, scheduler, posts } = installation();
  faux.setResponses(Array.from({ length: 4 }, (_, i) => fauxAssistantMessage(`RUN-${i}`)));
  await periodic(office, "PERIODIC-TASK");
  scheduler.start();
  await ports.ready("slack", connect);
  await vi.waitFor(() => expect(posts.length).toBeGreaterThanOrEqual(2), { timeout: 5000 });
  scheduler.stop();
  const keys = posts.map((post) => post.sessionKey);
  expect(new Set(keys)).toEqual(new Set(["C123"]));

  posts.length = 0;
  const store = new OfficeEventStore(office.eventFiles());
  await store.delete("hourly-report.json");
  await store.create("once.json", {
    type: "one-shot",
    platform: "slack",
    conversationId: "C123",
    text: "ONE-SHOT",
    at: "2000-01-01T00:00:00Z",
  });
  faux.setResponses([fauxAssistantMessage("REMINDED")]);
  scheduler.start();
  await vi.waitFor(() => expect(posts).toHaveLength(1), { timeout: 5000 });
  expect(posts[0]).toMatchObject({ sessionKey: "C123", thread: undefined });
});

test("an immediate event queues between people without inheriting or replacing their MCP access", async () => {
  const { office, faux, runtime, ports, connect, scheduler, commits, runnerFactory } =
    installation();
  let started = false;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const order: string[] = [];
  faux.setResponses([
    async () => {
      started = true;
      await gate;
      order.push("first");
      return fauxAssistantMessage("one");
    },
    () => {
      order.push("event");
      return fauxAssistantMessage("two");
    },
    () => {
      order.push("second");
      return fauxAssistantMessage("three");
    },
  ]);
  await ports.ready("slack", connect);
  const first = personTurn(office, "1000.1", "first question");
  const person = runtime.handleEvent(first.event, bot, first.context);
  await vi.waitFor(() => expect(started).toBe(true), { timeout: 5000 });
  await new OfficeEventStore(office.eventFiles(), scheduler).create("alarm.json", {
    ...address,
    type: "immediate",
    text: "check",
  });
  await vi.waitFor(() => expect(commits).toHaveLength(1));
  const second = personTurn(office, "1000.2", "second question");
  const next = runtime.handleEvent(second.event, bot, second.context);
  release();
  await Promise.all([person, next]);
  expect(await Promise.all(commits)).toEqual(["settled"]);
  expect(order).toEqual(["first", "event", "second"]);
  expect(runnerFactory.mock.calls.map(([input]) => input.trustModel)).toEqual([
    "membership",
    "open-trigger",
    "membership",
  ]);
});

test("a reminder answers only in its originating thread and records the matching chat route", async () => {
  const { office, faux, ports, connect, posts, commits } = installation();
  const thread = "1700000000.000100";
  const sessionKey = `C123:${thread}`;
  faux.setResponses([fauxAssistantMessage("THREAD-ANSWER")]);
  const register = createRegistrationSource(connect);
  const facts = {
    address,
    sessionKey,
    thread,
    kind: "scheduled" as const,
    occurrence: "event:thread",
    fireId: "once",
  };
  const notice = { kind: "scheduled" as const, text: "remind" };
  const pending = register(facts)(notice);
  await ports.ready("slack", connect);
  expect(await pending).toBe("accepted");
  expect(await register(facts)(notice)).toBe("accepted");
  expect(await Promise.all(commits)).toEqual(["settled"]);
  expect(posts).toEqual([{ thread, sessionKey, text: expect.stringContaining("THREAD-ANSWER") }]);
  expect(await historyReader(office).read({ offset: 0, limit: 10 })).toEqual([
    expect.objectContaining({ ts: POSTED_ID, threadTs: thread, text: posts[0]!.text }),
  ]);
  expect(await SessionStore.inspect(office, "C123")).toBeUndefined();
});

test("stop at the top level of the conversation ends a running periodic run with one notice", async () => {
  const { office, faux, runtime, ports, connect, scheduler, posts } = installation();
  let started = false;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  faux.setResponses([
    async () => {
      started = true;
      await gate;
      return fauxAssistantMessage("LATE-REPORT");
    },
  ]);
  await periodic(office, "PERIODIC-TASK");
  scheduler.start();
  await ports.ready("slack", connect);
  await vi.waitFor(() => expect(started).toBe(true), { timeout: 5000 });
  scheduler.stop();
  expect(runtime.isRunning(address, "C123")).toBe(true);
  expect(runtime.getRunningSessions()).toHaveLength(1);

  const transport = {
    ...bot,
    postMessage: vi.fn(async (_channel: string, _text: string) => "TS"),
    updateMessage: vi.fn(),
  };
  const stop = runtime.handleStop(address, "C123", transport);
  release();
  await stop;
  expect(transport.postMessage.mock.calls.map(([channel]) => channel)).toEqual(["C123"]);
  expect(transport.updateMessage).toHaveBeenCalledWith(
    "C123",
    "TS",
    expect.stringContaining("Stopped."),
  );
  expect(runtime.getRunningSessions()).toHaveLength(0);
  expect(posts.map((post) => post.text).join()).not.toContain("LATE-REPORT");
});

function stopTransport() {
  return {
    ...bot,
    postMessage: vi.fn(async (_channel: string, _text: string) => "TS"),
    updateMessage: vi.fn(),
  };
}

test("stopping a periodic run whose command fails when killed still reports Stopped and no failure", async () => {
  const { run, runner } = failsWhenStopped();
  const { office, runtime, ports, connect, scheduler, posts, commits } = installation(runner);
  await periodic(office, "PERIODIC-TASK");
  scheduler.start();
  await ports.ready("slack", connect);
  await vi.waitFor(() => expect(run).toHaveBeenCalled(), { timeout: 5000 });
  scheduler.stop();
  const warning = vi.spyOn(log, "logWarning").mockImplementation(() => {});
  onTestFinished(() => warning.mockRestore());
  const transport = stopTransport();

  await runtime.handleStop(address, "C123", transport);

  expect(transport.updateMessage).toHaveBeenCalledWith(
    "C123",
    "TS",
    expect.stringContaining("Stopped."),
  );
  expect(new Set(await Promise.all(commits))).toEqual(new Set(["settled"]));
  expect(warning.mock.calls).toEqual([]);
  expect(reportUserFacingError).not.toHaveBeenCalled();
  expect(posts).toEqual([]);
  expect(runtime.getRunningSessions()).toHaveLength(0);
});

test("a periodic run that fails without a stop is still reported as failed", async () => {
  const run = vi.fn<Runner["run"]>(async () => {
    throw new Error("sandbox unavailable");
  });
  const { office, ports, connect, scheduler, commits } = installation(runnerWith(run));
  const warning = vi.spyOn(log, "logWarning").mockImplementation(() => {});
  onTestFinished(() => warning.mockRestore());
  await periodic(office, "PERIODIC-TASK");
  scheduler.start();
  await ports.ready("slack", connect);
  await vi.waitFor(() => expect(run).toHaveBeenCalled(), { timeout: 5000 });
  scheduler.stop();

  expect((await Promise.all(commits))[0]).toBe("rejected");
  expect(warning.mock.calls).toContainEqual(["Scheduled event work failed"]);
});

test("a top-level stop still waits for a recovered legacy run and a person when one fails", async () => {
  vi.mocked(recordGauge).mockClear();
  const { run, runner } = failsWhenStopped();
  const { office, faux, runtime, ports, connect } = installation(runner);
  let started = false;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  faux.setResponses([
    async () => {
      started = true;
      await gate;
      return fauxAssistantMessage("MAIN-ANSWER");
    },
  ]);
  const person = personTurn(office, "1000.1", "long task");
  const main = runtime.handleEvent(person.event, bot, person.context);
  await vi.waitFor(() => expect(started).toBe(true), { timeout: 5000 });
  const pending = createRegistrationSource(connect)({
    address,
    sessionKey: "C123:event-run-1798344000000-report",
    thread: undefined,
    kind: "scheduled",
    occurrence: "event:report",
    fireId: "before-upgrade",
  })({ kind: "scheduled", text: "PERIODIC-TASK" });
  await ports.ready("slack", connect);
  expect(await pending).toBe("accepted");
  await vi.waitFor(() => expect(run).toHaveBeenCalled(), { timeout: 5000 });
  const before = runtime.getRunningSessions().length;
  expect(before).toBeGreaterThanOrEqual(2);
  const transport = stopTransport();

  const stop = runtime.handleStop(address, "C123", transport).then(
    () => "stopped",
    () => "stop failed",
  );
  await vi.waitFor(() => expect(runtime.getRunningSessions()).toHaveLength(1));
  expect(runtime.isRunning(address, "C123")).toBe(true);
  expect(transport.updateMessage).not.toHaveBeenCalled();
  release();
  expect(await stop).toBe("stopped");
  await main;
  expect(
    vi
      .mocked(recordGauge)
      .mock.calls.filter(([name]) => name === "agent.sessions.active")
      .map(([, value]) => value),
  ).toEqual([1, 2, 1, 0]);
  expect(transport.updateMessage).toHaveBeenCalledWith(
    "C123",
    "TS",
    expect.stringContaining("Stopped."),
  );
  expect(runtime.getRunningSessions()).toHaveLength(0);
});

test("stopping a periodic run in the middle of a command reports Stopped and no failure", async () => {
  const { office, faux, runtime, ports, connect, scheduler, posts, commits } = installation();
  const marker = join(office.dir, "command-started");
  faux.setResponses([
    fauxAssistantMessage(
      fauxToolCall("bash", { label: "wait", command: "touch command-started; sleep 30" }),
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("LATE-REPORT"),
  ]);
  await periodic(office, "PERIODIC-TASK");
  scheduler.start();
  await ports.ready("slack", connect);
  await vi.waitFor(() => expect(existsSync(marker)).toBe(true), { timeout: 5000 });
  scheduler.stop();

  const warning = vi.spyOn(log, "logWarning").mockImplementation(() => {});
  onTestFinished(() => warning.mockRestore());
  const transport = {
    ...bot,
    postMessage: vi.fn(async (_channel: string, _text: string) => "TS"),
    updateMessage: vi.fn(),
  };
  await runtime.handleStop(address, "C123", transport);
  expect
    .soft(transport.updateMessage)
    .toHaveBeenCalledWith("C123", "TS", expect.stringContaining("Stopped."));
  expect(await Promise.all(commits)).toEqual(["settled"]);
  expect(warning.mock.calls).toEqual([]);
  expect(reportUserFacingError).not.toHaveBeenCalled();
  expect(posts).toEqual([]);
  expect(runtime.getRunningSessions()).toHaveLength(0);
});

test.each([
  ["a periodic run", "C123:event-run-1798344000000-hourly-report", undefined],
  ["a thread", "C123:1700000000.000100", "1700000000.000100"],
])(
  "after a restart %s continues where its answers go",
  async (_label, sessionKey, expectedThread) => {
    const routes: (NoticeRoute | undefined)[] = [];
    const replies: string[] = [];
    const commits: (() => Promise<void>)[] = [];
    let ready!: () => Promise<void>;
    installSlackStartup(
      async function* () {
        yield {
          address,
          sessionKey,
          requestId: "request",
          id: "continued",
          pin: Object.freeze({}),
          resumed: () => true,
          current: async () => true,
          withOffice: async <R>(
            consume: (scope: Parameters<StartupConsumer<R>>[0]) => Promise<R>,
          ) =>
            consume({
              officeView: () => ({ address, kind: "shared" }),
              sessionStorage: () => Object.freeze({}) as BoundSessionStorage,
              workspaceProjection: () => Object.freeze({}) as WorkspaceProjection,
            }),
        };
      },
      {
        bind: (inspect) => (actual) => {
          routes.push(inspect(actual));
          return {
            kind: "shared",
            offer: (commit) => {
              commits.push(commit);
              return "accepted";
            },
            reply: async (text) => {
              replies.push(text);
            },
          };
        },
        install: (fn) => {
          ready = fn;
        },
        admit: (_id, offer) => offer(),
      },
      async (message) => {
        expect(message).toMatchObject({ sessionKey, threadTs: expectedThread });
        return "CONTINUED-ANSWER";
      },
    );
    await ready();
    await commits[0]!();
    expect(routes).toEqual([{ address, sessionKey, thread: expectedThread }]);
    expect(replies).toEqual(["Restarted; continuing", "CONTINUED-ANSWER"]);
  },
);

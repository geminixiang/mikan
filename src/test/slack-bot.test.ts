import type { NativeDelivery } from "../adapters/types.js";
import { WebAPIPlatformError } from "@slack/web-api";
import { startTurnJournal } from "../runtime/turn-journal.js";
import { connectOfficeRecords } from "../office/scope.js";
import { replayProbe } from "./native-replay-probe.js";
import { publicTo } from "./public-fixture.js";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { KnownBlock } from "@slack/types";
import type {
  ConversationsHistoryResponse,
  ConversationsListResponse,
  UsersListResponse,
} from "@slack/web-api";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
  vi,
  onTestFinished as cleanup,
} from "vitest";
import * as log from "../log.js";
import * as chatFile from "../office/chat-file.js";
import { openHostLinkTokens } from "../infrastructure/host-link-tokens.js";
import { InMemoryAdminTokenStore } from "../adapters/web/admin/portal.js";
import { issueCanaryCommand, bearerCanary } from "./fixtures/bearer-command.js";
import { createWorkspace, settingsStore, slackReceiptJournal } from "./workspace-fixture.js";

const evaluateWithJevMock = vi.fn();
vi.mock("../harness/jev.js", async () => {
  const actual = await vi.importActual<typeof import("../harness/jev.js")>("../harness/jev.js");
  return { ...actual, evaluateWithJev: (...args: unknown[]) => evaluateWithJevMock(...args) };
});
import type { MessagingEventHandler } from "../runtime/types.js";
import { createOfficeAddress, officeKey } from "../office/index.js";
import type { Workspace } from "../office/types.js";

const C123_OFFICE = officeKey(createOfficeAddress("slack", "C123"));
import { italicizeLines } from "../adapters/slack/blocks.js";
import { SlackMessagingBot } from "../adapters/slack/bot.js";
import { SlackReceipts } from "../adapters/slack/receipts.js";
import type {
  SlackSocketConnection,
  SlackSocketEventArgs,
  SlackWebApi,
} from "../adapters/slack/types.js";
import {
  createGlobalSettingsFile,
  setSlackConversationAutoReply,
  updateGlobalSettings,
} from "../settings/index.js";
import { SessionStore, installSessionStorage } from "../sessions/session-store.js";
import { slackTestIntake } from "./fixtures/slack-intake.js";
import { officeInstallations } from "../office/installations.js";
import type { SlackMessagingBotOptions } from "../adapters/slack/types.js";
import { isRecord } from "../unknown-values.js";
import { MAX_ATTACHMENT_BYTES, MessagingQueueMap } from "../adapters/shared.js";

type SlackMember = NonNullable<UsersListResponse["members"]>[number];
type SlackConversation = NonNullable<ConversationsListResponse["channels"]>[number];
type FetchInit = Parameters<typeof fetch>[1];
type HistoryBlocks = NonNullable<
  NonNullable<ConversationsHistoryResponse["messages"]>[number]["blocks"]
>;

function sdkHistoryBlocks(blocks: KnownBlock[]): HistoryBlocks {
  return blocks as HistoryBlocks;
}

function makeHandler(): MessagingEventHandler {
  return {
    isRunning: vi.fn().mockReturnValue(false),
    getRunningSessions: vi.fn().mockReturnValue([]),
    handleEvent: vi.fn(),
    handleStop: vi.fn(),
    forceStop: vi.fn(),
  };
}

const TEAM_ID = "T0123456789";

class FakeSlackSocket implements SlackSocketConnection {
  private triggers = 0;
  private readonly listeners = new Map<string, Array<(args: SlackSocketEventArgs) => unknown>>();

  on(event: string, listener: (args: SlackSocketEventArgs) => unknown): this {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
    return this;
  }

  async start(): Promise<void> {}

  async disconnect(): Promise<void> {}

  async deliver(event: string, args: SlackSocketEventArgs): Promise<void> {
    const body = isRecord(args.body) ? args.body : {};
    const native = event === "slash_commands" ? { trigger_id: `trigger-${++this.triggers}` } : {};
    const delivered = { ...args, body: { team_id: TEAM_ID, ...native, ...body } };
    await Promise.all((this.listeners.get(event) ?? []).map((listener) => listener(delivered)));
  }
}

function makeAck() {
  return vi.fn(async () => {});
}

function createFakeWebApi(): SlackWebApi {
  return {
    auth: { test: vi.fn(async () => ({ ok: true, user_id: "B123" })) },
    chat: {
      postMessage: vi.fn(async ({ channel }) => ({ ok: true, channel, ts: "2000.0001" })),
      postEphemeral: vi.fn(async () => ({ ok: true })),
      update: vi.fn(async () => ({ ok: true })),
      delete: vi.fn(async () => ({ ok: true })),
    },
    conversations: {
      open: vi.fn(async () => ({ ok: true, channel: { id: "D123" } })),
      history: vi.fn(async () => ({ ok: true, messages: [] })),
      replies: vi.fn(async () => ({ ok: true, messages: [] })),
      list: vi.fn(async () => ({ ok: true, channels: [] })),
      info: vi.fn(async () => ({ ok: false })),
    },
    users: { list: vi.fn(async () => ({ ok: true, members: [] })) },
    reactions: { add: vi.fn(async () => ({ ok: true })) },
    files: { uploadV2: vi.fn(async () => ({ ok: true, files: [] })) },
    apiCall: vi.fn(async () => ({ ok: true })),
  };
}

interface SlackHarnessOptions {
  connectLive?: SlackMessagingBotOptions["connectLive"];
  connectPublic?: SlackMessagingBotOptions["connectPublic"];
  installReplyHistory?: SlackMessagingBotOptions["installReplyHistory"];
  ims?: SlackConversation[];
  handler: MessagingEventHandler;
  workspace: Workspace;
  auth?: { user_id: string; bot_id?: string; team_id?: string };
  installIntake?: SlackMessagingBotOptions["installIntake"];
  installHistory?: SlackMessagingBotOptions["installHistory"];
  members?: SlackMember[];
  channels?: SlackConversation[];
  fetch?: typeof globalThis.fetch;
}

interface SlackHarness {
  bot: SlackMessagingBot;
  web: SlackWebApi;
  socket: FakeSlackSocket;
}

function createSlackHarness(options: SlackHarnessOptions): SlackHarness {
  const web = createFakeWebApi();
  vi.mocked(web.auth.test).mockResolvedValue({
    ok: true,
    ...(options.auth ?? { user_id: "B123", team_id: TEAM_ID }),
  });
  const dmPeer = options.members?.find((m) => m.is_bot === false)?.id ?? "U123";
  vi.mocked(web.conversations.info).mockImplementation(async ({ channel }) =>
    channel.startsWith("D")
      ? { ok: true, channel: { id: channel, is_im: true, user: dmPeer } }
      : { ok: false },
  );
  web.users.info = vi.fn().mockResolvedValue({
    ok: true,
    user: { id: dmPeer, team_id: TEAM_ID, is_bot: false, is_app_user: false },
  });
  vi.mocked(web.users.list).mockResolvedValue({ ok: true, members: options.members ?? [] });
  vi.mocked(web.conversations.list).mockImplementation(async (args) => ({
    ok: true,
    channels: args?.types === "im" ? (options.ims ?? []) : (options.channels ?? []),
  }));
  const socket = new FakeSlackSocket();
  const bot = new SlackMessagingBot(options.handler, {
    installReplyHistory: options.installReplyHistory,
    connectLive: options.connectLive,
    connectPublic: options.connectPublic ?? publicTo(options.handler),
    appToken: "xapp-test",
    botToken: "xoxb-test",
    receiptJournal: slackReceiptJournal(options.workspace.stateDir),
    installIntake: options.installIntake ?? slackTestIntake(options.workspace),
    installJoinedHistory: officeInstallations(options.workspace, installSessionStorage)
      .installJoinedHistory,
    installHistory:
      options.installHistory ??
      officeInstallations(options.workspace, installSessionStorage).installHistory,
    webApi: web,
    socket,
    fetch: options.fetch,
  });
  return { bot, web, socket };
}

async function startSlackHarness(options: SlackHarnessOptions): Promise<SlackHarness> {
  return startHarness(createSlackHarness(options));
}

async function startHarness(harness: SlackHarness) {
  const now = vi.spyOn(Date, "now").mockReturnValue(0);
  try {
    await harness.bot.start();
  } finally {
    now.mockRestore();
  }
  return harness;
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function readLogEntries(workspace: Workspace, channel: string): Array<Record<string, unknown>> {
  const { logPath } = workspace.office(createOfficeAddress("slack", channel));
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, "utf-8")
    .split("\n")
    .filter(Boolean)
    .map((line): unknown => JSON.parse(line))
    .filter(isRecord);
}

function slackResponse(body: object): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function apiMethod(url: string | URL | Request): string {
  if (url instanceof Request) return url.url.split("/").pop() ?? "";
  return String(url).split("/").pop() ?? "";
}

function formBody(init: FetchInit): URLSearchParams {
  return new URLSearchParams(typeof init?.body === "string" ? init.body : "");
}

class StalledSlackSocket extends FakeSlackSocket {
  private readonly connecting = deferred();
  readonly startCalled = deferred();

  override async start(): Promise<void> {
    this.startCalled.resolve();
    await this.connecting.promise;
    return Promise.reject(undefined);
  }

  override async disconnect(): Promise<void> {
    this.connecting.resolve();
  }
}

describe("Slack workspace ID", () => {
  test("a missing workspace ID is reported, because direct messages then get no personal credentials", async () => {
    const dir = mkdtempSync(join(tmpdir(), "slack-workspace-id-"));
    const warnings = vi.spyOn(log, "logWarning").mockImplementation(() => {});
    try {
      const workspace = createWorkspace({ root: join(dir, "ws"), stateDir: join(dir, "state") });
      const known = await startSlackHarness({
        handler: makeHandler(),
        workspace,
        auth: { user_id: "B123", team_id: "T0123456789" },
      });
      expect(warnings).not.toHaveBeenCalledWith(
        "Slack did not return a workspace ID",
        expect.anything(),
      );
      await known.bot.stop();

      const unknown = await startSlackHarness({
        handler: makeHandler(),
        workspace,
        auth: { user_id: "B123" },
      });
      expect(warnings).toHaveBeenCalledWith(
        "Slack did not return a workspace ID",
        "direct messages get no personal credentials",
      );
      await unknown.bot.stop();
    } finally {
      warnings.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Slack startup", () => {
  test("restart stops only unfinished streams for this workspace and bot, retaining unknown outcomes", async () => {
    const root = mkdtempSync(join(tmpdir(), "slack-stream-restart-"));
    cleanup(() => rmSync(root, { recursive: true, force: true }));
    const path = join(root, "run.sqlite");
    const open = () => startTurnJournal(path, connectOfficeRecords);
    const first = open();
    const make = (journal: typeof first) => {
      const web = createFakeWebApi();
      vi.mocked(web.auth.test).mockResolvedValue({ ok: true, user_id: "B123", team_id: TEAM_ID });
      const bot = new SlackMessagingBot(makeHandler(), {
        appToken: "test",
        botToken: "test",
        webApi: web,
        socket: new FakeSlackSocket(),
        receiptJournal: slackReceiptJournal(root),
        channelStreams: journal.channelStreams,
      });
      return { bot, web };
    };
    try {
      const { bot, web } = make(first);
      await bot.start();
      vi.mocked(web.apiCall)
        .mockImplementationOnce(async () => ({ ok: true, channel: "C123", ts: "100.1" }))
        .mockImplementationOnce(async () => ({ ok: true, channel: "C123", ts: "100.2" }));
      await bot.startMessageStream("C123", "test", "100.0", "U123");
      await bot.startMessageStream("C123", "test", "100.0", "U123");
      vi.mocked(web.apiCall).mockRejectedValueOnce(
        new WebAPIPlatformError({ ok: false, error: "message_not_in_streaming_state" }),
      );
      await bot.stopMessageStream("C123", "100.2");
      first.channelStreams.opened("another", "B123", "C123", "100.3");
      first.channelStreams.opened(TEAM_ID, "other", "C123", "100.4");
      await bot.stop();
    } finally {
      first.close();
    }
    const journal = open();
    cleanup(() => journal.close());
    const { bot, web } = make(journal);
    vi.mocked(web.apiCall).mockRejectedValueOnce(Error("network"));
    await bot.start();
    await bot.stop();
    expect(journal.channelStreams.pending(TEAM_ID, "B123")).toEqual([
      { channel: "C123", ts: "100.1" },
    ]);
    const next = make(journal);
    await next.bot.start();
    await next.bot.stop();
    expect(next.web.apiCall).toHaveBeenCalledExactlyOnceWith("chat.stopStream", {
      channel: "C123",
      ts: "100.1",
    });
    expect(journal.channelStreams.pending(TEAM_ID, "B123")).toEqual([]);
    journal.channelStreams.opened(TEAM_ID, "B123", "C123", "100.5");
    const lostAck = make(journal);
    vi.mocked(lostAck.web.apiCall).mockRejectedValueOnce(
      new WebAPIPlatformError({ ok: false, error: "message_not_in_streaming_state" }),
    );
    await lostAck.bot.start();
    await lostAck.bot.stop();
    expect(journal.channelStreams.pending(TEAM_ID, "B123")).toEqual([]);
    expect(journal.channelStreams.pending("another", "B123")).toHaveLength(1);
    expect(journal.channelStreams.pending(TEAM_ID, "other")).toHaveLength(1);
  });
  test("stopping while the socket is still connecting ends start without an error", async () => {
    const dir = mkdtempSync(join(tmpdir(), "slack-stop-connecting-"));
    try {
      const workspace = createWorkspace({ root: join(dir, "ws"), stateDir: join(dir, "state") });
      const socket = new StalledSlackSocket();
      const web = createFakeWebApi();
      vi.mocked(web.users.list).mockResolvedValue({ ok: true, members: [] });
      vi.mocked(web.conversations.list).mockResolvedValue({ ok: true, channels: [] });
      const bot = new SlackMessagingBot(makeHandler(), {
        connectPublic: publicTo(makeHandler()),
        appToken: "xapp-test",
        botToken: "xoxb-test",
        receiptJournal: slackReceiptJournal(workspace.stateDir),
        webApi: web,
        socket,
      });

      const started = bot.start();
      await socket.startCalled.promise;
      await bot.stop();

      await expect(started).resolves.toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Slack connection log", () => {
  test("reports a lost connection once and how long the reconnection took", async () => {
    const dir = mkdtempSync(join(tmpdir(), "slack-reconnect-log-"));
    const warn = vi.spyOn(log, "logWarning").mockImplementation(() => {});
    const info = vi.spyOn(log, "logInfo").mockImplementation(() => {});
    try {
      const workspace = createWorkspace({ root: join(dir, "ws"), stateDir: join(dir, "state") });
      const { bot, socket } = await startSlackHarness({ handler: makeHandler(), workspace });
      const now = vi.spyOn(Date, "now").mockReturnValue(1_000);

      await socket.deliver("close", { ack: async () => {} });
      await socket.deliver("close", { ack: async () => {} });
      now.mockReturnValue(25_000);
      await socket.deliver("connected", { ack: async () => {} });
      now.mockRestore();
      await bot.stop();
      await socket.deliver("close", { ack: async () => {} });

      expect(warn.mock.calls.filter(([message]) => message.startsWith("Slack connection"))).toEqual(
        [["Slack connection lost; reconnecting"]],
      );
      expect(info).toHaveBeenCalledWith("Slack reconnected after 24s");
    } finally {
      warn.mockRestore();
      info.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Slack status transport", () => {
  test("status timeout uses an abort signal, rejects once, and releases its queue", async () => {
    const dir = mkdtempSync(join(tmpdir(), "slack-status-"));
    try {
      const abort = new AbortController();
      const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(abort.signal);
      const fetch = vi.fn<typeof globalThis.fetch>(
        (_url, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
              once: true,
            });
          }),
      );
      const bot = new SlackMessagingBot(makeHandler(), {
        connectPublic: publicTo(makeHandler()),
        appToken: "test",
        botToken: "test",
        receiptJournal: slackReceiptJournal(dir),
        fetch,
      });
      try {
        const result = bot.setAssistantStatus("C1", "1", "Thinking");
        const rejected = expect(result).rejects.toThrow();
        await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
        expect(timeout).toHaveBeenCalledWith(3000);
        abort.abort(new Error("test timeout"));
        await rejected;
        expect(fetch).toHaveBeenCalledTimes(1);

        timeout.mockReturnValue(new AbortController().signal);
        fetch.mockResolvedValueOnce(slackResponse({ ok: true }));
        await bot.setAssistantStatus("C1", "1", "");
        expect(fetch).toHaveBeenCalledTimes(2);
      } finally {
        timeout.mockRestore();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("serializes late Thinking and clear across callers without blocking chat or other threads", async () => {
    const dir = mkdtempSync(join(tmpdir(), "slack-status-"));
    try {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const sent: string[] = [];
      const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
        if (apiMethod(url) !== "assistant.threads.setStatus") {
          return slackResponse({ ok: true, channel: "C1", ts: "2" });
        }
        const params = formBody(init);
        const status = params.get("status") ?? "";
        sent.push(`${params.get("thread_ts")}:${status}`);
        if (status === "Thinking") await gate;
        return slackResponse({ ok: true });
      });
      const posts = () => fetch.mock.calls.filter(([url]) => apiMethod(url) === "chat.postMessage");
      const bot = new SlackMessagingBot(makeHandler(), {
        connectPublic: publicTo(makeHandler()),
        appToken: "test",
        botToken: "test",
        receiptJournal: slackReceiptJournal(dir),
        fetch,
      });
      const thinking = bot.setAssistantStatus("C1", "1", "Thinking");
      const clear = bot.setAssistantStatus("C1", "1", "");
      const next = bot.setAssistantStatus("C1", "1", "Next run");
      try {
        await bot.setAssistantStatus("C1", "other", "");
        await bot.postMessage("C1", "answer");
        expect(sent).toEqual(["1:Thinking", "other:"]);
        expect(posts()).toHaveLength(1);
      } finally {
        release();
      }
      await Promise.all([thinking, clear, next]);
      expect(sent).toEqual(["1:Thinking", "other:", "1:", "1:Next run"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("real SDK status client rejects 429 without retry/pause and continues with clear", async () => {
    const dir = mkdtempSync(join(tmpdir(), "slack-status-"));
    const timeout = vi.spyOn(AbortSignal, "timeout");
    try {
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(new Response("", { status: 429, headers: { "retry-after": "60" } }))
        .mockResolvedValueOnce(slackResponse({ ok: true }))
        .mockResolvedValueOnce(new Response("", { status: 500 }))
        .mockResolvedValueOnce(slackResponse({ ok: true, channel: "C1", ts: "2" }));
      const bot = new SlackMessagingBot(makeHandler(), {
        connectPublic: publicTo(makeHandler()),
        appToken: "test",
        botToken: "test",
        receiptJournal: slackReceiptJournal(dir),
        fetch,
      });
      const thinking = bot.setAssistantStatus("C1", "1", "Thinking");
      const clear = bot.setAssistantStatus("C1", "1", "");
      await expect(thinking).rejects.toMatchObject({
        code: "slack_webapi_rate_limited_error",
      });
      await clear;
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(timeout.mock.calls).toEqual([[3000], [3000]]);

      await expect(bot.setAssistantStatus("C1", "1", "Retry")).rejects.toMatchObject({
        code: "slack_webapi_http_error",
      });
      expect(fetch).toHaveBeenCalledTimes(3);

      await bot.postMessage("C1", "answer");
      expect(fetch).toHaveBeenCalledTimes(4);
      expect(timeout).toHaveBeenCalledTimes(3);
    } finally {
      timeout.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("SlackMessagingBot slash commands", () => {
  let workingDir: string;
  let workspace: Workspace;

  beforeEach(() => {
    workingDir = mkdtempSync(join(tmpdir(), "mikan-slack-bot-"));
    createGlobalSettingsFile(settingsStore(workingDir));
    workspace = createWorkspace({ root: workingDir, stateDir: workingDir });
  });

  afterEach(() => {
    if (existsSync(workingDir)) rmSync(workingDir, { recursive: true, force: true });
  });

  const alice: SlackMember = { id: "U123", name: "alice", real_name: "Alice" };

  test("channel /pi-new is ignored", async () => {
    const handler = makeHandler();
    const { socket } = await startSlackHarness({
      handler,
      workspace,
      channels: [{ id: "C123", name: "general", is_member: true }],
    });
    await socket.deliver("slash_commands", {
      body: { command: "/pi-new", channel_id: "C123", user_id: "U123" },
      ack: makeAck(),
    });
    expect(handler.handleEvent).not.toHaveBeenCalled();
  });
  test("/pi-login in a shared channel is refused without opening a DM", async () => {
    const handler = makeHandler();
    const { web, socket } = await startSlackHarness({
      handler,
      workspace,
      members: [alice],
    });

    await socket.deliver("slash_commands", {
      body: {
        command: "/pi-login",
        text: "github",
        channel_id: "C123",
        user_id: "U123",
        user_name: "alice",
      },
      ack: makeAck(),
    });

    expect(web.conversations.open).not.toHaveBeenCalled();

    expect(handler.handleEvent).not.toHaveBeenCalled();
    expect(web.chat.postEphemeral).not.toHaveBeenCalled();
    expect(web.chat.postMessage).not.toHaveBeenCalled();
  });

  test("redelivery after restart cannot repeat unconfirmed channel login guidance", async () => {
    const options = { handler: makeHandler(), workspace, members: [alice] };
    const event = { user: "U123", channel: "C123", text: "<@B123> /login github", ts: "1002.0001" };
    const first = await startSlackHarness(options);
    vi.mocked(first.web.chat.postEphemeral).mockRejectedValueOnce(Error("lost acknowledgement"));
    await first.socket.deliver("message", { event, ack: makeAck() });
    await first.bot.stop();
    expect(first.web.chat.postEphemeral).toHaveBeenCalledOnce();
    const next = await startSlackHarness(options);
    await next.socket.deliver("message", { event, ack: makeAck() });
    await next.bot.stop();
    expect(next.web.chat.postEphemeral).not.toHaveBeenCalled();
  });

  test("channel login text guides only the human sender ephemerally in the original thread", async () => {
    const handler = makeHandler();
    const { bot, web, socket } = await startSlackHarness({ handler, workspace, members: [alice] });
    const event = {
      type: "message",
      user: "U123",
      channel: "C123",
      channel_type: "channel",
      thread_ts: "1000.0001",
      text: "<@B123> /login github",
    };
    try {
      await socket.deliver("message", {
        event: { ...event, ts: "1001.0001", app_id: "APP" },
        ack: makeAck(),
      });
      await socket.deliver("message", { event: { ...event, ts: "1002.0001" }, ack: makeAck() });
      expect(web.chat.postEphemeral).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          channel: "C123",
          user: "U123",
          thread_ts: "1000.0001",
          text: "Run /pi-login in your DM with me.",
        }),
      );
      expect(handler.handleEvent).not.toHaveBeenCalled();
      expect(web.conversations.open).not.toHaveBeenCalled();
    } finally {
      await bot.stop();
    }
  });
  const aliceDm = { id: "D123", is_im: true, user: "U123" };
  test.each(["foreign sender", "bot peer", "wrong installation"])(
    "a DM slash command rejects a %s before appending or dispatching",
    async (source) => {
      const handler = makeHandler();
      const { socket, web } = await startSlackHarness({ handler, workspace });
      vi.mocked(web.conversations.info).mockResolvedValue({
        ok: true,
        channel: aliceDm,
      });
      web.users.info = vi.fn().mockResolvedValue({
        ok: true,
        user: {
          id: "U123",
          team_id: source === "wrong installation" ? "other" : TEAM_ID,
          is_app_user: false,
          is_bot: source === "bot peer",
        },
      });
      await socket.deliver("slash_commands", {
        body: {
          command: "/pi-model",
          text: "example/model",
          channel_id: "D123",
          user_id: source === "foreign sender" ? "U456" : "U123",
        },
        ack: makeAck(),
      });
      expect(existsSync(workspace.office(createOfficeAddress("slack", "D123")).logPath)).toBe(
        false,
      );
      expect(handler.handleEvent).not.toHaveBeenCalled();
    },
  );

  test("DM /pi-new has no public fallback without personal intake", async () => {
    const handler = makeHandler();
    const { socket, web } = await startSlackHarness({ handler, workspace });
    vi.mocked(web.conversations.info).mockResolvedValue({
      ok: true,
      channel: aliceDm,
    });
    web.users.info = vi.fn().mockResolvedValue({
      ok: true,
      user: { id: "U123", team_id: TEAM_ID, is_app_user: false, is_bot: false },
    });

    await socket.deliver("slash_commands", {
      body: {
        command: "/pi-new",
        channel_id: "D123",
        user_id: "U123",
        user_name: "alice",
      },
      ack: makeAck(),
    });

    expect(handler.handleEvent).not.toHaveBeenCalled();
  });

  test("a shared slash command cannot append or dispatch into another installation's office", async () => {
    const channel = "C123";
    const office = workspace.office(createOfficeAddress("slack", channel));
    const registry = officeInstallations(workspace, installSessionStorage);
    expect(
      registry.nativeIngress(() => ({
        kind: "shared" as const,
        platform: "slack",
        conversation: channel,
        installation: "other-team",
        nativeId: "prior-message",
      }))({}),
    ).toBeDefined();
    const handler = makeHandler();
    const { socket } = await startSlackHarness({ handler, workspace });
    await socket.deliver("slash_commands", {
      body: { command: "/pi-model", text: "example/model", channel_id: channel, user_id: alice.id },
      ack: makeAck(),
    });
    expect(existsSync(office.logPath)).toBe(false);
    expect(handler.handleEvent).not.toHaveBeenCalled();
  });

  test("/pi-model in a shared channel routes to command handling ephemerally", async () => {
    const handler = makeHandler();
    handler.handleEvent = vi.fn(async (_event, _bot, context) => {
      await context.responder.respond("model status");
    });

    const registry = officeInstallations(workspace, installSessionStorage);
    const { web, socket } = await startSlackHarness({
      handler,
      workspace,
      members: [alice],
      installIntake(lookup) {
        const enter = registry.installSlackIntake(lookup);
        return (actual, consume) =>
          enter(actual, (scope) => {
            expect(() => scope.readRecent()).toThrow();
            return consume(scope);
          });
      },
    });

    await socket.deliver("slash_commands", {
      body: {
        command: "/pi-model",
        text: "faux/faux-1",
        channel_id: "C123",
        user_id: "U123",
        user_name: "alice",
      },
      ack: makeAck(),
    });

    expect(handler.handleEvent).toHaveBeenCalledTimes(1);
    expect(vi.mocked(handler.handleEvent).mock.calls[0]?.[0]).toMatchObject({
      type: "mention",
      address: { conversationId: "C123" },
      conversationKind: "shared",
      sessionKey: "C123",
      text: "/model faux/faux-1",
    });
    const office = workspace.office(createOfficeAddress("slack", "C123"));
    expect(readFileSync(office.logPath, "utf8")).toContain("/model faux/faux-1");
    expect(web.chat.postEphemeral).toHaveBeenCalledWith({
      channel: "C123",
      user: "U123",
      text: "model status",
    });
  });

  test("/pi-sandbox from an app that still registers it is acknowledged and starts nothing", async () => {
    const handler = makeHandler();
    const { web, socket } = await startSlackHarness({ handler, workspace, members: [alice] });
    const ack = makeAck();

    await socket.deliver("slash_commands", {
      body: { command: "/pi-sandbox", text: "", channel_id: "C123", user_id: "U123" },
      ack,
    });

    expect(ack).toHaveBeenCalled();
    expect(handler.handleEvent).not.toHaveBeenCalled();
    expect(web.chat.postEphemeral).not.toHaveBeenCalled();
  });

  test.each(["session", "desktop"])("%s bearer reply is platform-only in a DM", async (command) => {
    const handler = makeHandler();
    handler.handleEvent = (event, bot, context) =>
      event.text === "/model"
        ? context.responder.respond("ordinary reply witness")
        : issueCanaryCommand(event, bot, context);
    const { web, socket } = await startSlackHarness({
      handler,
      workspace,
      members: [alice],
      installReplyHistory: officeInstallations(workspace, installSessionStorage).installSlackReply,
    });
    await socket.deliver("slash_commands", {
      body: { command: "/pi-" + command, channel_id: "D123", user_id: alice.id },
      ack: makeAck(),
    });
    expect(JSON.stringify(vi.mocked(web.chat.postMessage).mock.calls)).toContain(bearerCanary);
    await socket.deliver("slash_commands", {
      body: { command: "/pi-model", channel_id: "D123", user_id: alice.id },
      ack: makeAck(),
    });
    const history = readFileSync(
      workspace.office(createOfficeAddress("slack", "D123")).logPath,
      "utf8",
    );
    expect(history).toContain("/" + command);
    expect(history).toContain("ordinary reply witness");
    expect(history).not.toContain(bearerCanary);
  });
  test("/pi-session in a shared channel returns the link ephemerally", async () => {
    const handler = makeHandler();
    handler.handleEvent = vi.fn(async (_event, _bot, context) => {
      await context.responder.respond("session link");
    });

    const { web, socket } = await startSlackHarness({
      handler,
      workspace,
      members: [alice],
    });

    await socket.deliver("slash_commands", {
      body: {
        command: "/pi-session",
        channel_id: "C123",
        user_id: "U123",
        user_name: "alice",
      },
      ack: makeAck(),
    });

    expect(handler.handleEvent).toHaveBeenCalledTimes(1);
    expect(vi.mocked(handler.handleEvent).mock.calls[0]?.[0]).toMatchObject({
      type: "mention",
      address: { conversationId: "C123" },
      conversationKind: "shared",
      sessionKey: "C123",
      text: "/session",
    });
    expect(web.chat.postEphemeral).toHaveBeenCalledWith({
      channel: "C123",
      user: "U123",
      text: "session link",
    });
  });

  test("/pi-session in a shared channel thread returns the link ephemerally in that thread", async () => {
    const handler = makeHandler();
    handler.handleEvent = vi.fn(async (_event, _bot, context) => {
      await context.responder.respond("thread session link");
    });

    const { web, socket } = await startSlackHarness({ handler, workspace });

    await socket.deliver("slash_commands", {
      body: {
        command: "/pi-session",
        channel_id: "C123",
        user_id: "U123",
        user_name: "alice",
        thread_ts: "1000.0001",
      },
      ack: makeAck(),
    });

    expect(handler.handleEvent).toHaveBeenCalledTimes(1);
    expect(vi.mocked(handler.handleEvent).mock.calls[0]?.[0]).toMatchObject({
      address: { conversationId: "C123" },
      conversationKind: "shared",
      sessionKey: "C123:1000.0001",
      thread_ts: "1000.0001",
      text: "/session",
    });
    expect(vi.mocked(handler.handleEvent).mock.calls[0]?.[2]?.message).toMatchObject({
      sessionKey: "C123:1000.0001",
    });
    expect(web.chat.postEphemeral).toHaveBeenCalledWith({
      channel: "C123",
      user: "U123",
      text: "thread session link",
      thread_ts: "1000.0001",
    });
  });
});

describe("SlackMessagingBot queues follow-up messages", () => {
  let workingDir: string;
  let workspace: Workspace;

  beforeEach(() => {
    workingDir = mkdtempSync(join(tmpdir(), "mikan-slack-queue-"));
    createGlobalSettingsFile(settingsStore(workingDir));
    workspace = createWorkspace({ root: workingDir, stateDir: workingDir });
  });

  afterEach(() => {
    if (existsSync(workingDir)) rmSync(workingDir, { recursive: true, force: true });
  });

  async function occupyQueue(
    harness: SlackHarness,
    handler: MessagingEventHandler,
    message: { eventName: "message"; event: Record<string, string> },
  ): Promise<() => void> {
    const run = deferred();
    const calls = vi.mocked(handler.handleEvent).mock.calls.length;
    vi.mocked(handler.handleEvent).mockImplementationOnce(() => run.promise);
    await harness.socket.deliver(message.eventName, { event: message.event, ack: makeAck() });
    await vi.waitFor(() => expect(handler.handleEvent).toHaveBeenCalledTimes(calls + 1));
    return () => run.resolve();
  }

  test("DM names use the peer even when users load after conversations", async () => {
    const harness = createSlackHarness({
      handler: makeHandler(),
      workspace,
      ims: [{ id: "D123", user: "U123" }],
    });
    vi.mocked(harness.web.users.list).mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      return { ok: true, members: [{ id: "U123", name: "alice" }] };
    });
    await startHarness(harness);
    await harness.bot.stop();
    expect(harness.bot.getChannel("D123")?.name).toBe("DM:alice");
  });

  test("a mention redelivered after intake failed to open runs once", async () => {
    const handler = makeHandler();
    const install = slackTestIntake(workspace);
    let unavailable = true;
    const { socket, bot } = await startSlackHarness({
      handler,
      workspace,
      installIntake(lookup) {
        const enter = install(lookup);
        return (actual, consume) =>
          unavailable ? Promise.reject(Error("unavailable")) : enter(actual, consume);
      },
    });
    const event = { user: "U123", channel: "C123", text: "<@B123> hi", ts: "1002.0001" };
    const deliver = () => socket.deliver("message", { event, ack: makeAck() });
    await deliver();
    expect(handler.handleEvent).not.toHaveBeenCalled();
    unavailable = false;
    await deliver();
    await deliver();
    await bot.stop();
    expect(handler.handleEvent).toHaveBeenCalledOnce();
    expect(readLogEntries(workspace, "C123")).toHaveLength(1);
  });

  test("a suggested reply redelivered after a failed decision write is logged and run once", async () => {
    const handler = makeHandler();
    const { socket, bot } = await startSlackHarness({ handler, workspace });
    const decide = vi.spyOn(SlackReceipts.prototype, "decide").mockImplementationOnce(() => {
      throw Error("journal full");
    });
    cleanup(() => {
      decide.mockRestore();
    });
    const ts = "1700000000.000200";
    const requestId = `slack:C123:action:${ts}`;
    const deliver = () =>
      socket.deliver("block_actions", {
        ack: makeAck(),
        body: {
          actions: [{ action_id: "suggested_reply_1", action_ts: ts, value: "Continue" }],
          container: { channel_id: "C123", message_ts: "1699999999.000100" },
          user: { id: "U123" },
        },
      });
    await deliver();
    expect(decide).toHaveBeenCalledExactlyOnceWith(requestId, "run", "C123");
    expect(handler.handleEvent).not.toHaveBeenCalled();
    expect(readLogEntries(workspace, "C123")).toHaveLength(0);
    await deliver();
    await deliver();
    await bot.stop();
    expect(handler.handleEvent).toHaveBeenCalledOnce();
    expect(vi.mocked(handler.handleEvent).mock.calls[0]?.[0]).toMatchObject({
      requestId,
      text: "Continue",
    });
    expect(readLogEntries(workspace, "C123").map((entry) => entry.ts)).toEqual([`action:${ts}`]);
  });

  test.each([false, true])(
    "a mention logged before a failed decision write runs once on redelivery (restart: %s)",
    async (restart) => {
      const handler = makeHandler();
      const first = await startSlackHarness({ handler, workspace });
      const decide = vi.spyOn(SlackReceipts.prototype, "decide").mockImplementationOnce(() => {
        throw Error("journal full");
      });
      cleanup(() => {
        decide.mockRestore();
      });
      const event = { user: "U123", channel: "C123", text: "<@B123> hi", ts: "1700000000.000200" };
      await first.socket.deliver("message", { ack: makeAck(), event });
      if (restart) await first.bot.stop();
      expect(decide).toHaveBeenCalledOnce();
      expect(handler.handleEvent).not.toHaveBeenCalled();
      const before = readLogEntries(workspace, "C123");
      expect(before).toHaveLength(1);
      const second = restart ? await startSlackHarness({ handler, workspace }) : first;
      await second.socket.deliver("message", { ack: makeAck(), event });
      await second.socket.deliver("message", { ack: makeAck(), event });
      await second.bot.stop();
      expect(handler.handleEvent).toHaveBeenCalledOnce();
      expect(readLogEntries(workspace, "C123")).toEqual(before);
    },
  );

  function deliverReceipt(socket: FakeSlackSocket, kind: "message" | "block_actions", ts: string) {
    return socket.deliver(kind, {
      ack: makeAck(),
      event: { user: "U123", channel: "C123", text: "<@B123> hi", ts },
      body: {
        actions: [{ action_id: "pick", action_ts: ts, value: "selected" }],
        container: { channel_id: "C123", message_ts: "1699999999.000100" },
        user: { id: "U123" },
      },
    });
  }

  function failInboxOnce(failure: "read" | "append" | "after append") {
    const open = chatFile.openIntakeChat;
    const fail = vi.fn(() => {
      throw Error("inbox unavailable");
    });
    const fault = vi.spyOn(chatFile, "openIntakeChat").mockImplementationOnce((...args) => {
      const bound = open(...args);
      const append = bound.file.append;
      if (failure === "read") bound.file.visitNewest = fail;
      else
        bound.file.append = (line) => {
          if (failure === "after append") append(line);
          fail();
        };
      return bound;
    });
    cleanup(() => {
      fault.mockRestore();
    });
    return fail;
  }

  test.each(["U123", "U456"])(
    "a slash command by %s cannot mask a resumed mention at the same timestamp",
    async (actor) => {
      const handler = makeHandler();
      const { socket, bot } = await startSlackHarness({ handler, workspace });
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(1_700_000_000_000);
      cleanup(() => {
        vi.useRealTimers();
      });
      const ts = "1700000000.000000";
      const fail = failInboxOnce("append");
      await deliverReceipt(socket, "message", ts);
      expect(fail).toHaveBeenCalledOnce();
      expect(readLogEntries(workspace, "C123")).toEqual([]);
      await socket.deliver("slash_commands", {
        ack: makeAck(),
        body: {
          command: "/pi-model",
          channel_id: "C123",
          user_id: actor,
          trigger_id: "control-trigger",
        },
      });
      await deliverReceipt(socket, "message", ts);
      await deliverReceipt(socket, "message", ts);
      await bot.stop();
      expect(vi.mocked(handler.handleEvent).mock.calls.map(([event]) => event.text)).toEqual([
        "/model",
        "hi",
      ]);
      const rows = readLogEntries(workspace, "C123");
      expect(rows.map((row) => [row.ts, row.text])).toEqual([
        [ts, "/model"],
        [ts, "hi"],
      ]);
      expect(rows[0]?.subtype).toBe("slash_command");
      expect(JSON.stringify(rows)).not.toContain("control-trigger");
    },
  );

  test("history import counts only a native row at the timestamp of a slash command", async () => {
    const { socket, bot } = await startSlackHarness({ handler: makeHandler(), workspace });
    await socket.deliver("slash_commands", {
      ack: makeAck(),
      body: { command: "/pi-model", channel_id: "C123", user_id: "U123" },
    });
    await bot.stop();
    const ts = String(readLogEntries(workspace, "C123")[0]!.ts);
    const history = officeInstallations(workspace, installSessionStorage).installHistory(() => ({
      installation: TEAM_ID,
      channels: [{ id: "C123", kind: "shared", fetch: async () => [{ ts, text: "hi" }] }],
    }));
    const counts = [];
    for (let i = 0; i < 2; i++) {
      for await (const handle of history()) counts.push(await handle.appendFetched());
    }
    expect(counts).toEqual([1, 0]);
    expect(readLogEntries(workspace, "C123").map((row) => row.text)).toEqual(["/model", "hi"]);
  });

  test.each([
    ["message", "read"],
    ["block_actions", "read"],
    ["message", "append"],
    ["block_actions", "append"],
    ["message", "after append"],
    ["block_actions", "after append"],
  ] as const)(
    "a %s inbox failure (%s) allows same-process recovery once",
    async (kind, failure) => {
      const handler = makeHandler();
      const ts = "1700000000.000200";
      const loggedTs = kind === "message" ? ts : `action:${ts}`;
      if (failure === "read") {
        const journal = slackReceiptJournal(workspace.stateDir).open(TEAM_ID, "C123", Date.now());
        const id = `slack:C123:${loggedTs}`;
        journal.claim({ id, ts }, Date.now());
        journal.decide(id, "run", "C123");
      }
      const { socket, bot } = await startSlackHarness({ handler, workspace });
      const fail = failInboxOnce(failure);
      await deliverReceipt(socket, kind, ts);
      expect(fail).toHaveBeenCalledOnce();
      expect(handler.handleEvent).not.toHaveBeenCalled();
      expect(readLogEntries(workspace, "C123")).toHaveLength(failure === "after append" ? 1 : 0);
      await deliverReceipt(socket, kind, ts);
      await deliverReceipt(socket, kind, ts);
      await bot.stop();
      expect(handler.handleEvent).toHaveBeenCalledOnce();
      expect(readLogEntries(workspace, "C123").map((entry) => entry.ts)).toEqual([loggedTs]);
    },
  );

  test.each(["message", "block_actions"] as const)(
    "a failed %s binding can recover before the public commit",
    async (kind) => {
      const handler = makeHandler();
      const { socket, bot } = await startSlackHarness({
        handler,
        workspace,
        connectPublic: (source) =>
          vi.fn(publicTo(handler)(source)).mockImplementationOnce(() => {
            throw Error("binding unavailable");
          }),
      });
      const ts = "1700000000.000200";
      await deliverReceipt(socket, kind, ts);
      expect(handler.handleEvent).not.toHaveBeenCalled();
      await deliverReceipt(socket, kind, ts);
      await deliverReceipt(socket, kind, ts);
      await bot.stop();
      expect(handler.handleEvent).toHaveBeenCalledOnce();
      expect(readLogEntries(workspace, "C123")).toHaveLength(1);
    },
  );

  test.each(["message", "block_actions"] as const)(
    "a failed finish after %s dispatch never releases the claim",
    async (kind) => {
      const handler = makeHandler();
      const { socket, bot } = await startSlackHarness({ handler, workspace });
      const finished = deferred();
      const finish = vi.spyOn(SlackReceipts.prototype, "finish").mockImplementationOnce(() => {
        finished.resolve();
        throw Error("journal full");
      });
      cleanup(() => {
        finish.mockRestore();
      });
      const ts = "1700000000.000200";
      await deliverReceipt(socket, kind, ts);
      await finished.promise;
      await deliverReceipt(socket, kind, ts);
      await bot.stop();
      expect(handler.handleEvent).toHaveBeenCalledOnce();
      expect(finish).toHaveBeenCalledOnce();
      expect(readLogEntries(workspace, "C123")).toHaveLength(1);
    },
  );

  test.each([
    ["message", false, false],
    ["message", false, true],
    ["message", true, false],
    ["block_actions", false, false],
    ["block_actions", false, true],
    ["block_actions", true, false],
  ] as const)(
    "a failed request check on a resumed %s allows another checked redelivery (admitted: %s, logged: %s)",
    async (kind, admitted, logged) => {
      const handler = makeHandler();
      const ts = "1700000000.000200";
      const loggedTs = kind === "message" ? ts : `action:${ts}`;
      const id = `slack:C123:${loggedTs}`;
      const journal = slackReceiptJournal(workspace.stateDir).open(TEAM_ID, "C123", Date.now());
      journal.claim({ id, ts }, Date.now());
      journal.decide(id, "run", "C123");
      const before = logged ? [{ ts: loggedTs, user: "U123", text: "original" }] : [];
      if (logged) {
        const office = workspace.office(createOfficeAddress("slack", "C123"));
        office.ensure();
        writeFileSync(office.logPath, `${JSON.stringify(before[0])}\n`, { mode: 0o600 });
      }
      const atDispatch: unknown[] = [];
      vi.mocked(handler.handleEvent).mockImplementation(async () => {
        atDispatch.push(...readLogEntries(workspace, "C123").map((entry) => entry.ts));
      });
      const check = vi
        .spyOn(SessionStore, "receiptSubmission")
        .mockRejectedValueOnce(Error("unavailable"))
        .mockResolvedValue(admitted ? { instance: "original", admitted } : undefined);
      cleanup(() => {
        check.mockRestore();
      });
      const { socket, bot } = await startSlackHarness({ handler, workspace });
      const deliver = () => deliverReceipt(socket, kind, ts);
      await deliver();
      expect(check).toHaveBeenCalledOnce();
      expect(handler.handleEvent).not.toHaveBeenCalled();
      expect(readLogEntries(workspace, "C123")).toEqual(before);
      await deliver();
      await deliver();
      await bot.stop();
      expect(check).toHaveBeenCalledTimes(2);
      expect(handler.handleEvent).toHaveBeenCalledTimes(admitted ? 0 : 1);
      expect(atDispatch).toEqual(admitted ? [] : [loggedTs]);
      const after = readLogEntries(workspace, "C123");
      if (logged || admitted) expect(after).toEqual(before);
      else expect(after.map((entry) => entry.ts)).toEqual([loggedTs]);
    },
  );

  test("shared channel mentions are queued while the session is running", async () => {
    const handler = makeHandler();
    vi.mocked(handler.isRunning).mockImplementation(
      (_address, sessionKey) => sessionKey === "C123",
    );

    const harness = await startSlackHarness({ handler, workspace });
    const { web, socket } = harness;
    const release = await occupyQueue(harness, handler, {
      eventName: "message",
      event: { text: "<@B123> first request", channel: "C123", user: "U123", ts: "1001.0000" },
    });
    const ack = makeAck();

    await socket.deliver("message", {
      event: {
        text: "<@B123> second request",
        channel: "C123",
        user: "U123",
        ts: "1001.0001",
      },
      ack,
    });

    expect(ack).toHaveBeenCalled();
    expect(web.chat.postMessage).not.toHaveBeenCalled();
    expect(handler.handleEvent).toHaveBeenCalledTimes(1);

    release();

    await vi.waitFor(() => expect(handler.handleEvent).toHaveBeenCalledTimes(2));
    expect(vi.mocked(handler.handleEvent).mock.calls[1]?.[0]).toMatchObject({
      address: { conversationId: "C123" },
      sessionKey: "C123",
      text: "second request",
    });
  });

  test("Slack's HTML escaping is undone before a mention reaches the runtime and the office log", async () => {
    const handler = makeHandler();
    const { socket } = await startSlackHarness({ handler, workspace });

    await socket.deliver("message", {
      event: {
        text: "<@B123> run `a &lt; b &amp;&amp; c &gt; d` literally &amp;lt;",
        channel_type: "channel",
        channel: "C123",
        user: "U123",
        ts: "1001.0000",
      },
      ack: makeAck(),
    });

    const expected = "run `a < b && c > d` literally &lt;";
    await vi.waitFor(() => expect(handler.handleEvent).toHaveBeenCalledTimes(1));
    expect(vi.mocked(handler.handleEvent).mock.calls[0]?.[0]).toMatchObject({ text: expected });
    expect(readLogEntries(workspace, "C123").map((entry) => entry.text)).toEqual([expected]);
  });

  test.each(["auto-reply", "auto-reply.jev"])(
    "an %s file in the office directory does not turn auto-reply on",
    async (marker) => {
      mkdirSync(join(workingDir, C123_OFFICE), { recursive: true });
      writeFileSync(join(workingDir, C123_OFFICE, marker), "");
      evaluateWithJevMock.mockReset();
      evaluateWithJevMock.mockResolvedValue({ addressed: { probability: 0.99 } });

      const handler = makeHandler();
      const { socket } = await startSlackHarness({ handler, workspace });
      const ack = makeAck();
      await socket.deliver("message", {
        event: {
          text: "deployment failed",
          channel: "C123",
          user: "U123",
          ts: "1001.0001",
          channel_type: "channel",
        },
        ack,
      });

      await vi.waitFor(() =>
        expect(readLogEntries(workspace, "C123").map((entry) => entry.text)).toEqual([
          "deployment failed",
        ]),
      );
      expect(handler.handleEvent).not.toHaveBeenCalled();
      expect(evaluateWithJevMock).not.toHaveBeenCalled();
    },
  );

  test("a tool post is sent only for this installation and confirmed for its own channel", async () => {
    const { bot, web } = await startSlackHarness({ handler: makeHandler(), workspace });
    const target = { installation: TEAM_ID, channel: "C123", thread: "1000.0002" };
    vi.mocked(web.chat.postMessage)
      .mockResolvedValueOnce({ ok: true, channel: "C999", ts: "1000.0004" })
      .mockResolvedValueOnce({ ok: true, channel: "C123", ts: "1000.0003" });
    await expect(bot.postToolBlocks(target, "test", [])).rejects.toThrow(/confirm/);
    expect(await bot.postToolBlocks(target, "test", [])).toBe("1000.0003");
    expect(vi.mocked(web.chat.postMessage).mock.calls.at(-1)?.[0]).toMatchObject({
      channel: "C123",
      thread_ts: "1000.0002",
    });
    const calls = vi.mocked(web.chat.postMessage).mock.calls.length;
    await expect(
      bot.postToolBlocks({ ...target, installation: "T_OTHER" }, "test", []),
    ).rejects.toThrow(/installation/);
    await expect(
      bot.updateToolBlocks({ ...target, installation: "T_OTHER" }, "1000.0003", "t", []),
    ).rejects.toThrow(/installation/);
    await bot.stop();
    await expect(bot.postToolBlocks(target, "test", [])).rejects.toThrow(/installation/);
    expect(vi.mocked(web.chat.postMessage).mock.calls).toHaveLength(calls);
  });

  test("auto-reply set for the conversation enables unaddressed channel messages", async () => {
    setSlackConversationAutoReply(workspace.office(createOfficeAddress("slack", "C123")), "on");

    const handler = makeHandler();
    const { socket } = await startSlackHarness({ handler, workspace });
    const ack = makeAck();

    await socket.deliver("message", {
      event: {
        text: "deployment failed",
        channel: "C123",
        user: "U123",
        ts: "1001.0001",
        channel_type: "channel",
      },
      ack,
    });

    expect(ack).toHaveBeenCalled();
    await vi.waitFor(() => expect(handler.handleEvent).toHaveBeenCalledTimes(1));
    expect(vi.mocked(handler.handleEvent).mock.calls[0]?.[0]).toMatchObject({
      address: { conversationId: "C123" },
      text: "deployment failed",
    });
  });

  test("opening the app's Home tab publishes nothing, because mikan has no Home tab", async () => {
    const handler = makeHandler();
    const { socket, web } = await startSlackHarness({ handler, workspace });
    const ack = makeAck();

    await socket.deliver("app_home_opened", {
      event: { user: "U123", tab: "home", channel: "D123" },
      ack,
    });

    expect(ack).toHaveBeenCalled();
    expect(web.apiCall).not.toHaveBeenCalledWith("views.publish", expect.anything());
    expect("views" in web).toBe(false);
  });

  test.each([
    "app_home_opened",
    "app_context_changed",
    "assistant_thread_started",
    "assistant_thread_context_changed",
  ])(
    "%s from an app still subscribed to it is acknowledged and starts nothing, so Slack does not redeliver it",
    async (event) => {
      const handler = makeHandler();
      const { socket, web } = await startSlackHarness({ handler, workspace });
      const ack = makeAck();

      await socket.deliver(event, {
        event: {
          user: "U123",
          tab: "messages",
          channel: "D123",
          assistant_thread: { user_id: "U123", channel_id: "D123", thread_ts: "100.1" },
        },
        ack,
      });

      expect(ack).toHaveBeenCalled();
      expect(web.chat.postMessage).not.toHaveBeenCalled();
      expect(handler.handleEvent).not.toHaveBeenCalled();
    },
  );

  test("a message Slack redelivers after a lost ack runs once", async () => {
    const handler = makeHandler();
    const { socket } = await startSlackHarness({ handler, workspace });
    const dm = {
      text: "run the report",
      channel: "D123",
      user: "U123",
      ts: "1001.0001",
      channel_type: "im",
    };
    const lostAck = vi.fn(async () => {
      throw new Error("Failed to send a WebSocket message as the client is not ready");
    });

    await socket.deliver("message", { event: dm, ack: lostAck });
    await vi.waitFor(() => expect(handler.handleEvent).toHaveBeenCalledTimes(1));
    const redeliveryAck = makeAck();
    await socket.deliver("message", { event: { ...dm }, ack: redeliveryAck });

    expect(redeliveryAck).toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(handler.handleEvent).toHaveBeenCalledTimes(1);
  });

  test("shared channel messages trigger only when auto-reply is enabled", async () => {
    const handler = makeHandler();
    const { socket } = await startSlackHarness({ handler, workspace });
    const ack = makeAck();

    await socket.deliver("message", {
      event: {
        text: "deployment failed",
        channel: "C123",
        user: "U123",
        ts: "1001.0001",
        channel_type: "channel",
      },
      ack,
    });

    expect(ack).toHaveBeenCalled();
    expect(handler.handleEvent).not.toHaveBeenCalled();

    setSlackConversationAutoReply(workspace.office(createOfficeAddress("slack", "C123")), "on");
    await socket.deliver("message", {
      event: {
        text: "try the deployment again",
        channel: "C123",
        user: "U123",
        ts: "1002.0001",
        channel_type: "channel",
      },
      ack: makeAck(),
    });

    await vi.waitFor(() => expect(handler.handleEvent).toHaveBeenCalledTimes(1));
    expect(vi.mocked(handler.handleEvent).mock.calls[0]?.[0]).toMatchObject({
      address: { conversationId: "C123" },
      sessionKey: "C123",
      text: "try the deployment again",
    });
  });

  test("jev auto-reply mode asks Jev per message and fails closed on error", async () => {
    evaluateWithJevMock.mockReset();
    setSlackConversationAutoReply(workspace.office(createOfficeAddress("slack", "C123")), "jev");

    const handler = makeHandler();
    const { socket } = await startSlackHarness({ handler, workspace });

    evaluateWithJevMock.mockRejectedValueOnce(new Error("gateway down"));
    await socket.deliver("message", {
      event: {
        text: "anyone around?",
        channel: "C123",
        user: "U123",
        ts: "1001.0001",
        channel_type: "channel",
      },
      ack: makeAck(),
    });
    expect(handler.handleEvent).not.toHaveBeenCalled();

    evaluateWithJevMock.mockResolvedValueOnce({
      answers: { addressed: { type: "boolean", probability: 0.92 } },
    });
    await socket.deliver("message", {
      event: {
        text: "mikan can you redeploy the service",
        channel: "C123",
        user: "U123",
        ts: "1002.0001",
        channel_type: "channel",
      },
      ack: makeAck(),
    });

    await vi.waitFor(() => expect(handler.handleEvent).toHaveBeenCalledTimes(1));
    expect(vi.mocked(handler.handleEvent).mock.calls[0]?.[0]).toMatchObject({
      address: { conversationId: "C123" },
      text: "mikan can you redeploy the service",
    });
    expect(evaluateWithJevMock).toHaveBeenCalledWith(
      expect.stringContaining("NEW message from U123:\nmikan can you redeploy the service"),
      expect.objectContaining({ addressed: expect.objectContaining({ type: "boolean" }) }),
      expect.objectContaining({ caller: "slack_auto_reply" }),
    );
  });

  test("an intake reader cannot switch offices or threads and expires when Jev declines", async () => {
    const office = workspace.office(createOfficeAddress("slack", "C123"));
    const foreign = workspace.office(createOfficeAddress("slack", "C456"));
    for (const target of [office, foreign]) {
      target.ensure();
      writeFileSync(
        target.logPath,
        [
          { ts: "100.1", text: target === office ? "local root" : "foreign root" },
          { ts: "100.2", threadTs: "100.1", text: "local reply" },
          { ts: "100.3", threadTs: "other-thread", text: "sibling thread" },
        ]
          .map((row) => JSON.stringify(row))
          .join("\n") + "\n",
        { mode: 0o600 },
      );
    }
    setSlackConversationAutoReply(office, "jev");
    const handler = makeHandler();
    const registry = officeInstallations(workspace, installSessionStorage);
    let held: { append(): void; readRecent(): readonly unknown[] } | undefined;
    const { bot, socket } = await startSlackHarness({
      handler,
      workspace,
      installIntake(lookup) {
        const enter = registry.installSlackIntake(lookup);
        return (actual, consume) =>
          enter(actual, (handle) => {
            held = handle;
            expect(Object.keys(handle).toSorted()).toEqual([
              "append",
              "readRecent",
              "requestState",
              "routing",
              "stageFiles",
            ]);
            expect(() => Reflect.apply(handle.readRecent, null, [foreign.address])).toThrow();
            expect(() => Reflect.apply(handle.append, null, [{ text: "replacement" }])).toThrow();
            expect(() => Reflect.apply(handle.append, null, ["if-missing", "other-ts"])).toThrow();
            return consume(handle);
          });
      },
    });
    const legacyPath = Reflect.get(bot, "conversationDir");
    if (legacyPath) Reflect.set(bot, "conversationDir", () => foreign.dir);
    evaluateWithJevMock.mockReset();
    evaluateWithJevMock.mockResolvedValue({ answers: { addressed: { probability: 0 } } });
    await socket.deliver("message", {
      event: {
        channel: "C123",
        channel_type: "channel",
        thread_ts: "100.1",
        user: "U123",
        ts: "100.4",
        text: "no reply needed",
      },
      ack: makeAck(),
    });
    const state = evaluateWithJevMock.mock.calls[0]?.[0];
    expect(state).toContain("local root");
    expect(state).not.toContain("foreign root");
    expect(state).not.toContain("sibling thread");
    expect(held).toBeDefined();
    expect(() => held!.append()).toThrow();
    expect(() => held!.readRecent()).toThrow();
    expect(handler.handleEvent).not.toHaveBeenCalled();
    expect(readLogEntries(workspace, "C123").filter((row) => row.ts === "100.4")).toHaveLength(1);
  });

  test("jev auto-reply mode judges bare thread replies with the thread as context", async () => {
    evaluateWithJevMock.mockReset();
    setSlackConversationAutoReply(workspace.office(createOfficeAddress("slack", "C123")), "jev");
    mkdirSync(join(workingDir, C123_OFFICE), { recursive: true });
    writeFileSync(
      join(workingDir, "conversations", C123_OFFICE, "log.jsonl"),
      [
        { ts: "1000.0001", user: "U123", displayName: "Ann", text: "<@B123> check the deploy" },
        {
          ts: "1000.0002",
          threadTs: "1000.0001",
          user: "bot",
          isMessagingBot: true,
          text: "Looks ",
        },
        {
          ts: "1000.0002",
          threadTs: "1000.0001",
          user: "bot",
          isMessagingBot: true,
          text: "green.",
        },
        { ts: "1000.0003", user: "U999", displayName: "Bob", text: "unrelated top-level chatter" },
      ]
        .map((e) => JSON.stringify(e))
        .join("\n") + "\n",
    );

    const handler = makeHandler();
    const { socket } = await startSlackHarness({
      handler,
      workspace,
      members: [{ id: "U999", name: "bob", real_name: "Bob" }],
    });

    evaluateWithJevMock.mockResolvedValueOnce({
      answers: { addressed: { type: "boolean", probability: 0.8 } },
    });
    const ack = makeAck();
    await socket.deliver("message", {
      event: {
        text: "<@U999> then roll it back please <@UNKNOWN>",
        channel: "C123",
        user: "U123",
        ts: "1001.0001",
        thread_ts: "1000.0001",
        channel_type: "channel",
      },
      ack,
    });

    await vi.waitFor(() => expect(handler.handleEvent).toHaveBeenCalledTimes(1));
    expect(ack).toHaveBeenCalled();
    expect(vi.mocked(handler.handleEvent).mock.calls[0]?.[0]).toMatchObject({
      address: { conversationId: "C123" },
      sessionKey: "C123:1000.0001",
      text: "<@U999> then roll it back please <@UNKNOWN>",
    });
    const state = evaluateWithJevMock.mock.calls[0]?.[0] as string;
    expect(state).toContain("mikan has already replied in this thread");
    expect(state).toContain("- Ann: @mikan check the deploy");
    expect(state).toContain("- mikan: Looks green.");
    expect(state).not.toContain("unrelated top-level chatter");
    expect(state).toContain("NEW message from U123:\n@Bob then roll it back please @UNKNOWN");
  });

  test("DM stop is handled immediately and bypasses the intake queue", async () => {
    const handler = makeHandler();
    vi.mocked(handler.isRunning).mockImplementation(
      (_address, sessionKey) => sessionKey === "D123",
    );
    const { bot, socket } = await startSlackHarness({ handler, workspace });
    const ack = makeAck();

    await socket.deliver("message", {
      event: {
        text: "stop",
        channel: "D123",
        user: "U123",
        ts: "1001.0001",
        channel_type: "im",
      },
      ack,
    });

    expect(ack).toHaveBeenCalled();
    expect(handler.handleStop).toHaveBeenCalledWith(
      createOfficeAddress("slack", "D123"),
      "D123",
      bot,
    );
    await bot.stop();
    expect(handler.handleEvent).not.toHaveBeenCalled();
  });

  test("bare shared channel stop does not trigger auto-reply", async () => {
    setSlackConversationAutoReply(workspace.office(createOfficeAddress("slack", "C123")), "on");

    const handler = makeHandler();
    const { bot, web, socket } = await startSlackHarness({ handler, workspace });
    const ack = makeAck();

    await socket.deliver("message", {
      event: {
        text: "stop",
        channel: "C123",
        user: "U123",
        ts: "1001.0001",
        channel_type: "channel",
      },
      ack,
    });

    expect(ack).toHaveBeenCalled();
    expect(handler.handleStop).not.toHaveBeenCalled();
    await bot.stop();
    expect(web.chat.postMessage).not.toHaveBeenCalled();
    expect(handler.handleEvent).not.toHaveBeenCalled();
  });

  test("bare shared channel mentions ask the agent to use recent context", async () => {
    const handler = makeHandler();
    const { socket } = await startSlackHarness({ handler, workspace });
    const ack = makeAck();

    await socket.deliver("message", {
      event: {
        text: "<@B123>",
        channel: "C123",
        user: "U123",
        ts: "1001.00015",
      },
      ack,
    });

    expect(ack).toHaveBeenCalled();

    await vi.waitFor(() => expect(handler.handleEvent).toHaveBeenCalledTimes(1));
    expect(vi.mocked(handler.handleEvent).mock.calls[0]?.[0]).toMatchObject({
      text: "Please respond to the recent conversation context.",
    });
  });

  test("shared channel mentions preserve mentions of other users", async () => {
    const handler = makeHandler();
    const { socket } = await startSlackHarness({ handler, workspace });
    const ack = makeAck();

    await socket.deliver("message", {
      event: {
        text: "<@B123> ask <@U999> about this",
        channel: "C123",
        user: "U123",
        ts: "1001.00015",
      },
      ack,
    });

    expect(ack).toHaveBeenCalled();

    await vi.waitFor(() => expect(handler.handleEvent).toHaveBeenCalledTimes(1));
    expect(vi.mocked(handler.handleEvent).mock.calls[0]?.[0]).toMatchObject({
      text: "ask <@U999> about this",
    });
  });

  test("first shared-channel thread reply starts on its own queue while the channel queue is busy", async () => {
    const handler = makeHandler();
    const harness = await startSlackHarness({ handler, workspace });
    const release = await occupyQueue(harness, handler, {
      eventName: "message",
      event: { text: "<@B123> top-level request", channel: "C123", user: "U123", ts: "1001.0" },
    });
    const ack = makeAck();

    await harness.socket.deliver("message", {
      event: {
        text: "<@B123> thread request",
        channel: "C123",
        user: "U123",
        ts: "1001.0002",
        thread_ts: "1000.0001",
      },
      ack,
    });

    expect(ack).toHaveBeenCalled();
    await vi.waitFor(() => expect(handler.handleEvent).toHaveBeenCalledTimes(2));
    expect(vi.mocked(handler.handleEvent).mock.calls[1]?.[0]).toMatchObject({
      sessionKey: "C123:1000.0001",
      text: "thread request",
    });
    release();
  });

  test("shared-channel bare thread replies do not trigger after the thread session exists", async () => {
    const handler = makeHandler();
    const { bot, socket } = await startSlackHarness({ handler, workspace });

    const office = workspace.office(createOfficeAddress("slack", "C123"));
    await (await SessionStore.open(office, "C123")).close();
    await (await SessionStore.open(office, "C123:1000.0001")).close();

    const ack = makeAck();

    await socket.deliver("message", {
      event: {
        text: "thread follow-up",
        channel: "C123",
        user: "U123",
        ts: "1001.0003",
        thread_ts: "1000.0001",
        channel_type: "channel",
      },
      ack,
    });

    expect(ack).toHaveBeenCalled();
    await bot.stop();
    expect(handler.handleEvent).not.toHaveBeenCalled();
  });

  test("postInThread wraps text in a markdown block", async () => {
    const { bot, web } = createSlackHarness({ handler: makeHandler(), workspace });

    await bot.postInThread("C123", "1000.0001", "x".repeat(600));

    expect(web.chat.postMessage).toHaveBeenCalledWith({
      channel: "C123",
      thread_ts: "1000.0001",
      text: "x".repeat(600),
      blocks: [{ type: "markdown", text: "x".repeat(600) }],
    });
  });

  test("external Slack app bot messages are logged but do not trigger mikan", async () => {
    const handler = makeHandler();
    const { bot, socket } = await startSlackHarness({
      handler,
      workspace,
      auth: { user_id: "U_MIKAN", bot_id: "B_MIKAN", team_id: TEAM_ID },
    });

    const ack = makeAck();
    await socket.deliver("message", {
      event: {
        text: "Test Issue\nProject: pi-agent",
        channel: "C123",
        ts: "1001.0003",
        subtype: "bot_message",
        bot_id: "B_SENTRY",
        app_id: "A_SENTRY",
        username: "Sentry",
        channel_type: "channel",
      },
      ack,
    });

    expect(ack).toHaveBeenCalled();
    await vi.waitFor(() =>
      expect(readLogEntries(workspace, "C123")).toEqual([
        expect.objectContaining({ ts: "1001.0003", botId: "B_SENTRY", userName: "Sentry" }),
      ]),
    );
    await bot.stop();
    expect(handler.handleEvent).not.toHaveBeenCalled();
  });

  test("shared-channel bare thread replies do not trigger for unrelated threads", async () => {
    const handler = makeHandler();
    const { bot, socket } = await startSlackHarness({ handler, workspace });
    const ack = makeAck();

    await socket.deliver("message", {
      event: {
        text: "unrelated thread follow-up",
        channel: "C123",
        user: "U123",
        ts: "1001.0003",
        thread_ts: "1000.0009",
        channel_type: "channel",
      },
      ack,
    });

    expect(ack).toHaveBeenCalled();
    await bot.stop();
    expect(handler.handleEvent).not.toHaveBeenCalled();
  });

  test("shared-channel bare thread replies do not trigger while that thread session is running", async () => {
    const handler = makeHandler();
    vi.mocked(handler.isRunning).mockImplementation(
      (_address, sessionKey) => sessionKey === "C123:1000.0001",
    );

    const { bot, socket } = await startSlackHarness({ handler, workspace });
    const ack = makeAck();

    await socket.deliver("message", {
      event: {
        text: "thread follow-up",
        channel: "C123",
        user: "U123",
        ts: "1001.0003",
        thread_ts: "1000.0001",
        channel_type: "channel",
      },
      ack,
    });

    expect(ack).toHaveBeenCalled();
    await bot.stop();
    expect(handler.handleEvent).not.toHaveBeenCalled();
  });

  test("DM follow-up messages are queued while the top-level DM session is running", async () => {
    const handler = makeHandler();
    vi.mocked(handler.isRunning).mockImplementation(
      (_address, sessionKey) => sessionKey === "D123",
    );

    const harness = await startSlackHarness({ handler, workspace });
    const release = await occupyQueue(harness, handler, {
      eventName: "message",
      event: {
        text: "first request",
        channel: "D123",
        user: "U123",
        ts: "2001.0000",
        channel_type: "im",
      },
    });
    const ack = makeAck();

    await harness.socket.deliver("message", {
      event: {
        text: "second request",
        channel: "D123",
        user: "U123",
        ts: "2001.0001",
        channel_type: "im",
      },
      ack,
    });

    expect(ack).toHaveBeenCalled();
    expect(harness.web.chat.postMessage).not.toHaveBeenCalled();
    expect(handler.handleEvent).toHaveBeenCalledTimes(1);

    release();

    await vi.waitFor(() => expect(handler.handleEvent).toHaveBeenCalledTimes(2));
    expect(vi.mocked(handler.handleEvent).mock.calls[1]?.[0]).toMatchObject({
      address: { conversationId: "D123" },
      sessionKey: "D123",
      text: "second request",
    });
  });

  test("first DM thread reply starts on its own queue while the top-level DM queue is busy", async () => {
    const handler = makeHandler();
    const harness = await startSlackHarness({ handler, workspace });
    const release = await occupyQueue(harness, handler, {
      eventName: "message",
      event: {
        text: "top-level request",
        channel: "D123",
        user: "U123",
        ts: "2001.0000",
        channel_type: "im",
      },
    });
    const ack = makeAck();

    await harness.socket.deliver("message", {
      event: {
        text: "thread request",
        channel: "D123",
        user: "U123",
        ts: "2001.0001",
        thread_ts: "2000.0001",
        channel_type: "im",
      },
      ack,
    });

    expect(ack).toHaveBeenCalled();
    await vi.waitFor(() => expect(handler.handleEvent).toHaveBeenCalledTimes(2));
    expect(vi.mocked(handler.handleEvent).mock.calls[1]?.[0]).toMatchObject({
      sessionKey: "D123:2000.0001",
      text: "thread request",
    });
    release();
  });

  test("DM message without channel_type still routes as a direct message", async () => {
    const handler = makeHandler();
    const { socket } = await startSlackHarness({ handler, workspace });
    const ack = makeAck();

    await socket.deliver("message", {
      event: {
        text: "dm without channel_type",
        channel: "D999",
        user: "U123",
        ts: "2001.0001",
      },
      ack,
    });

    expect(ack).toHaveBeenCalled();

    await vi.waitFor(() => expect(handler.handleEvent).toHaveBeenCalledTimes(1));
    expect(vi.mocked(handler.handleEvent).mock.calls[0]?.[0]).toMatchObject({
      address: { conversationId: "D999" },
      conversationKind: "direct",
      sessionKey: "D999",
      text: "dm without channel_type",
    });
  });

  test("DM posted via a user token (human user plus bot_id) routes as a user message", async () => {
    const handler = makeHandler();
    const { socket } = await startSlackHarness({
      handler,
      workspace,
      members: [{ id: "UHUMAN", name: "qa-human", real_name: "QA Human", is_bot: false }],
    });
    const ack = makeAck();

    await socket.deliver("message", {
      event: {
        text: "dm posted with a user token",
        channel: "D999",
        user: "UHUMAN",
        ts: "2001.0001",
        channel_type: "im",
        bot_id: "BPOSTINGAPP",
        app_id: "APOSTINGAPP",
      },
      ack,
    });

    expect(ack).toHaveBeenCalled();

    await vi.waitFor(() => expect(handler.handleEvent).toHaveBeenCalledTimes(1));
    expect(vi.mocked(handler.handleEvent).mock.calls[0]?.[0]).toMatchObject({
      address: { conversationId: "D999" },
      user: "UHUMAN",
      text: "dm posted with a user token",
    });
  });

  test("a bot DM without a verified private receipt neither starts work nor writes private chat", async () => {
    const handler = makeHandler();
    const { bot, socket } = await startSlackHarness({
      handler,
      workspace,
      members: [{ id: "UOTHERBOT", name: "other-bot", real_name: "Other Bot", is_bot: true }],
    });
    const ack = makeAck();

    await socket.deliver("message", {
      event: {
        text: "bot dm",
        channel: "D999",
        user: "UOTHERBOT",
        ts: "2001.0001",
        channel_type: "im",
        bot_id: "BOTHERBOT",
      },
      ack,
    });

    expect(ack).toHaveBeenCalled();
    await bot.stop();
    expect(readLogEntries(workspace, "D999")).toEqual([]);
    expect(handler.handleEvent).not.toHaveBeenCalled();
  });

  test("a new channel thread runs on its own queue: its first turn and the channel's main turn do not block each other", async () => {
    const handler = makeHandler();
    const harness = await startSlackHarness({ handler, workspace });
    const mention = (text: string, ts: string, thread?: string) => ({
      eventName: "message" as const,
      event: {
        text: `<@B123> ${text}`,
        channel: "C123",
        user: "U123",
        ts,
        ...(thread ? { thread_ts: thread } : {}),
      },
    });
    const releaseMain = await occupyQueue(harness, handler, mention("long main", "3000.0001"));
    const releaseThread = await occupyQueue(
      harness,
      handler,
      mention("first in a new thread", "3000.0002", "2999.0001"),
    );
    expect(vi.mocked(handler.handleEvent).mock.calls[1]?.[0]).toMatchObject({
      sessionKey: "C123:2999.0001",
      text: "first in a new thread",
    });

    await harness.socket.deliver("message", {
      ...mention("second in the same thread", "3000.0003", "2999.0001"),
      ack: makeAck(),
    });
    expect(handler.handleEvent).toHaveBeenCalledTimes(2);
    releaseMain();
    await harness.socket.deliver("message", {
      ...mention("next top-level", "3000.0004"),
      ack: makeAck(),
    });
    await vi.waitFor(() => expect(handler.handleEvent).toHaveBeenCalledTimes(3));
    expect(vi.mocked(handler.handleEvent).mock.calls[2]?.[0]).toMatchObject({
      sessionKey: "C123",
      text: "next top-level",
    });

    releaseThread();
    await vi.waitFor(() => expect(handler.handleEvent).toHaveBeenCalledTimes(4));
    expect(vi.mocked(handler.handleEvent).mock.calls[3]?.[0]).toMatchObject({
      sessionKey: "C123:2999.0001",
      text: "second in the same thread",
    });
  });

  test("DM thread follow-up messages are queued on the thread session key once the thread session exists", async () => {
    const handler = makeHandler();
    vi.mocked(handler.isRunning).mockImplementation(
      (_address, sessionKey) => sessionKey === "D123:2000.0001",
    );

    await (
      await SessionStore.open(
        workspace.office(createOfficeAddress("slack", "D123")),
        "D123:2000.0001",
      )
    ).close();

    const harness = await startSlackHarness({ handler, workspace });
    const releaseTopLevel = await occupyQueue(harness, handler, {
      eventName: "message",
      event: {
        text: "top-level request",
        channel: "D123",
        user: "U123",
        ts: "2000.9999",
        channel_type: "im",
      },
    });
    const releaseThread = await occupyQueue(harness, handler, {
      eventName: "message",
      event: {
        text: "earlier thread request",
        channel: "D123",
        user: "U123",
        ts: "2001.0000",
        thread_ts: "2000.0001",
        channel_type: "im",
      },
    });
    const ack = makeAck();

    await harness.socket.deliver("message", {
      event: {
        text: "thread request",
        channel: "D123",
        user: "U123",
        ts: "2001.0001",
        thread_ts: "2000.0001",
        channel_type: "im",
      },
      ack,
    });

    expect(ack).toHaveBeenCalled();
    expect(handler.handleEvent).toHaveBeenCalledTimes(2);

    releaseThread();

    await vi.waitFor(() => expect(handler.handleEvent).toHaveBeenCalledTimes(3));
    expect(vi.mocked(handler.handleEvent).mock.calls[2]?.[0]).toMatchObject({
      address: { conversationId: "D123" },
      sessionKey: "D123:2000.0001",
      text: "thread request",
      thread_ts: "2000.0001",
    });
    releaseTopLevel();
  });
});

describe("Slack team isolation", () => {
  let workspace: Workspace;
  beforeEach(() => {
    const root = mkdtempSync(join(tmpdir(), "mikan-slack-team-"));
    createGlobalSettingsFile(settingsStore(root));
    workspace = createWorkspace({ root, stateDir: root });
    cleanup(() => rmSync(root, { recursive: true, force: true }));
  });

  test("Slack team reads recheck channel sharing, membership and human identity on every invocation", async () => {
    const { bot, web } = await startSlackHarness({ handler: makeHandler(), workspace });
    cleanup(() => bot.stop());
    const channel = {
      id: "C101",
      context_team_id: TEAM_ID,
      is_channel: true,
      is_member: true,
      is_archived: false,
      is_shared: false,
      is_ext_shared: false,
      is_org_shared: false,
      is_pending_ext_shared: false,
    };
    const user = {
      id: "U101",
      team_id: TEAM_ID,
      is_bot: false,
      is_app_user: false,
      deleted: false,
      is_restricted: false,
      is_ultra_restricted: false,
    };
    const verify = () => bot.verifyTeamChannel(TEAM_ID, "C101", "U101");
    vi.mocked(web.conversations.info).mockResolvedValue({ ok: true, channel });
    vi.mocked(web.users.info!).mockResolvedValue({ ok: true, user });
    expect(await verify()).toBe(true);
    vi.mocked(web.conversations.info).mockResolvedValueOnce({
      ok: true,
      channel: { ...channel, id: "G101", is_channel: false, is_private: true, is_group: true },
    });
    expect(await bot.verifyTeamChannel(TEAM_ID, "G101", "U101")).toBe(true);
    for (const change of [
      { id: "C102" },
      { is_member: false },
      { context_team_id: "other" },
      { is_ext_shared: true },
      { is_shared: true },
      { is_pending_ext_shared: true },
      { is_org_shared: true },
      { is_archived: true },
      { is_mpim: true },
    ]) {
      vi.mocked(web.conversations.info).mockResolvedValueOnce({
        ok: true,
        channel: { ...channel, ...change },
      });
      expect(await verify()).toBe(false);
    }
    for (const change of [
      { id: "U102" },
      { team_id: "other" },
      { deleted: true },
      { is_restricted: true },
      { is_ultra_restricted: true },
      { is_stranger: true },
      { is_bot: true },
      { is_app_user: true },
    ]) {
      vi.mocked(web.users.info!).mockResolvedValueOnce({ ok: true, user: { ...user, ...change } });
      expect(await verify()).toBe(false);
    }
    expect(await verify()).toBe(true);
  });

  test("a schedule's channel check needs the same internal unshared channel and no person", async () => {
    const { bot, web } = await startSlackHarness({ handler: makeHandler(), workspace });
    cleanup(() => bot.stop());
    const channel = {
      id: "C101",
      context_team_id: TEAM_ID,
      is_channel: true,
      is_member: true,
      is_archived: false,
      is_shared: false,
      is_ext_shared: false,
      is_org_shared: false,
      is_pending_ext_shared: false,
    };
    const verify = () => bot.verifyInternalChannel(TEAM_ID, "C101");
    vi.mocked(web.conversations.info).mockResolvedValue({ ok: true, channel });
    vi.mocked(web.users.info!).mockClear();
    expect(await verify()).toBe(true);
    expect(await bot.verifyInternalChannel("T999", "C101")).toBe(false);
    for (const change of [
      { id: "C102" },
      { is_member: false },
      { context_team_id: "other" },
      { is_ext_shared: true },
      { is_shared: true },
      { is_pending_ext_shared: true },
      { is_org_shared: true },
      { is_archived: true },
      { is_mpim: true },
      { is_im: true },
      { is_channel: false },
      { is_shared: undefined },
    ]) {
      vi.mocked(web.conversations.info).mockResolvedValueOnce({
        ok: true,
        channel: { ...channel, ...change },
      });
      expect(await verify()).toBe(false);
    }
    vi.mocked(web.conversations.info).mockResolvedValueOnce({ ok: false, channel });
    expect(await verify()).toBe(false);
    expect(await verify()).toBe(true);
    expect(web.users.info).not.toHaveBeenCalled();
    await bot.stop();
    expect(await verify()).toBe(false);
  });
  async function startTeam(handler: MessagingEventHandler) {
    const people = ["U101", "U102", "U103", "U104"];
    const rooms = [
      { id: "C101", name: "general", users: people, is_private: false },
      { id: "C102", name: "engineering", users: people.slice(0, 3), is_private: false },
      { id: "C103", name: "finance", users: people.slice(1, 3), is_private: true },
      { id: "C104", name: "hiring", users: ["U103", "U104"], is_private: true },
    ];
    const ims = people.map((user) => ({ id: user.replace("U", "D"), user, is_im: true }));
    const conversations = [
      ...rooms.map((room) => ({
        id: room.id,
        users: room.users,
        type: room.is_private ? "group" : "channel",
      })),
      ...ims.map((im) => ({ id: im.id, users: [im.user], type: "im" })),
    ];
    const { web, socket, bot } = createSlackHarness({
      handler,
      workspace,
      ims,
      members: people.map((id) => ({
        id,
        name: id,
        real_name: "Alex",
        profile: { display_name: "Alex" },
        is_bot: false,
        team_id: TEAM_ID,
      })),
      channels: rooms.map((room) => ({ ...room, is_member: true })),
    });
    vi.mocked(web.conversations.info).mockImplementation(async ({ channel }) => ({
      ok: true,
      channel: [...rooms, ...ims].find((x) => x.id === channel),
    }));
    web.users.info = vi.fn(async ({ user }: { user: string }) => ({
      ok: true,
      user: { id: user, team_id: TEAM_ID, is_bot: false, is_app_user: false },
    }));
    let seq = 0;
    vi.mocked(web.chat.postMessage).mockImplementation(async ({ channel }) => ({
      ok: true,
      channel,
      ts: `3000.${String(++seq).padStart(6, "0")}`,
    }));
    await startHarness({ bot, socket, web });
    for (const id of people) expect(bot.getUser(id)?.displayName).toBe("Alex");
    cleanup(() => bot.stop());
    return { web, socket, conversations };
  }

  function trackQueues() {
    const lookup = MessagingQueueMap.prototype.get;
    const queues = vi.spyOn(MessagingQueueMap.prototype, "get");
    cleanup(() => queues.mockRestore());
    return async (minimum: number) => {
      const active = new Set(
        queues.mock.calls.map(([key], index) => {
          const owner = queues.mock.contexts[index];
          if (!(owner instanceof MessagingQueueMap)) throw Error("Missing queue owner");
          return lookup.call(owner, key);
        }),
      );
      expect(active.size).toBeGreaterThanOrEqual(minimum);
      await Promise.all(
        [...active].map(
          (queue) =>
            new Promise<void>((resolve) => {
              expect(queue.enqueue(async () => resolve())).toBe(true);
            }),
        ),
      );
    };
  }

  test.each(["refused", "rejected"])(
    "a %s private login hint never falls back to the channel or affects a second speaker",
    async (failure) => {
      const handler = makeHandler();
      const drain = trackQueues();
      const { web, socket } = await startTeam(handler);
      vi.mocked(web.chat.postEphemeral).mockImplementation(async ({ user }) => {
        if (user === "U102" && failure === "rejected") throw new Error("user_not_in_channel");
        return { ok: user === "U103" };
      });
      const start = 1000;
      const thread_ts = `${start}.000001`;
      const send = async (user: string, ts: string) => {
        const ack = makeAck();
        await socket.deliver("message", {
          event: {
            type: "message",
            channel: "C103",
            channel_type: "group",
            user,
            thread_ts,
            ts,
            text: "<@B123> /login github",
          },
          ack,
        });
        expect(ack).toHaveBeenCalledOnce();
      };
      await send("U102", `${start + 1}.000001`);
      await send("U103", `${start + 2}.000001`);
      await drain(0);
      expect(web.chat.postEphemeral).toHaveBeenCalledTimes(2);
      for (const user of ["U102", "U103"])
        expect(web.chat.postEphemeral).toHaveBeenCalledWith(
          expect.objectContaining({
            channel: "C103",
            user,
            thread_ts,
            text: "Run /pi-login in your DM with me.",
          }),
        );
      expect(web.chat.postMessage).not.toHaveBeenCalled();
      expect(web.conversations.open).not.toHaveBeenCalled();
      expect(handler.handleEvent).not.toHaveBeenCalled();
    },
  );

  test.each(["top-level", "thread"] as const)(
    "overlapping Slack groups isolate roots, threads and retries in %s mode",
    async (replyMode) => {
      updateGlobalSettings(settingsStore(workspace.stateDir), { slack: { replyMode } });
      const drain = trackQueues();
      const gate = () => ({ start: deferred(), release: deferred(), done: deferred() });
      const gates = new Map<string, ReturnType<typeof gate>>();
      cleanup(() => {
        for (const entry of gates.values()) entry.release.resolve();
      });
      const handler = makeHandler();
      handler.handleEvent = vi.fn(async (event, _bot, context) => {
        const entry = gates.get(event.address.conversationId)!;
        entry.start.resolve();
        await entry.release.promise;
        try {
          await context.responder.respond(`answer-${event.text}`);
        } finally {
          entry.done.resolve();
        }
      });
      const { web, socket, conversations } = await startTeam(handler);
      vi.mocked(web.apiCall).mockImplementation(async (method) => {
        if (method === "chat.startStream")
          throw new WebAPIPlatformError({ ok: false, error: "missing_scope" });
        return { ok: true };
      });

      const expected: Array<{
        channel: string;
        user: string;
        channel_type: string;
        text: string;
        ts: string;
        thread_ts: string | undefined;
      }> = [];
      const deliver = async (event: (typeof expected)[number]) => {
        const ack = makeAck();
        await socket.deliver("message", { event: { ...event }, ack });
        expect(ack).toHaveBeenCalledOnce();
      };
      for (let round = 0; round < 4; round++) {
        const batch = conversations.map(({ id, users, type }, index) => {
          const roots = ["1000.000001", `1001.00000${index}`];
          const ts = roots[round] ?? `${1000 + round}.000001`;
          const user = users[round % users.length]!;
          const text = `marker-${id}-${round}-${user}`;
          const direct = type === "im";
          return {
            channel: id,
            channel_type: type,
            user,
            ts,
            text: direct ? text : `<@B123> ${text}`,
            thread_ts: roots[round - 2],
          };
        });
        for (const { channel } of batch) gates.set(channel, gate());
        expected.push(...batch);
        await Promise.all(batch.map(deliver));
        await Promise.all([...gates.values()].map((entry) => entry.start.promise));
        await Promise.all(batch.toReversed().map(deliver));
        for (const entry of [...gates.values()].toReversed()) {
          entry.release.resolve();
          await entry.done.promise;
        }
      }
      await drain(conversations.length);
      for (const event of expected.toReversed()) await deliver(event);
      await drain(conversations.length);
      const logs = conversations.map(({ id }) => ({
        id,
        history: readLogEntries(workspace, id),
      }));
      expect(web.chat.postMessage).toHaveBeenCalledTimes(expected.length);
      expect(handler.handleEvent).toHaveBeenCalledTimes(expected.length);
      for (const event of expected) {
        const marker = event.text.replace("<@B123> ", "");
        const direct = event.channel_type === "im";
        const calls = vi
          .mocked(handler.handleEvent)
          .mock.calls.filter(([e]) => e.text.includes(marker));
        expect(calls).toHaveLength(1);
        expect(calls[0]?.[0]).toMatchObject({
          user: event.user,
          conversationKind: direct ? "direct" : "shared",
          address: { conversationId: event.channel },
        });
        const replies = vi
          .mocked(web.chat.postMessage)
          .mock.calls.filter(([m]) => "text" in m && m.text?.includes(marker));
        expect(replies).toHaveLength(1);
        expect(replies[0]?.[0].channel).toBe(event.channel);
        expect(replies[0]?.[0].thread_ts).toBe(
          event.thread_ts ?? (replyMode === "thread" ? event.ts : undefined),
        );
        for (const { id, history } of logs) {
          const found = history.filter(
            (row) => typeof row.text === "string" && row.text.includes(marker),
          );
          if (id !== event.channel) expect(found).toHaveLength(0);
          else
            expect(found.filter((row) => row.user !== "bot")).toMatchObject([
              { user: event.user, ts: event.ts },
            ]);
        }
      }
    },
  );
});

describe("SlackMessagingBot backfill", () => {
  let workingDir: string;
  let workspace: Workspace;

  beforeEach(() => {
    workingDir = mkdtempSync(join(tmpdir(), "mikan-slack-backfill-"));
    createGlobalSettingsFile(settingsStore(workingDir));
    workspace = createWorkspace({ root: workingDir, stateDir: workingDir });
  });

  afterEach(() => {
    if (existsSync(workingDir)) rmSync(workingDir, { recursive: true, force: true });
  });

  const c123: SlackConversation = { id: "C123", name: "general", is_member: true };

  test("restart backfill records the bot's DM but never the issued bearer", async () => {
    const alice = { id: "U123", name: "alice", is_bot: false };
    const firstHost = openHostLinkTokens(workingDir);
    workspace = createWorkspace({
      root: workingDir,
      stateDir: workingDir,
      redactHistory: firstHost.redact,
    });
    const store = new InMemoryAdminTokenStore(firstHost.issue);
    const handler = makeHandler();
    let token = "";
    handler.handleEvent = async (_event, _bot, ctx) => {
      token = store.create({
        platform: "slack",
        conversationId: "D123",
        platformUserId: alice.id,
      }).token;
      await ctx.responder.respondDiagnostic(`https://example.com/admin?token=${token}`);
    };
    const first = await startSlackHarness({ workspace, handler, members: [alice] });
    await first.socket.deliver("slash_commands", {
      body: { command: "/pi-session", channel_id: "D123", user_id: alice.id },
      ack: makeAck(),
    });
    const message = vi.mocked(first.web.chat.postMessage).mock.calls.at(-1)?.[0];
    const sent = message && "text" in message ? message.text : undefined;
    expect(token).not.toBe("");
    expect(sent).toContain(token);
    await first.bot.stop();
    firstHost.close();
    const restartedHost = openHostLinkTokens(workingDir);
    workspace = createWorkspace({
      root: workingDir,
      stateDir: workingDir,
      redactHistory: restartedHost.redact,
    });
    const restarted = createSlackHarness({
      workspace,
      handler: makeHandler(),
      ims: [{ id: "D123", user: alice.id }],
      members: [alice],
    });
    const ts = `${Math.floor(Date.now() / 1000) + 1}.123`;
    vi.mocked(restarted.web.conversations.history).mockResolvedValue({
      ok: true,
      messages: [{ user: "B123", text: sent, ts }],
    });
    try {
      await restarted.bot.start();
      await vi.waitFor(() =>
        expect(readLogEntries(workspace, "D123").some((e) => e.ts === ts)).toBe(true),
      );
      const history = readFileSync(
        workspace.office(createOfficeAddress("slack", "D123")).logPath,
        "utf8",
      );
      expect(history).not.toContain(token);
      expect(history).toContain("https://example.com/admin?token=[link]");
    } finally {
      await restarted.bot.stop();
      restartedHost.close();
    }
  });

  function prepareBackfilledChannel(team: string): void {
    const office = workspace.office(createOfficeAddress("slack", "C123"));
    office.ensure();
    writeFileSync(office.logPath, "", { mode: 0o600 });
    const registry = join(workspace.stateDir, "office-installations");
    mkdirSync(registry, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(registry, office.key),
      JSON.stringify({ office: office.address, installation: team, kind: "shared" }),
      { mode: 0o600 },
    );
  }

  async function backfillC123(
    options: Omit<SlackHarnessOptions, "workspace" | "channels">,
    history: SlackWebApi["conversations"]["history"],
    expectedEntries: number,
  ): Promise<Array<Record<string, unknown>>> {
    const auth = { team_id: TEAM_ID, ...options.auth, user_id: options.auth?.user_id ?? "B123" };
    prepareBackfilledChannel(auth.team_id);
    const harness = createSlackHarness({ ...options, auth, workspace, channels: [c123] });
    vi.mocked(harness.web.conversations.history).mockImplementation(history);
    const now = vi.spyOn(Date, "now").mockReturnValue(0);
    try {
      await harness.bot.start();
    } finally {
      now.mockRestore();
    }
    await vi.waitFor(() => expect(harness.web.conversations.history).toHaveBeenCalled());
    await vi.waitFor(() => expect(readLogEntries(workspace, "C123")).toHaveLength(expectedEntries));
    await new Promise((resolve) => setTimeout(resolve, 20));
    await harness.bot.stop();
    return readLogEntries(workspace, "C123");
  }

  test("startup history intersects the installed listing and registry and cannot claim commands", async () => {
    const handler = makeHandler();
    const installed = ["listed", "foreign", "unbound"];
    for (const [channel, team] of [
      ["listed", TEAM_ID],
      ["foreign", "other"],
      ["unlisted", TEAM_ID],
      ["unbound", ""],
    ] as const) {
      const office = workspace.office(createOfficeAddress("slack", channel));
      office.ensure();
      writeFileSync(office.logPath, "", { mode: 0o600 });
      if (!team) continue;
      const registry = join(workspace.stateDir, "office-installations");
      mkdirSync(registry, { recursive: true, mode: 0o700 });
      writeFileSync(
        join(registry, office.key),
        JSON.stringify({ office: office.address, kind: "shared", installation: team }),
        { mode: 0o600 },
      );
    }
    const registry = officeInstallations(workspace, installSessionStorage);
    const capabilities: string[][] = [];
    const { bot, web } = createSlackHarness({
      handler,
      workspace,
      channels: installed.map((id) => ({ id, name: id, is_member: true })),
      installHistory(source) {
        const bind = registry.installHistory(source);
        return async function* () {
          for await (const handle of bind()) {
            capabilities.push(Object.keys(handle));
            yield handle;
          }
        };
      },
    });
    vi.mocked(web.conversations.history).mockResolvedValue({
      ok: true,
      messages: [
        { user: "U1", text: "<@B123> /pi-auto-reply on", ts: `${Math.floor(Date.now() / 1000)}.1` },
      ],
    });
    const done = vi.spyOn(log, "logBackfillComplete");
    try {
      await bot.start();
      await vi.waitFor(() => expect(done).toHaveBeenCalled(), { timeout: 4000 });
      expect(
        vi.mocked(web.conversations.history).mock.calls.map(([query]) => query.channel),
      ).toEqual(["listed"]);
      expect(readLogEntries(workspace, "listed")).toMatchObject([{ text: "/pi-auto-reply on" }]);
      expect(capabilities).toEqual([["appendFetched"]]);
      expect(handler.handleEvent).not.toHaveBeenCalled();
      expect(
        existsSync(
          join(workspace.office(createOfficeAddress("slack", "listed")).stateDir, "receipts.jsonl"),
        ),
      ).toBe(false);
    } finally {
      done.mockRestore();
      await bot.stop();
    }
  });

  test("backfill admits human and external-bot messages by the live rules, and mikan's own by user", async () => {
    const messages = [
      { user: "U_SELF", subtype: "message_changed" },
      { bot_id: "B_SELF", text: "own bot identity" },
      { user: "U1", blocks: [{}] },
      { user: "U1", text: "human" },
      { bot_id: "B_OTHER", blocks: [{}] },
      { subtype: "bot_message", attachments: [{}] },
      { bot_id: "B_OTHER", subtype: "message_changed", text: "unsupported" },
      { user: "U1", subtype: "message_changed", text: "unsupported" },
      { user: "U1", files: [] },
      { text: "no author" },
    ].map((message, index) => Object.assign(message, { ts: `1000.${index}` }));

    const entries = await backfillC123(
      { handler: makeHandler(), auth: { user_id: "U_SELF", bot_id: "B_SELF" } },
      async () => ({ ok: true, messages }),
      5,
    );

    expect(entries.map((entry) => [entry.ts, entry.user])).toEqual([
      ["1000.5", "external-bot"],
      ["1000.4", "bot:B_OTHER"],
      ["1000.3", "U1"],
      ["1000.2", "U1"],
      ["1000.0", "bot"],
    ]);
  });

  test("backfill undoes Slack's HTML escaping for human and external-bot messages", async () => {
    const entries = await backfillC123(
      { handler: makeHandler() },
      async () => ({
        ok: true,
        messages: [
          { user: "U1", text: "x &lt; y &amp;&amp; y &gt; z", ts: "1000.1" },
          { bot_id: "B_OTHER", text: "deploy &amp; notify", ts: "1000.0" },
        ],
      }),
      2,
    );

    expect(entries.map((entry) => entry.text).toSorted()).toEqual([
      "deploy & notify",
      "x < y && y > z",
    ]);
  });

  test("backfill records a thread parent as a top-level message", async () => {
    const entries = await backfillC123(
      { handler: makeHandler() },
      async () => ({
        ok: true,
        messages: [
          { user: "U1", text: "parent", ts: "1000.0001", thread_ts: "1000.0001", reply_count: 3 },
        ],
      }),
      1,
    );
    expect(entries.map((entry) => [entry.text, entry.threadTs])).toEqual([["parent", undefined]]);
  });

  test("backfill preserves threadTs for thread replies", async () => {
    const entries = await backfillC123(
      {
        handler: makeHandler(),
        members: [{ id: "U123", name: "alice", real_name: "Alice" }],
      },
      async () => ({
        ok: true,
        messages: [
          {
            user: "U123",
            text: "reply in thread",
            ts: "1000.0002",
            thread_ts: "1000.0001",
          },
        ],
        response_metadata: {},
      }),
      1,
    );

    expect(entries).toHaveLength(1);
    const logContent = readFileSync(
      join(
        workingDir,
        "conversations",
        officeKey(createOfficeAddress("slack", "C123")),
        "log.jsonl",
      ),
      "utf-8",
    );
    expect(logContent).toContain('"threadTs":"1000.0001"');
  });

  test("backfill logs external app bot messages", async () => {
    const entries = await backfillC123(
      { handler: makeHandler(), auth: { user_id: "U_MIKAN", bot_id: "B_MIKAN" } },
      async () => ({
        ok: true,
        messages: [
          {
            bot_id: "B_SENTRY",
            app_id: "A_SENTRY",
            username: "Sentry",
            subtype: "bot_message",
            text: "[pi-agent] Test Issue",
            blocks: sdkHistoryBlocks([
              {
                type: "section",
                text: { type: "mrkdwn", text: "*Test Issue*\npoll(.../sentry/scripts/views.js)" },
              },
              {
                type: "section",
                fields: [
                  { type: "mrkdwn", text: "*State:* New" },
                  { type: "mrkdwn", text: "*Short ID:* PI-AGENT-A" },
                ],
              },
            ]),
            ts: "1000.0002",
          },
        ],
        response_metadata: {},
      }),
      1,
    );

    expect(entries).toHaveLength(1);
    const logContent = readFileSync(
      join(
        workingDir,
        "conversations",
        officeKey(createOfficeAddress("slack", "C123")),
        "log.jsonl",
      ),
      "utf-8",
    );
    expect(logContent).toContain('"userName":"Sentry"');
    expect(logContent).toContain("[pi-agent] Test Issue");
    expect(logContent).toContain("poll(.../sentry/scripts/views.js)");
    expect(logContent).toContain("PI-AGENT-A");
    expect(logContent).toContain('"botId":"B_SENTRY"');
  });

  test("backfill preserves mentions of other users while stripping mikan", async () => {
    const entries = await backfillC123(
      {
        handler: makeHandler(),
        members: [{ id: "U123", name: "alice", real_name: "Alice" }],
      },
      async () => ({
        ok: true,
        messages: [
          {
            user: "U123",
            text: "<@B123> ask <@U999> about this",
            ts: "1000.0002",
          },
        ],
        response_metadata: {},
      }),
      1,
    );

    expect(entries).toHaveLength(1);
    const logContent = readFileSync(
      join(
        workingDir,
        "conversations",
        officeKey(createOfficeAddress("slack", "C123")),
        "log.jsonl",
      ),
      "utf-8",
    );
    expect(logContent).toContain('"text":"ask <@U999> about this"');
  });

  test("a first message from a channel mikan did not just join reads no history", async () => {
    const handler = makeHandler();
    const harness = await startSlackHarness({ handler, workspace });

    await harness.socket.deliver("message", {
      event: {
        channel_type: "channel",
        text: "<@B123> what did we decide?",
        channel: "C123",
        user: "U1",
        ts: "1001.0000",
      },
      ack: makeAck(),
    });

    await vi.waitFor(() => expect(handler.handleEvent).toHaveBeenCalledTimes(1));
    expect(harness.web.conversations.history).not.toHaveBeenCalled();
    expect(readLogEntries(workspace, "C123").map((entry) => entry.text)).toEqual([
      "what did we decide?",
    ]);
  });

  test.each([
    "other-team",
    "other-bot",
    "not-member",
    "wrong-channel",
    "unknown-channel",
    "foreign-binding",
  ])("join history denies %s before fetching or writing", async (reason) => {
    const { socket, web, bot } = await startSlackHarness({ handler: makeHandler(), workspace });
    const office = workspace.office(createOfficeAddress("slack", "C123"));
    if (reason === "foreign-binding")
      writeFileSync(
        join(workspace.stateDir, "office-installations", office.key),
        JSON.stringify({ office: office.address, installation: "other", kind: "shared" }),
        { mode: 0o600 },
      );
    vi.mocked(web.conversations.info).mockResolvedValue({
      ok: reason !== "unknown-channel",
      channel: {
        id: reason === "wrong-channel" ? "C456" : "C123",
        context_team_id: TEAM_ID,
        is_member: reason !== "not-member",
      },
    });
    await socket.deliver("message", {
      body: { team_id: reason === "other-team" ? "other" : TEAM_ID },
      event: {
        subtype: "channel_join",
        user: reason === "other-bot" ? "other" : "B123",
        channel: "C123",
        ts: "1001.0000",
      },
      ack: makeAck(),
    });
    expect(web.conversations.history).not.toHaveBeenCalled();
    expect(existsSync(office.logPath)).toBe(false);
    await bot.stop();
  });

  test("mikan joining a channel also records the replies of earlier threads", async () => {
    const handler = makeHandler();
    const harness = await startSlackHarness({
      handler,
      workspace,
      auth: { user_id: "B123", team_id: TEAM_ID },
    });
    vi.mocked(harness.web.conversations.info).mockResolvedValue({
      ok: true,
      channel: { id: "C123", context_team_id: TEAM_ID, is_member: true },
    });
    vi.mocked(harness.web.conversations.history).mockResolvedValue({
      ok: true,
      messages: [
        { user: "U1", text: "plain earlier", ts: "1000.0002" },
        {
          user: "U1",
          text: "thread parent",
          ts: "1000.0001",
          thread_ts: "1000.0001",
          reply_count: 2,
        },
      ],
    });
    vi.mocked(harness.web.conversations.replies).mockResolvedValue({
      ok: true,
      messages: [
        { user: "U1", text: "thread parent", ts: "1000.0001", thread_ts: "1000.0001" },
        { user: "U2", text: "first reply", ts: "1000.0003", thread_ts: "1000.0001" },
        { user: "U3", text: "second reply", ts: "1000.0004", thread_ts: "1000.0001" },
      ],
    });

    await harness.socket.deliver("message", {
      event: { subtype: "channel_join", user: "B123", channel: "C123", ts: "1001.0000" },
      ack: makeAck(),
    });

    await vi.waitFor(() =>
      expect(
        readLogEntries(workspace, "C123")
          .map((entry) => [entry.text, entry.threadTs])
          .toSorted(),
      ).toEqual([
        ["first reply", "1000.0001"],
        ["plain earlier", undefined],
        ["second reply", "1000.0001"],
        ["thread parent", undefined],
      ]),
    );
    expect(harness.web.conversations.replies).toHaveBeenCalledTimes(1);
    expect(harness.web.conversations.replies).toHaveBeenCalledWith(
      expect.objectContaining({ channel: "C123", ts: "1000.0001" }),
    );
  });

  test("mikan joining a channel records the channel's earlier messages once", async () => {
    const handler = makeHandler();
    const harness = await startSlackHarness({
      handler,
      workspace,
      auth: { user_id: "B123", team_id: TEAM_ID },
    });
    vi.mocked(harness.web.conversations.info).mockResolvedValue({
      ok: true,
      channel: { id: "C123", context_team_id: TEAM_ID, is_member: true },
    });
    vi.mocked(harness.web.conversations.history).mockResolvedValue({
      ok: true,
      messages: [{ user: "U1", text: "before the invite", ts: "1000.0001" }],
    });

    await Promise.all([
      harness.socket.deliver("message", {
        event: {
          subtype: "channel_join",
          user: "B123",
          text: "<@B123> has joined the channel",
          channel: "C123",
          ts: "1001.0000",
        },
        ack: makeAck(),
      }),
      harness.socket.deliver("message", {
        event: {
          text: "welcome",
          channel: "C123",
          user: "U1",
          ts: "1001.0001",
          channel_type: "channel",
        },
        ack: makeAck(),
      }),
    ]);

    await vi.waitFor(() =>
      expect(readLogEntries(workspace, "C123").map((entry) => entry.text)).toEqual([
        "before the invite",
        "welcome",
      ]),
    );
    expect(harness.web.conversations.history).toHaveBeenCalledTimes(1);
    expect(harness.web.conversations.history).toHaveBeenCalledWith(
      expect.objectContaining({ channel: "C123", latest: "1001.0000" }),
    );
  });

  test("a reply delivered live just before the join does not hide earlier messages from the join read", async () => {
    const office = workspace.office(createOfficeAddress("slack", "C123"));
    office.ensure();
    writeFileSync(
      office.logPath,
      `${JSON.stringify({ ts: "1000.0003", threadTs: "1000.0001", user: "U1", text: "reply delivered live" })}\n`,
    );
    const handler = makeHandler();
    const harness = await startSlackHarness({
      handler,
      workspace,
      auth: { user_id: "B123", team_id: TEAM_ID },
    });
    vi.mocked(harness.web.conversations.info).mockResolvedValue({
      ok: true,
      channel: { id: "C123", context_team_id: TEAM_ID, is_member: true },
    });
    const channel = [
      { user: "U1", text: "the parent", ts: "1000.0001", thread_ts: "1000.0001", reply_count: 1 },
      { user: "U1", text: "another earlier", ts: "1000.0002" },
    ];
    vi.mocked(harness.web.conversations.history).mockImplementation(async (args) => ({
      ok: true,
      messages: channel
        .filter((message) => !args?.oldest || Number(message.ts) > Number(args.oldest))
        .toReversed(),
    }));

    await harness.socket.deliver("message", {
      event: { subtype: "channel_join", user: "B123", channel: "C123", ts: "1001.0000" },
      ack: makeAck(),
    });

    await vi.waitFor(() =>
      expect(readLogEntries(workspace, "C123").map((entry) => entry.text)).toEqual(
        expect.arrayContaining(["the parent", "another earlier", "reply delivered live"]),
      ),
    );
    expect(readLogEntries(workspace, "C123")).toHaveLength(3);
  });
});

describe("SlackMessagingBot attachments", () => {
  let workingDir: string;
  let workspace: Workspace;

  beforeEach(() => {
    workingDir = mkdtempSync(join(tmpdir(), "mikan-slack-attachments-"));
    createGlobalSettingsFile(settingsStore(workingDir));
    workspace = createWorkspace({ root: workingDir, stateDir: workingDir });
  });

  afterEach(() => {
    if (existsSync(workingDir)) rmSync(workingDir, { recursive: true, force: true });
  });

  test.each(["before download", "before runner acceptance"])(
    "reopening Slack intake %s reconciles only the original attachment receipt",
    async (phase) => {
      const handler = makeHandler(),
        paused = deferred(),
        release = deferred();
      const fetch = vi.fn(async () => new Response("clip"));
      let journal = replayProbe(workingDir, handler);
      cleanup(() => journal.close());
      vi.mocked(handler.handleEvent).mockImplementationOnce(async () => {
        paused.resolve();
        await release.promise;
      });
      const { socket, bot } = await startSlackHarness({
        handler,
        workspace,
        fetch,
        connectLive: (source) => source.install(async () => {}),
        connectPublic: ({ lookup }) =>
          journal.connectPublic({
            lookup: (actual) => {
              const facts = lookup(actual);
              if (!facts || phase !== "before download" || facts.nativeId !== "1001.0001")
                return facts;
              return {
                ...facts,
                materialize: async () => {
                  paused.resolve();
                  await release.promise;
                  return undefined;
                },
              };
            },
          }),
      });
      const deliver = (transport: FakeSlackSocket, ts: string) =>
        transport.deliver("message", {
          ack: makeAck(),
          event: {
            type: "message",
            channel_type: "channel",
            channel: "C123",
            user: "U123",
            text: "<@B123> read",
            ts,
            thread_ts: "1000.0001",
            files: [{ name: "clip.mov", url_private: "https://files.slack.com/clip.mov" }],
          },
        });
      const pending = deliver(socket, "1001.0001");
      let next!: SlackHarness;
      await paused.promise;
      try {
        expect(fetch).toHaveBeenCalledTimes(phase === "before download" ? 0 : 1);
        journal.close();
        journal = replayProbe(workingDir, handler);
        const recover = (installation: string) =>
          startSlackHarness({
            handler,
            workspace,
            fetch,
            auth: { user_id: "B123", team_id: installation },
            connectPublic: journal.connectPublic,
            connectLive: async (source) => {
              source.install(async () => {});
              const outbox = journal.connectOutbox(source.recovery);
              await outbox.retry();
              await outbox.retry();
            },
          });
        const replacement = await recover("replacement");
        expect(replacement.web.chat.postMessage).not.toHaveBeenCalled();
        await replacement.bot.stop();
        next = await recover(TEAM_ID);
        expect(next.web.chat.postMessage).toHaveBeenCalledExactlyOnceWith({
          channel: "C123",
          thread_ts: "1000.0001",
          text: expect.stringContaining(
            phase === "before download" ? "I didn't start work" : "Do not repeat",
          ),
        });
      } finally {
        release.resolve();
        await pending;
        await bot.stop();
      }
      await deliver(next.socket, "1001.0001");
      await deliver(next.socket, "1001.0002");
      await vi.waitFor(() =>
        expect(vi.mocked(handler.handleEvent).mock.calls.map(([e]) => e.ts)).toEqual(
          phase === "before download" ? ["1001.0002"] : ["1001.0001", "1001.0002"],
        ),
      );
      expect(fetch).toHaveBeenCalledTimes(phase === "before download" ? 1 : 2);
      await next.bot.stop();
    },
  );

  test("waits for attachment downloads before invoking the agent", async () => {
    const handler = makeHandler();
    const download = deferred<Response>();
    const fetch = vi.fn<typeof globalThis.fetch>(() => download.promise);
    const { socket } = await startSlackHarness({ handler, workspace, fetch });

    const ack = makeAck();
    const delivery = socket.deliver("message", {
      event: {
        text: "<@B123> 看這個檔案",
        channel: "C123",
        user: "U123",
        ts: "1001.0001",
        files: [{ name: "clip.mov", url_private: "https://files.slack.com/clip.mov" }],
      },
      ack,
    });

    expect(ack).toHaveBeenCalled();
    await vi.waitFor(() =>
      expect(fetch).toHaveBeenCalledWith("https://files.slack.com/clip.mov", {
        headers: { Authorization: "Bearer xoxb-test" },
      }),
    );
    await Promise.resolve();
    expect(handler.handleEvent).not.toHaveBeenCalled();

    download.resolve(new Response("clip"));
    await delivery;

    await vi.waitFor(() => expect(handler.handleEvent).toHaveBeenCalledTimes(1));
    const files = vi.mocked(handler.handleEvent).mock.calls[0]?.[0].attachments;
    expect(files).toEqual([
      { name: "clip.mov", workspaceFile: expect.stringMatching(/^attachment-[\w-]+-clip\.mov$/) },
    ]);
    expect(readFileSync(join(workingDir, C123_OFFICE, files![0]!.workspaceFile), "utf-8")).toBe(
      "clip",
    );
  });

  test("an owner action can reply only through the active Slack installation", async () => {
    let reply!: NativeDelivery["reply"];
    let hint!: (text: string) => Promise<void>;
    const { bot, socket, web } = await startSlackHarness({
      handler: makeHandler(),
      workspace,
      connectLive(source) {
        source.install(async (actual) => {
          const delivery = source.delivery(actual)!;
          reply = delivery.reply;
          hint = delivery.ephemeral!;
        });
      },
    });
    await socket.deliver("block_actions", {
      ack: makeAck(),
      body: {
        type: "block_actions",
        team: { id: TEAM_ID },
        channel: { id: "D123" },
        user: { id: "U123" },
        message: { ts: "100.000001" },
        container: { channel_id: "D123", message_ts: "100.000001" },
        actions: [
          {
            type: "button",
            action_id: "mikan:approve",
            action_ts: "101.000001",
            value: "a".repeat(32),
          },
        ],
      },
    });
    await reply("**confirmed**");
    await bot.stop();
    await expect(reply("late")).rejects.toThrow(/retired/);
    const refused = vi.fn();
    await reply("late", undefined, refused);
    expect(refused).toHaveBeenCalledOnce();
    await hint("late hint");
    expect(web.chat.postEphemeral).not.toHaveBeenCalled();
    expect(web.chat.postMessage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ channel: "D123", blocks: expect.any(Array) }),
    );
  });

  test("a retired Slack installation cannot deliver a channel setup notice", async () => {
    let send!: () => Promise<void>;
    const { bot, web } = await startSlackHarness({
      handler: makeHandler(),
      workspace,
      connectLive(source) {
        send = () => source.recovery!.deliverSharedFailure!("C123", null, "1001.0001", "notice");
      },
    });
    await bot.stop();
    await expect(send()).rejects.toThrow(/retired/);
    expect(web.chat.postMessage).not.toHaveBeenCalled();
  });

  test("incomplete channel files notify the original thread without starting a turn", async ({
    onTestFinished,
  }) => {
    const handler = makeHandler();
    const probe = replayProbe(workingDir, handler);
    onTestFinished(probe.close);
    const { socket, web } = await startSlackHarness({
      handler,
      workspace,
      connectPublic: probe.connectPublic,
      fetch: async () => new Response("ok"),
    });
    for (const [ts, partial] of [
      ["1001.0002", true],
      ["1001.0003", false],
    ] as const) {
      await socket.deliver("message", {
        ack: makeAck(),
        event: {
          channel_type: "channel",
          channel: "C123",
          user: "U123",
          text: "<@B123> read",
          ts,
          thread_ts: "1000.0001",
          files: [
            ...(partial ? [{ name: "good", url_private: "https://files.slack.com/good" }] : []),
            { name: "missing" },
          ],
        },
      });
      await vi.waitFor(() => expect(web.chat.postMessage).toHaveBeenCalledTimes(partial ? 1 : 2));
      expect(vi.mocked(web.chat.postMessage).mock.calls.at(-1)?.[0]).toMatchObject({
        channel: "C123",
        thread_ts: "1000.0001",
        text: "I didn't start work on one message with attachments. Some files may already be in the workspace. Other messages are handled separately.",
      });
      expect(handler.handleEvent).not.toHaveBeenCalled();
    }
  });

  test("never sends the bot token to a host outside Slack", async () => {
    const handler = makeHandler();
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response("clip"));
    const { socket } = await startSlackHarness({ handler, workspace, fetch });

    await socket.deliver("message", {
      event: {
        text: "<@B123> 看這個檔案",
        channel: "C123",
        user: "U123",
        ts: "1001.0002",
        channel_type: "channel",
        files: [{ name: "clip.mov", url_private: "https://files.slack.com.evil.test/clip.mov" }],
      },
      ack: makeAck(),
    });

    await vi.waitFor(() => expect(readLogEntries(workspace, "C123").length).toBeGreaterThan(0));
    expect(fetch).not.toHaveBeenCalled();
    expect(existsSync(join(workingDir, C123_OFFICE, "attachments", "1001000_clip.mov"))).toBe(
      false,
    );
  });

  test("does not retry a download over the attachment size limit", async () => {
    const handler = makeHandler();
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () =>
        new Response("x", { headers: { "content-length": String(MAX_ATTACHMENT_BYTES + 1) } }),
    );
    const { socket } = await startSlackHarness({ handler, workspace, fetch });

    await socket.deliver("message", {
      event: {
        text: "<@B123> 看這個檔案",
        channel: "C123",
        user: "U123",
        ts: "1001.0003",
        channel_type: "channel",
        files: [{ name: "huge.mov", url_private: "https://files.slack.com/huge.mov" }],
      },
      ack: makeAck(),
    });

    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    expect(readLogEntries(workspace, "C123")).toHaveLength(1);
    expect(existsSync(join(workingDir, C123_OFFICE, "attachments", "1001000_huge.mov"))).toBe(
      false,
    );
  });
});

describe("italicizeLines", () => {
  test("italicizes each non-empty line, because Slack emphasis does not span newlines", () => {
    expect(italicizeLines("Stopped: over budget\n\n• Query (bash): 2m 8s")).toBe(
      "_Stopped: over budget_\n\n_• Query (bash): 2m 8s_",
    );
  });
});

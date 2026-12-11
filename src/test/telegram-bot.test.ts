import { replayProbe } from "./native-replay-probe.js";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  CallbackQuery,
  Chat,
  Document,
  InlineKeyboardMarkup,
  Message,
  PhotoSize,
  User,
  BotFullInfo,
} from "grammy/types";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ConversationEvent, MessagingEventHandler } from "../runtime/types.js";
import type { OfficeAddress } from "../office/types.js";
import { createOfficeAddress, createWorkspace, officeKey } from "../office/index.js";
import { createConversationEvent } from "../runtime/conversation-input.js";
import type { Workspace } from "../office/types.js";
import { conversationIdOf } from "../sessions/session-key.js";

import { receiptProbe } from "./native-receipt-probe.js";
import { TelegramMessagingBot } from "../adapters/telegram/bot.js";
import { createTelegramAdapters } from "../adapters/telegram/context.js";
import {
  suggestedReplyKeyboard,
  tappedSuggestedReplyOf,
} from "../adapters/telegram/suggested-replies.js";
import type { TelegramClient, TelegramUpdateHandler } from "../adapters/telegram/types.js";

const officeOf = (sessionKey: string) =>
  createOfficeAddress("telegram", conversationIdOf(sessionKey));

function makePhotoSize(fileId: string): PhotoSize {
  return { file_id: fileId, file_unique_id: `unique-${fileId}`, width: 100, height: 100 };
}

function makeDocument(fileId: string, fileName: string): Document {
  return { file_id: fileId, file_unique_id: `unique-${fileId}`, file_name: fileName };
}

function makeAttachmentMessage(
  fields: Pick<Message, "message_id" | "photo" | "document">,
): Message {
  return {
    date: Math.floor(Date.now() / 1000),
    chat: { id: 123, type: "private", first_name: "Alice" },
    ...fields,
  };
}

function requireFirstLine(lines: string[]): string {
  const line = lines[0];
  if (line === undefined) throw new Error("expected at least one log line");
  return line;
}

function makeHandler(): MessagingEventHandler {
  return {
    isRunning: vi.fn().mockReturnValue(false),
    getRunningSessions: vi.fn().mockReturnValue([]),
    handleEvent: vi.fn(),
    handleStop: vi.fn(),
    forceStop: vi.fn(),
    handleNewCommand: vi.fn(),
  };
}

function makeHandlerWithRunningKeys(runningKeys: string[]): MessagingEventHandler {
  const running = new Set(runningKeys);
  return {
    isRunning: vi.fn((_address: OfficeAddress, key: string) => running.has(key)),
    getRunningSessions: vi.fn().mockReturnValue(
      runningKeys.map((sessionKey) => ({
        address: officeOf(sessionKey),
        sessionKey,
        startedAt: Date.now(),
      })),
    ),
    handleEvent: vi.fn(),
    handleStop: vi.fn(),
    forceStop: vi.fn(),
    handleNewCommand: vi.fn(),
  };
}

type TelegramApi = TelegramClient["api"];

const unexpectedApiCall = async (): Promise<never> => {
  throw new Error("unexpected Telegram API call");
};

const BOT_USER: BotFullInfo = {
  id: 99,
  is_bot: true,
  first_name: "Mikan",
  username: "mikan_bot",
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_guest_queries: false,
  supports_inline_queries: false,
  needs_inline_query_location: false,
  can_connect_to_business: false,
  has_main_web_app: false,
  has_topics_enabled: false,
  allows_users_to_create_topics: false,
  has_topic_sidebar: false,
  can_manage_bots: false,
  supports_join_request_queries: false,
};

class FakeTelegramClient implements TelegramClient {
  readonly api: TelegramApi;
  private readonly commands = new Map<string, TelegramUpdateHandler>();
  private messageHandler: TelegramUpdateHandler | undefined;
  private callbackQueryHandler: TelegramUpdateHandler | undefined;

  constructor(api: Partial<TelegramApi> = {}) {
    this.api = {
      getMe: async () => BOT_USER,
      setMyCommands: async () => true,
      setMessageReaction: unexpectedApiCall,
      editMessageText: unexpectedApiCall,
      editMessageReplyMarkup: unexpectedApiCall,
      answerCallbackQuery: unexpectedApiCall,
      sendRichMessage: unexpectedApiCall,
      sendMessage: unexpectedApiCall,
      deleteMessage: unexpectedApiCall,
      sendChatAction: unexpectedApiCall,
      sendDocument: unexpectedApiCall,
      getFile: unexpectedApiCall,
      ...api,
    };
  }

  catch(): void {}

  async start(): Promise<void> {}

  async stop(): Promise<void> {}

  command(command: string, handler: TelegramUpdateHandler): void {
    this.commands.set(command, handler);
  }

  on(filter: "message" | "callback_query:data", handler: TelegramUpdateHandler): void {
    if (filter === "message") this.messageHandler = handler;
    else this.callbackQueryHandler = handler;
  }

  deliverCallbackQuery(callbackQuery: CallbackQuery): Promise<void> {
    if (!this.callbackQueryHandler) throw new Error("callback query handler not installed");
    return this.callbackQueryHandler({ message: undefined, callbackQuery });
  }

  deliverCommand(command: string, message: Message | undefined): Promise<void> {
    const handler = this.commands.get(command);
    if (!handler) throw new Error(`${command} handler not installed`);
    return handler({ message, callbackQuery: undefined });
  }

  deliverMessage(message: Message | undefined, update_id?: number): Promise<void> {
    if (!this.messageHandler) throw new Error("message handler not installed");
    const ctx = {
      message,
      callbackQuery: undefined,
      update: update_id === undefined ? undefined : { update_id },
    };
    return this.messageHandler(ctx);
  }
}

interface StartedTelegramBot {
  bot: TelegramMessagingBot;
  client: FakeTelegramClient;
}

async function startBot(
  handler: MessagingEventHandler,
  workspace: Workspace,
  api: Partial<TelegramApi> = {},
): Promise<StartedTelegramBot> {
  const client = new FakeTelegramClient(api);
  const bot = new TelegramMessagingBot(handler, { token: "T", workspace, client });
  await bot.start();
  return { bot, client };
}

function privateChat(id: number): Chat.PrivateChat {
  return { id, type: "private", first_name: "Alice" };
}

function groupChat(id: number): Chat.GroupChat {
  return { id, type: "group", title: "Team" };
}

function makeMessage(overrides: Partial<Message> = {}): Message {
  return {
    message_id: 100,
    date: Math.floor(Date.now() / 1000) + 10,
    chat: privateChat(123),
    from: { id: 42, is_bot: false, username: "alice", first_name: "Alice" },
    text: "hello",
    ...overrides,
  };
}

function replyTo(messageId: number, from?: User): Message & { reply_to_message: undefined } {
  return {
    message_id: messageId,
    date: Math.floor(Date.now() / 1000),
    chat: privateChat(123),
    from,
    reply_to_message: undefined,
  };
}

function handledEvent(handler: MessagingEventHandler, index = 0): ConversationEvent {
  const call = vi.mocked(handler.handleEvent).mock.calls[index];
  if (!call) throw new Error(`handleEvent call ${index} missing`);
  return call[0];
}

function officeLogPath(workingDir: string, sessionKey: string): string {
  return join(workingDir, officeKey(officeOf(sessionKey)), "log.jsonl");
}

describe("TelegramMessagingBot verified intake", () => {
  let workingDir: string;

  beforeEach(() => {
    workingDir = join(tmpdir(), `mikan-telegram-verified-${Date.now()}`);
    mkdirSync(workingDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(workingDir, { recursive: true, force: true });
  });

  async function admitted(message: Message) {
    const handler = makeHandler();
    const probe = receiptProbe(workingDir);
    const client = new FakeTelegramClient({});
    const bot = new TelegramMessagingBot(handler, {
      token: "T",
      workspace: createWorkspace({ root: workingDir, stateDir: workingDir }),
      client,
      connectLive: probe.connect,
    });
    await bot.start();
    await client.deliverMessage(message);
    await bot.stop();
    return probe.commits.length === 1;
  }

  test("the sender's own private chat is an admitted personal cause", async () => {
    expect(await admitted(makeMessage({ chat: privateChat(42) }))).toBe(true);
  });

  test("a private chat that is not the sender's own is not personal", async () => {
    expect(await admitted(makeMessage({ chat: privateChat(123) }))).toBe(false);
  });

  test("a group message is admitted but not personal", async () => {
    expect(
      await admitted(makeMessage({ chat: groupChat(999), message_id: 51, text: "@mikan_bot hi" })),
    ).toBe(false);
  });
});

describe("TelegramMessagingBot /new routing", () => {
  let workingDir: string;
  let workspace: Workspace;

  beforeEach(() => {
    workingDir = join(tmpdir(), `mikan-telegram-new-${Date.now()}`);
    mkdirSync(workingDir, { recursive: true });
    workspace = createWorkspace({ root: workingDir, stateDir: join(workingDir, "state") });
  });

  afterEach(() => {
    if (existsSync(workingDir)) rmSync(workingDir, { recursive: true, force: true });
  });

  test.each([
    ["private", privateChat(123), "direct"],
    ["group", groupChat(123), "shared"],
  ])("routes %s /new through the command DM gate", async (_chatType, chat, conversationKind) => {
    const handler = makeHandler();
    const { bot, client } = await startBot(handler, workspace);

    await client.deliverCommand("new", makeMessage({ chat, text: "/new" }));

    expect(handler.handleNewCommand).not.toHaveBeenCalled();
    expect(handler.handleEvent).toHaveBeenCalledWith(
      expect.objectContaining({ conversationKind, text: "/new" }),
      bot,
      expect.any(Object),
    );
  });
});

describe("TelegramMessagingBot message context", () => {
  let workingDir: string;
  let workspace: Workspace;

  beforeEach(() => {
    workingDir = join(tmpdir(), `mikan-telegram-ctx-${Date.now()}`);
    mkdirSync(workingDir, { recursive: true });
    workspace = createWorkspace({ root: workingDir, stateDir: join(workingDir, "state") });
  });

  afterEach(() => {
    if (existsSync(workingDir)) rmSync(workingDir, { recursive: true, force: true });
  });

  test("native restart replay of a Telegram update", async () => {
    const handler = makeHandler();
    for (const update_id of [15, 15, undefined]) {
      const probe = replayProbe(workingDir, handler),
        client = new FakeTelegramClient({});
      const bot = new TelegramMessagingBot(handler, {
        workspace,
        client,
        token: "test",
        connectPublic: probe.connectPublic,
      });
      try {
        await bot.start();
        await client.deliverMessage(
          makeMessage({ message_id: update_id === undefined ? 101 : 100 }),
          update_id,
        );
      } finally {
        await bot.stop();
        probe.close();
      }
      expect(handler.handleEvent).toHaveBeenCalledTimes(1);
    }
  });
  test("ignores updates without a message", async () => {
    const handler = makeHandler();
    const { bot, client } = await startBot(handler, workspace);

    await client.deliverMessage(undefined);
    await client.deliverCommand("new", undefined);
    await bot.stop();

    expect(handler.handleEvent).not.toHaveBeenCalled();
    expect(existsSync(officeLogPath(workingDir, "123"))).toBe(false);
  });

  test("ignores messages sent before startup", async () => {
    const handler = makeHandler();
    const { bot, client } = await startBot(handler, workspace);

    await client.deliverMessage(makeMessage({ date: Math.floor(Date.now() / 1000) - 60 }));
    await bot.stop();

    expect(handler.handleEvent).not.toHaveBeenCalled();
    expect(existsSync(officeLogPath(workingDir, "123"))).toBe(false);
  });

  test("ignores bot messages", async () => {
    const handler = makeHandler();
    const { bot, client } = await startBot(handler, workspace);

    await client.deliverMessage(
      makeMessage({ from: { id: 1, is_bot: true, username: "bot", first_name: "Bot" } }),
    );
    await bot.stop();

    expect(handler.handleEvent).not.toHaveBeenCalled();
    expect(existsSync(officeLogPath(workingDir, "123"))).toBe(false);
  });

  test("private chat: sessionKey is just chatId (single session)", async () => {
    const handler = makeHandler();
    const { bot, client } = await startBot(handler, workspace);

    await client.deliverMessage(makeMessage({ message_id: 100 }));
    await client.deliverMessage(makeMessage({ message_id: 200 }));
    await bot.stop();

    expect(handledEvent(handler, 0).sessionKey).toBe("123");
    expect(handledEvent(handler, 1).sessionKey).toBe("123");
    expect(handledEvent(handler, 0).sessionKey).toBe(handledEvent(handler, 1).sessionKey);
  });

  test("group chat: sessionKey includes msgId (per-message session)", async () => {
    const handler = makeHandler();
    const { bot, client } = await startBot(handler, workspace);

    await client.deliverMessage(
      makeMessage({ chat: groupChat(999), message_id: 50, text: "@mikan_bot hello" }),
    );
    await bot.stop();

    expect(handledEvent(handler).sessionKey).toBe("999:50");
  });

  test("group chat: reply uses threadTs in sessionKey", async () => {
    const handler = makeHandler();
    const { bot, client } = await startBot(handler, workspace);

    await client.deliverMessage(
      makeMessage({
        chat: groupChat(999),
        message_id: 60,
        text: "@mikan_bot hello",
        reply_to_message: replyTo(50),
      }),
    );
    await bot.stop();

    expect(handledEvent(handler).sessionKey).toBe("999:50");
  });

  test("private chat reply still uses chatId as sessionKey", async () => {
    const handler = makeHandler();
    const { bot, client } = await startBot(handler, workspace);

    await client.deliverMessage(makeMessage({ reply_to_message: replyTo(50) }));
    await bot.stop();

    expect(handledEvent(handler).sessionKey).toBe("123");
    expect(handledEvent(handler).thread_ts).toBe("50");
  });
});

describe("TelegramMessagingBot stop handling", () => {
  let workingDir: string;
  let workspace: Workspace;

  beforeEach(() => {
    workingDir = join(tmpdir(), `mikan-telegram-stop-${Date.now()}`);
    mkdirSync(workingDir, { recursive: true });
    workspace = createWorkspace({ root: workingDir, stateDir: join(workingDir, "state") });
  });

  afterEach(() => {
    if (existsSync(workingDir)) rmSync(workingDir, { recursive: true, force: true });
  });

  test("bare stop in a group can stop the agent without an @mention", async () => {
    const handler = makeHandlerWithRunningKeys(["999:50"]);
    const getFile = vi.fn<TelegramApi["getFile"]>(unexpectedApiCall);
    const { bot, client } = await startBot(handler, workspace, { getFile });

    await client.deliverMessage(
      makeMessage({
        chat: groupChat(999),
        message_id: 70,
        text: "stop",
        document: makeDocument("stop-doc", "notes.txt"),
        reply_to_message: replyTo(60, {
          id: 99,
          is_bot: true,
          username: "mikan_bot",
          first_name: "Mikan",
        }),
      }),
    );

    expect(handler.handleStop).toHaveBeenCalledWith(officeOf("999"), "999:50", bot, "60");
    expect(getFile).not.toHaveBeenCalled();
  });
});

describe("TelegramMessagingBot message logging", () => {
  let workingDir: string;
  let workspace: Workspace;

  beforeEach(() => {
    workingDir = join(tmpdir(), `mikan-telegram-log-${Date.now()}`);
    mkdirSync(workingDir, { recursive: true });
    workspace = createWorkspace({ root: workingDir, stateDir: join(workingDir, "state") });
  });

  afterEach(() => {
    if (existsSync(workingDir)) rmSync(workingDir, { recursive: true, force: true });
  });

  test("logs threadTs for shared chat replies", async () => {
    const { client } = await startBot(makeHandler(), workspace);

    await client.deliverMessage(
      makeMessage({
        chat: groupChat(999),
        message_id: 60,
        text: "@mikan_bot hello",
        reply_to_message: replyTo(50),
      }),
    );

    const lines = readFileSync(officeLogPath(workingDir, "999"), "utf-8").trim().split("\n");
    const entry = JSON.parse(requireFirstLine(lines));
    expect(entry.threadTs).toBe("50");
    expect(entry.text).toBe("hello");
  });

  test("does not log threadTs for private chat replies", async () => {
    const { client } = await startBot(makeHandler(), workspace);

    await client.deliverMessage(
      makeMessage({
        message_id: 60,
        text: "hello",
        reply_to_message: replyTo(50),
      }),
    );

    const lines = readFileSync(officeLogPath(workingDir, "123"), "utf-8").trim().split("\n");
    const entry = JSON.parse(requireFirstLine(lines));
    expect(entry.threadTs).toBeUndefined();
  });
});

describe("TelegramMessagingBot startup", () => {
  let workingDir: string;
  let workspace: Workspace;

  beforeEach(() => {
    workingDir = join(tmpdir(), `mikan-telegram-start-${Date.now()}`);
    mkdirSync(workingDir, { recursive: true });
    workspace = createWorkspace({ root: workingDir, stateDir: join(workingDir, "state") });
  });

  afterEach(() => {
    if (existsSync(workingDir)) rmSync(workingDir, { recursive: true, force: true });
  });

  test("start registers required Telegram slash commands only", async () => {
    const setMyCommands = vi.fn<TelegramApi["setMyCommands"]>(async () => true);

    await startBot(makeHandler(), workspace, { setMyCommands });

    expect(setMyCommands).toHaveBeenCalledWith([
      { command: "login", description: "Store credentials in your private vault" },
      { command: "session", description: "Open the current session in the web viewer" },
      {
        command: "desktop",
        description: "Open this conversation's desktop to watch or use its sandbox",
      },
      { command: "model", description: "Switch this conversation's LLM model" },
      { command: "stop", description: "Stop ongoing conversation" },
      { command: "new", description: "Reset conversation history and start fresh" },
      { command: "compact", description: "Summarize older messages to free up context" },
      { command: "admin", description: "Open the admin portal" },
    ]);
  });

  test("reports polling that Telegram ends, such as a revoked token or a second poller", async () => {
    const client = new FakeTelegramClient();
    const failure = new Error("Call to 'getUpdates' failed! (409: Conflict)");
    client.start = () => Promise.reject(failure);
    const onPollingFailure = vi.fn();
    const bot = new TelegramMessagingBot(makeHandler(), {
      token: "T",
      workspace,
      client,
      onPollingFailure,
    });

    await bot.start();

    await vi.waitFor(() => expect(onPollingFailure).toHaveBeenCalledWith(failure));
  });

  test("does not report polling that ends because mikan is stopping", async () => {
    const client = new FakeTelegramClient();
    let endPolling!: (error: Error) => void;
    client.start = () =>
      new Promise<void>((_resolve, reject) => {
        endPolling = reject;
      });
    const onPollingFailure = vi.fn();
    const bot = new TelegramMessagingBot(makeHandler(), {
      token: "T",
      workspace,
      client,
      onPollingFailure,
    });
    await bot.start();

    await bot.stop();
    endPolling(new Error("Call to 'getUpdates' failed! (409: Conflict)"));
    await new Promise((resolve) => setImmediate(resolve));

    expect(onPollingFailure).not.toHaveBeenCalled();
  });
});

describe("TelegramMessagingBot attachments", () => {
  let workingDir: string;
  let workspace: Workspace;

  beforeEach(() => {
    workingDir = join(tmpdir(), `mikan-telegram-bot-${Date.now()}`);
    mkdirSync(workingDir, { recursive: true });
    workspace = createWorkspace({ root: workingDir, stateDir: join(workingDir, "state") });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (existsSync(workingDir)) rmSync(workingDir, { recursive: true, force: true });
  });

  test("processAttachments waits for downloads and returns completed metadata", async () => {
    const getFile = vi.fn<TelegramApi["getFile"]>(async (fileId) => ({
      file_id: fileId,
      file_unique_id: `unique-${fileId}`,
      file_path: `files/${fileId}`,
    }));
    const bot = new TelegramMessagingBot(makeHandler(), {
      token: "TEST_TOKEN",
      workspace,
      client: new FakeTelegramClient({ getFile }),
    });
    vi.spyOn(globalThis, "fetch").mockImplementation(
      async () => new Response(new Uint8Array([1, 2, 3, 4])),
    );

    const attachments = await bot.processAttachments(
      "123",
      makeAttachmentMessage({
        message_id: 42,
        photo: [makePhotoSize("small-photo"), makePhotoSize("large-photo")],
        document: makeDocument("doc-1", "report.pdf"),
      }),
    );

    expect(getFile).toHaveBeenCalledWith("large-photo");
    expect(getFile).toHaveBeenCalledWith("doc-1");
    expect(getFile).not.toHaveBeenCalledWith("small-photo");
    const key = officeKey(createOfficeAddress("telegram", "123"));
    expect(attachments).toEqual([
      {
        name: "photo_42.jpg",
        workspaceFile: expect.stringMatching(/^attachment-.*-photo_42\.jpg$/),
      },
      {
        name: "report.pdf",
        workspaceFile: expect.stringMatching(/^attachment-.*-report\.pdf$/),
      },
    ]);
    for (const attachment of attachments) {
      expect(existsSync(join(workingDir, key, attachment.workspaceFile))).toBe(true);
    }
  });

  test("attachment downloads go via the bot token and write the file", async () => {
    const getFile = vi.fn<TelegramApi["getFile"]>(async (fileId) => ({
      file_id: fileId,
      file_unique_id: `unique-${fileId}`,
      file_path: "photos/file_123.jpg",
    }));
    const bot = new TelegramMessagingBot(makeHandler(), {
      token: "TEST_TOKEN",
      workspace,
      client: new FakeTelegramClient({ getFile }),
    });
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => new Response(new Uint8Array([1, 2, 3, 4])));

    const [attachment] = await bot.processAttachments(
      "456",
      makeAttachmentMessage({ message_id: 7, document: makeDocument("file-id", "photo.jpg") }),
    );

    expect(getFile).toHaveBeenCalledWith("file-id");
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.telegram.org/file/botTEST_TOKEN/photos/file_123.jpg",
    );
    expect(attachment).toMatchObject({
      name: "photo.jpg",
      workspaceFile: expect.stringMatching(/^attachment-.*-photo\.jpg$/),
    });

    if (!attachment) throw new Error("expected one downloaded attachment");
    const savedFile = join(
      workingDir,
      officeKey(createOfficeAddress("telegram", "456")),
      attachment.workspaceFile,
    );
    expect(existsSync(savedFile)).toBe(true);
    expect(readFileSync(savedFile)).toEqual(Buffer.from([1, 2, 3, 4]));
  });
});

describe("TelegramMessagingBot scheduled events", () => {
  let workingDir: string;
  let workspace: Workspace;

  beforeEach(() => {
    workingDir = join(tmpdir(), `mikan-telegram-events-${Date.now()}`);
    mkdirSync(workingDir, { recursive: true });
    workspace = createWorkspace({ root: workingDir, stateDir: join(workingDir, "state") });
  });

  afterEach(() => {
    if (existsSync(workingDir)) rmSync(workingDir, { recursive: true, force: true });
  });

  test.each(["direct", "shared"] as const)(
    "each fire of a %s chat's event runs in its own new session",
    async (conversationKind) => {
      const handler = makeHandler();
      const { bot } = await startBot(handler, workspace);
      const fire = () =>
        bot.enqueueEvent(
          createConversationEvent({
            platform: "telegram",
            type: "mention",
            conversationId: "123",
            conversationKind,
            user: "EVENT",
            text: "daily task",
            ts: "event:periodic-1",
          }),
        );

      fire();
      await vi.waitFor(() => expect(handler.handleEvent).toHaveBeenCalledTimes(1));
      fire();
      await vi.waitFor(() => expect(handler.handleEvent).toHaveBeenCalledTimes(2));

      const keys = vi
        .mocked(handler.handleEvent)
        .mock.calls.map(([, , context]) => context.message.sessionKey);
      expect(keys[0]).not.toBe("123");
      expect(conversationIdOf(keys[0]!)).toBe("123");
      expect(keys[1]).not.toBe(keys[0]);
    },
  );
  test.each([
    { name: "a private chat", conversationId: "123", sessionKey: "123", thread: undefined },
    { name: "a group reply chain", conversationId: "-100", sessionKey: "-100:55", thread: "55" },
  ])("an event that names a session runs in that session: $name", async (target) => {
    const handler = makeHandler();
    const { bot } = await startBot(handler, workspace);

    expect(
      bot.enqueueEvent(
        createConversationEvent({
          platform: "telegram",
          type: "mention",
          conversationId: target.conversationId,
          conversationKind: target.thread ? "shared" : "direct",
          user: "U1",
          text: "[job a1b2c3d4 exited 0 after 3s] make",
          ts: "job:a1b2c3d4",
          thread_ts: target.thread,
          sessionKey: target.sessionKey,
        }),
      ),
    ).toBe(true);

    await vi.waitFor(() => expect(handler.handleEvent).toHaveBeenCalledTimes(1));
    const [event, , context] = vi.mocked(handler.handleEvent).mock.calls[0]!;
    expect(event.sessionKey).toBe(target.sessionKey);
    expect(context.message).toMatchObject({
      id: "job:a1b2c3d4",
      sessionKey: target.sessionKey,
      threadTs: target.thread,
    });
  });
});

function tapOn(chat: Chat, keyboard: InlineKeyboardMarkup, row: number, from: User): CallbackQuery {
  const button = keyboard.inline_keyboard[row]?.[0];
  if (!button || !("callback_data" in button)) throw new Error(`no button in row ${row}`);
  return {
    id: "cb-1",
    from,
    chat_instance: "1",
    data: button.callback_data,
    message: { message_id: 500, date: 1, chat, reply_markup: keyboard },
  };
}

describe("Telegram suggested replies", () => {
  let workingDir: string;
  let workspace: Workspace;

  beforeEach(() => {
    workingDir = join(tmpdir(), `mikan-telegram-suggestions-${Date.now()}`);
    mkdirSync(workingDir, { recursive: true });
    workspace = createWorkspace({ root: workingDir, stateDir: join(workingDir, "state") });
  });

  afterEach(() => {
    if (existsSync(workingDir)) rmSync(workingDir, { recursive: true, force: true });
  });

  const bob: User = { id: 8, is_bot: false, first_name: "Bob", username: "bob" };

  test("a keyboard has one row per suggestion and carries the session's thread", () => {
    expect(suggestedReplyKeyboard(["Make it shorter", "語氣正式一點"], "-100123:41")).toEqual({
      inline_keyboard: [
        [{ text: "Make it shorter", callback_data: "suggested_reply:1:41" }],
        [{ text: "語氣正式一點", callback_data: "suggested_reply:2:41" }],
      ],
    });
  });

  test("a suggestion longer than Telegram keeps in a button label is left out", () => {
    expect(suggestedReplyKeyboard(["長".repeat(129), "ok"], "123")).toEqual({
      inline_keyboard: [[{ text: "ok", callback_data: "suggested_reply:1:" }]],
    });
  });

  test("there is no keyboard when the session's thread does not fit in callback data", () => {
    const sessionKey = `-100123:event:weekly-report:${"0".repeat(36)}`;
    expect(suggestedReplyKeyboard(["Make it shorter"], sessionKey)).toBeUndefined();
  });

  test("a tap reads the line from the tapped button", () => {
    const keyboard = suggestedReplyKeyboard(["Make it shorter", "More formal"], "-100123:41")!;
    expect(tappedSuggestedReplyOf(tapOn(groupChat(-100123), keyboard, 1, bob))).toEqual({
      text: "More formal",
      sessionSuffix: "41",
    });
  });

  test("the final reply is sent with the keyboard and a reply without suggestions as before", async () => {
    const sendRichMessage = vi.fn().mockResolvedValue({ message_id: 500 });
    const handler = makeHandler();
    const { bot } = await startBot(handler, workspace, { sendRichMessage });
    const event = createConversationEvent({
      platform: "telegram",
      type: "message",
      conversationId: "123",
      conversationKind: "direct",
      ts: "41",
      sessionKey: "123",
      user: "7",
      text: "draft",
    });
    const { responder } = createTelegramAdapters(event as never, bot);

    await responder.replaceResponse("Draft.", { final: true, suggestions: ["Make it shorter"] });
    await createTelegramAdapters(event as never, bot).responder.replaceResponse("Plain.", {
      final: true,
    });
    await bot.stop();

    expect(sendRichMessage.mock.calls).toEqual([
      [
        123,
        { markdown: "Draft." },
        {
          reply_markup: {
            inline_keyboard: [[{ text: "Make it shorter", callback_data: "suggested_reply:1:" }]],
          },
        },
      ],
      [123, { markdown: "Plain." }],
    ]);
  });

  test("a tap in a group becomes the tapping person's message in the reply's session", async () => {
    const answerCallbackQuery = vi.fn().mockResolvedValue(true);
    const editMessageReplyMarkup = vi.fn().mockResolvedValue(true);
    const handler = makeHandler();
    const { bot, client } = await startBot(handler, workspace, {
      answerCallbackQuery,
      editMessageReplyMarkup,
    });
    const chat = groupChat(-100123);
    const keyboard = suggestedReplyKeyboard(["Make it shorter", "More formal"], "-100123:41")!;

    await client.deliverCallbackQuery(tapOn(chat, keyboard, 1, bob));
    await bot.stop();

    expect(handledEvent(handler)).toMatchObject({
      type: "message",
      text: "More formal",
      user: "8",
      conversationKind: "shared",
      sessionKey: "-100123:41",
      thread_ts: "500",
    });
    expect(answerCallbackQuery).toHaveBeenCalledWith("cb-1");
    expect(editMessageReplyMarkup).toHaveBeenCalledWith(-100123, 500, {
      reply_markup: {
        inline_keyboard: [[{ text: "bob: More formal", callback_data: "tapped_suggested_reply" }]],
      },
    });
  });

  test("a tap on the line that replaced the buttons starts nothing", async () => {
    const answerCallbackQuery = vi.fn().mockResolvedValue(true);
    const handler = makeHandler();
    const { bot, client } = await startBot(handler, workspace, { answerCallbackQuery });

    await client.deliverCallbackQuery({
      id: "cb-2",
      from: bob,
      chat_instance: "1",
      data: "tapped_suggested_reply",
      message: { message_id: 500, date: 1, chat: privateChat(123) },
    });
    await bot.stop();

    expect(answerCallbackQuery).toHaveBeenCalledWith("cb-2");
    expect(handler.handleEvent).not.toHaveBeenCalled();
  });
});

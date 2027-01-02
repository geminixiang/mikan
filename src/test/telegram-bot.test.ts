import { tappedKeyboard } from "../adapters/telegram/suggested-replies.js";
import type { ConnectNativeSource, NativeSource } from "../adapters/types.js";
import type { VerifiedInteraction } from "../identity/types.js";
import { createIdentity } from "../identity/index.js";
import { mountLiveReceipts } from "../runtime/live-receipts.js";
import {
  checkOwnerTapFailure,
  checkPrivateRecovery,
  recoveryCases,
} from "./fixtures/private-recovery.js";
import { checkPlannedReply, type Boot } from "./fixtures/planned-private-reply.js";
import { generatedFileRuntime } from "./fixtures/generated-file-runtime.js";
import { DatabaseSync } from "node:sqlite";
import { fileOutbox } from "../runtime/file-outbox.js";
import { startTurnJournal } from "../runtime/turn-journal.js";
import { connectOfficeRecords } from "../office/scope.js";
import { GrammyError, InputFile } from "grammy";
import { publicTo } from "./public-fixture.js";
import { replayProbe } from "./native-replay-probe.js";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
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
import type { OfficeAddress, SavedAttachments } from "../office/types.js";
import { officeInstallations } from "../office/installations.js";
import { installSessionStorage } from "../sessions/session-store.js";
import { createOfficeAddress, officeKey } from "../office/index.js";
import { bindDestination, createRegistrationSource } from "../runtime/registered-notice.js";
import type { BindNoticeTarget } from "../runtime/types.js";
import { createConversationEvent } from "../runtime/conversation-input.js";
import type { Workspace } from "../office/types.js";
import { conversationIdOf } from "../sessions/session-key.js";

import { receiptProbe } from "./native-receipt-probe.js";
import { TelegramMessagingBot } from "../adapters/telegram/bot.js";
import { createTelegramResponder } from "../adapters/telegram/context.js";
import {
  suggestedReplyKeyboard,
  tappedSuggestedReplyOf,
} from "../adapters/telegram/suggested-replies.js";
import type { TelegramClient, TelegramUpdateHandler } from "../adapters/telegram/types.js";
import { issueCanaryCommand, bearerCanary } from "./fixtures/bearer-command.js";
import { createWorkspace } from "./workspace-fixture.js";

const officeOf = (sessionKey: string) =>
  createOfficeAddress("telegram", conversationIdOf(sessionKey));

function makePhotoSize(fileId: string): PhotoSize {
  return { file_id: fileId, file_unique_id: `unique-${fileId}`, width: 100, height: 100 };
}

function makeDocument(fileId: string, fileName: string): Document {
  return { file_id: fileId, file_unique_id: `unique-${fileId}`, file_name: fileName };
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
  private nextUpdateId = 1000;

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
    return this.callbackQueryHandler({
      message: undefined,
      callbackQuery,
      update: { update_id: this.nextUpdateId++ },
    });
  }

  deliverCommand(command: string, message: Message | undefined): Promise<void> {
    const handler = this.commands.get(command);
    if (!handler) throw new Error(`${command} handler not installed`);
    return handler({
      message,
      callbackQuery: undefined,
      update: { update_id: this.nextUpdateId++ },
    });
  }

  deliverMessage(message: Message | undefined, update_id?: number | null): Promise<void> {
    if (!this.messageHandler) throw new Error("message handler not installed");
    const id = update_id === undefined ? this.nextUpdateId++ : update_id;
    const ctx = {
      message,
      callbackQuery: undefined,
      update: id === null ? undefined : { update_id: id },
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
  routing?: {
    connect: ReturnType<typeof receiptProbe>["connect"];
    public?: ReturnType<typeof replayProbe>["connectPublic"];
  },
): Promise<StartedTelegramBot> {
  const client = new FakeTelegramClient(api);
  const bot = new TelegramMessagingBot(handler, {
    installIntake: officeInstallations(workspace, installSessionStorage).installTelegramIntake,
    connectLive: routing?.connect,
    connectPublic: routing?.public ?? publicTo(handler),
    token: "T",
    client,
  });
  await bot.start();
  return { bot, client };
}

function privateChat(id: number): Chat.PrivateChat {
  return { id, type: "private", first_name: "Alice" };
}

const forum = { id: -123, type: "supergroup", title: "Team", is_forum: true } as const;

function groupChat(id: number): Chat.GroupChat {
  return { id, type: "group", title: "Team" };
}

function makeMessage(overrides: Partial<Message> = {}): Message {
  return {
    message_id: 100,
    date: Math.floor(Date.now() / 1000) + 10,
    chat: privateChat(123),
    from: { id: overrides.chat ? 42 : 123, is_bot: false, username: "alice", first_name: "Alice" },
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
  return join(workingDir, "conversations", officeKey(officeOf(sessionKey)), "log.jsonl");
}

test.each(["confirmed", "blank tail", "wrong chat", "lost reply"] as const)(
  "registered Telegram reports wait for each part: %s",
  async (outcome) => {
    const sendRichMessage = vi.fn().mockImplementation(async () => {
      const message_id = sendRichMessage.mock.calls.length;
      if (message_id === 2 && outcome === "lost reply") throw Error("lost reply");
      return makeMessage({
        message_id,
        chat: groupChat(message_id === 2 && outcome === "wrong chat" ? -124 : -123),
      });
    });
    let bind!: BindNoticeTarget;
    const bot = new TelegramMessagingBot(makeHandler(), {
      token: "fixture",
      client: new FakeTelegramClient({ sendRichMessage }),
      installNoticeTarget: (target) => {
        bind = target;
      },
    });
    await bot.start();
    try {
      const register = createRegistrationSource((lookup) => (actual) => {
        const target = bind(lookup)(actual)!;
        return async ({ text }) => {
          await target.reply(text);
          return "accepted";
        };
      });
      const deliver = register({
        address: createOfficeAddress("telegram", "-123"),
        sessionKey: "-123",
        kind: "scheduled",
        occurrence: "event:report",
        fireId: "report-1",
        thread: undefined,
      });
      const first = "a".repeat(29978);
      const second = "🍊" + "b".repeat(29976);
      const last = outcome === "blank tail" ? "\r\n" + " ".repeat(28) : "\r\nFinal verdict";
      const text = first + second + last;
      const delivery = deliver({ kind: "scheduled", text });
      const success = outcome === "confirmed" || outcome === "blank tail";
      if (success) await delivery;
      else await expect(delivery).rejects.toThrow();
      const calls = sendRichMessage.mock.calls;
      expect(calls).toHaveLength(success ? 3 : 2);
      const expected = [
        first + "\n(continued 1)",
        second + "\n(continued 2)",
        outcome === "blank tail" ? "(last 3)\n" + last : last,
      ];
      for (const [index, [id, body]] of calls.entries()) {
        expect(id).toBe(-123);
        expect(body.markdown).toBe(expected[index]);
      }
    } finally {
      await bot.stop();
    }
  },
);

test.each(["topic-42", "42", "wrong topic", "invalid"])(
  "registered Telegram notices respect the session destination: %s",
  async (mode) => {
    const thread = mode === "wrong topic" ? "topic-42" : mode;
    const sendRichMessage = vi.fn().mockImplementation(async () =>
      makeMessage({
        message_id: 99,
        chat: groupChat(-123),
        message_thread_id: mode === "wrong topic" ? 100 : 42,
      }),
    );
    let bind!: BindNoticeTarget;
    const bot = new TelegramMessagingBot(makeHandler(), {
      token: "fixture",
      client: new FakeTelegramClient({ sendRichMessage }),
      installNoticeTarget: (target) => {
        bind = target;
      },
    });
    await bot.start();
    try {
      const route = {
        address: createOfficeAddress("telegram", "-123"),
        sessionKey: `-123:${thread}`,
        thread,
      };
      const target = bindDestination(bind)(route)!;
      const delivery = target.reply("report");
      if (mode === "invalid" || mode === "wrong topic") {
        await expect(delivery).rejects.toThrow();
        expect(sendRichMessage).toHaveBeenCalledTimes(mode === "invalid" ? 0 : 1);
        return;
      }
      expect(await delivery).toBe("99");
      expect(sendRichMessage.mock.calls).toEqual([
        [
          -123,
          { markdown: "report" },
          mode === "42" ? { reply_parameters: { message_id: 42 } } : { message_thread_id: 42 },
        ],
      ]);
    } finally {
      await bot.stop();
    }
  },
);

describe("TelegramMessagingBot verified intake", () => {
  let workingDir: string;

  beforeEach(() => {
    workingDir = join(tmpdir(), `mikan-telegram-verified-${Date.now()}`);
    mkdirSync(workingDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(workingDir, { recursive: true, force: true });
  });

  test.each(["job", "nested", "button"] as const)(
    "Telegram private native parent for %s work",
    async (kind) => {
      const chat = privateChat(42);
      const input = makeMessage({ chat, message_id: 11, text: "register" });
      const workspace = createWorkspace({ root: workingDir, stateDir: workingDir });
      const snapshots = officeInstallations(workspace, installSessionStorage);
      let evidence: NativeSource["evidence"] | undefined;
      const journal = startTurnJournal(
        join(workingDir, "parent.sqlite"),
        snapshots.officeRecords,
        (handle: VerifiedInteraction) => evidence?.(handle),
        undefined,
        { disclosePrivateReply: (text) => text },
      );
      const workById = new Map<string, NonNullable<ReturnType<typeof journal.start>>>();
      const commits: (() => Promise<void>)[] = [];
      const occurrences: string[] = [];
      let tick: (() => void) | undefined;
      const connect: ConnectNativeSource = async (listener) => {
        const source = { ...listener, evidence: snapshots.nativeIngress(listener.evidence) };
        evidence = source.evidence;
        await mountLiveReceipts({
          source,
          journal: {
            ...journal,
            start(...args) {
              const work = journal.start(...args);
              if (work) workById.set(work.anchor.workId, work);
              return work;
            },
            acceptCompletedJobs(...args) {
              const children = journal.acceptCompletedJobs(...args);
              for (const child of children) workById.set(child.anchor.workId, child);
              return children;
            },
          },
          ...createIdentity({ evidence, hostRecords: journal.facts, clock: Date.now }),
          queue: (commit) => {
            commits.push(commit);
          },
          installRegisteredTick: (fn) => {
            tick = fn;
          },
          async consume(_input, run) {
            occurrences.push(run.occurrence);
            if (kind === "button" && occurrences.length === 1) {
              await run.issueButton!("Confirm", "approve");
            } else if (
              kind !== "button" &&
              (occurrences.length === 1 || (kind === "nested" && occurrences.length === 2))
            ) {
              const registered = workById.get(run.workId)?.registerJob("report");
              expect(registered?.complete({ status: "exited", exitCode: 17 })).toBe(true);
            } else {
              await run.progress!("Thinking…");
              await run.signal!("acknowledge");
            }
            return undefined;
          },
        });
      };
      const sent = vi.fn().mockResolvedValue(makeMessage({ chat, message_id: 501 }));
      const reaction = vi.fn().mockResolvedValue(true);
      const { client, bot } = await startBot(
        makeHandler(),
        workspace,
        {
          sendMessage: sent,
          getChat: vi.fn().mockResolvedValue(chat),
          setMessageReaction: reaction,
          answerCallbackQuery: vi.fn().mockResolvedValue(true),
        },
        { connect },
      );
      try {
        await client.deliverMessage(input);
        await commits.shift()!();
        if (kind === "button") {
          const tap = tapOn(chat, sent.mock.calls[0]![2].reply_markup, 0, input.from!);
          await client.deliverCallbackQuery(tap);
          expect(commits).toHaveLength(0);
          await client.deliverCallbackQuery({
            ...tap,
            id: "valid",
            message: { ...tap.message!, message_id: 501 },
          });
        } else {
          tick!();
          if (kind === "nested") {
            await commits.shift()!();
            tick!();
          }
        }
        expect(commits).toHaveLength(1);
        await commits.shift()!();
        expect(occurrences[0]).toBe("11");
        expect(occurrences.at(-1)).toMatch(kind === "button" ? /^callback:valid$/ : /^job:/);
        expect(new Set(occurrences).size).toBe(kind === "nested" ? 3 : 2);
        const parent = kind === "button" ? 501 : 11;
        expect
          .soft(
            sent.mock.calls
              .filter(([, text]) => text === "Thinking…")
              .map(([id, , opts]) => [String(id), opts.reply_parameters.message_id]),
          )
          .toEqual([["42", parent]]);
        expect
          .soft(reaction.mock.calls.map(([id, message]) => [String(id), message]))
          .toEqual([["42", parent]]);
      } finally {
        await bot.stop();
        journal.close();
      }
    },
  );
  test.each([123, 456])(
    "reply confirmed in chat %i only appends in the admitted chat",
    async (returnedChat) => {
      const handler = makeHandler();
      const workspace = createWorkspace({ root: workingDir, stateDir: workingDir });
      const { client, bot } = await startBot(handler, workspace, {
        sendRichMessage: vi
          .fn()
          .mockResolvedValue(makeMessage({ message_id: 735, chat: privateChat(returnedChat) })),
      });
      try {
        await client.deliverMessage(makeMessage());
        const context = vi.mocked(handler.handleEvent).mock.calls[0]?.[2];
        expect(context).toBeDefined();
        const final = context!.responder.replaceResponse("outbound text", { final: true });
        if (returnedChat === 123) await final;
        else await final.catch(() => {});
        const rows = readFileSync(officeLogPath(workspace.stateDir, "123"), "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
          .filter((row) => row.isMessagingBot);
        expect(rows.map((row) => [row.ts, row.text])).toEqual(
          returnedChat === 123 ? [["735", "outbound text"]] : [],
        );
      } finally {
        await bot.stop();
      }
    },
  );

  test.each(["session", "desktop"])("%s bearer reply is platform-only in a DM", async (command) => {
    const handler = makeHandler();
    handler.handleEvent = issueCanaryCommand;
    const workspace = createWorkspace({ root: workingDir, stateDir: workingDir });
    const sendRichMessage = vi.fn().mockResolvedValue(makeMessage());
    const { bot, client } = await startBot(handler, workspace, { sendRichMessage });
    try {
      await client.deliverMessage(makeMessage({ text: "/" + command }));
      await vi.waitFor(() =>
        expect(JSON.stringify(sendRichMessage.mock.calls)).toContain(bearerCanary),
      );
      const history = readFileSync(officeLogPath(workspace.stateDir, "123"), "utf8");
      expect(history).toContain("/" + command);
      expect(history).not.toContain(bearerCanary);
    } finally {
      await bot.stop();
    }
  });
  test("a responder constructed without admitted intake cannot write chat history", async () => {
    const workspace = createWorkspace({ root: workingDir, stateDir: workingDir });
    const { bot } = await startBot(makeHandler(), workspace, {
      sendRichMessage: vi.fn().mockResolvedValue(makeMessage()),
    });
    try {
      workspace.office(officeOf("123")).ensure();
      const event = {
        type: "message" as const,
        address: officeOf("123"),
        conversationKind: "direct" as const,
        ts: "777",
        user: "123",
        text: "input",
      };
      await createTelegramResponder(event, bot).replaceResponse("unadmitted answer", {
        final: true,
      });
      const path = officeLogPath(workspace.stateDir, "123");
      expect(existsSync(path) ? readFileSync(path, "utf8") : "").not.toContain("unadmitted answer");
    } finally {
      await bot.stop();
    }
  });

  test.each([
    ["wrong chat", 7, 456, 7, 35, false],
    ["wrong topic", 7, 123, 8, 35, false],
    ["missing topic", 7, 123, undefined, 35, false],
    ["missing ID", 7, 123, 7, undefined, false],
    ["zero ID", 7, 123, 7, 0, false],
    ["negative ID", 7, 123, 7, -1, false],
    ["unsafe ID", 7, 123, 7, 2 ** 53, false],
    ["matching topic", 7, 123, 7, 35, true],
    ["no topic", undefined, 123, undefined, 35, true],
    ["no requested topic", undefined, 123, 8, 35, true],
  ] as const)("private reply receipt: %s", async (_, topic, chat, returnedTopic, id, valid) => {
    const send = vi.fn().mockResolvedValue({
      chat: privateChat(chat),
      message_thread_id: returnedTopic,
      message_id: id,
    });
    const live = vi.fn(),
      recovered = vi.fn();
    const { bot, client } = await startBot(
      makeHandler(),
      createWorkspace({ root: workingDir, stateDir: workingDir }),
      {
        sendMessage: send,
        getChat: vi.fn().mockResolvedValue(privateChat(123)),
      },
      {
        connect: async (source) => {
          const dest = await source.recovery!.locate("123", topic ? `topic-${topic}` : null, "100");
          await dest!.reply("notice", recovered);
          source.install(async (actual) => source.delivery(actual)!.reply("notice", live));
        },
      },
    );
    try {
      await client.deliverMessage(
        makeMessage(topic ? { is_topic_message: true, message_thread_id: topic } : {}),
      );
      expect(send).toHaveBeenCalledTimes(2);
      for (const [destination, text, options] of send.mock.calls) {
        expect([String(destination), text, options]).toEqual([
          "123",
          "notice",
          {
            ...(topic ? { message_thread_id: topic } : {}),
            reply_parameters: { message_id: 100 },
          },
        ]);
      }
      for (const confirm of [live, recovered])
        expect(confirm.mock.calls).toEqual(valid ? [[{ channel: "123", message: "35" }]] : []);
    } finally {
      await bot.stop();
    }
  });

  async function admitted(message: Message) {
    const handler = makeHandler();
    const probe = receiptProbe(workingDir);
    const client = new FakeTelegramClient({});
    const workspace = createWorkspace({ root: workingDir, stateDir: workingDir });
    const bot = new TelegramMessagingBot(handler, {
      installIntake: officeInstallations(workspace, installSessionStorage).installTelegramIntake,
      connectPublic: publicTo(handler),
      token: "T",
      client,
      connectLive: probe.connect,
    });
    await bot.start();
    await client.deliverMessage(message);
    await bot.stop();
    return probe.commits.length === 1;
  }

  test("only the verified owner tap on the confirmed Telegram message starts the pending operation", async () => {
    const probe = receiptProbe(workingDir, true);
    const chat = privateChat(42);
    const msg = makeMessage({ chat, text: "issue", reply_to_message: replyTo(91) });
    const send = vi
      .fn()
      .mockResolvedValue(makeMessage({ chat, message_id: 500, message_thread_id: 91 }));
    const answerCallbackQuery = vi.fn().mockResolvedValue(true);
    const { client, bot } = await startBot(
      makeHandler(),
      createWorkspace({ root: workingDir, stateDir: workingDir }),
      { sendMessage: send, answerCallbackQuery },
      { connect: probe.connect },
    );
    try {
      await client.deliverMessage(msg);
      await probe.commits.shift()!();
      expect(send).toHaveBeenCalledOnce();
      const keyboard: InlineKeyboardMarkup = send.mock.calls[0]![2].reply_markup;
      const tap = tapOn(chat, keyboard, 0, msg.from!);
      await client.deliverCallbackQuery({
        ...tap,
        message: { ...tap.message!, is_topic_message: true, message_thread_id: 8 },
      });
      await client.deliverCallbackQuery({ ...tap, from: { ...msg.from!, id: 43 } });
      await client.deliverCallbackQuery({ ...tap, message: { ...tap.message!, message_id: 501 } });
      expect(probe.commits).toHaveLength(0);
      await client.deliverCallbackQuery(tap);
      expect(probe.commits).toHaveLength(1);
      await probe.commits.shift()!();
      await client.deliverCallbackQuery({ ...tap, id: "distinct-click" });
      expect(probe.commits).toHaveLength(0);
      expect(probe.runs).toEqual(["issue", "approve"]);
      expect(answerCallbackQuery.mock.calls.filter((call) => call[1])).toEqual([
        [
          "distinct-click",
          { text: "This button is no longer available. Ask me for a new proposal." },
        ],
      ]);
    } finally {
      await bot.stop();
    }
  });
  test("only the registered topic can consume an owner button and receive its live reply", async () => {
    const probe = receiptProbe(workingDir, true);
    const chat = privateChat(42);
    const msg = makeMessage({ chat, is_topic_message: true, message_thread_id: 7 });
    const send = vi.fn().mockResolvedValue({ ...msg, message_id: 500 });
    const { client, bot } = await startBot(
      makeHandler(),
      createWorkspace({ root: workingDir, stateDir: workingDir }),
      {
        sendMessage: send,
        answerCallbackQuery: vi.fn().mockResolvedValue(true),
      },
      { connect: probe.connect },
    );
    try {
      await client.deliverMessage(msg);
      await probe.commits.shift()!();
      const tap = tapOn(chat, send.mock.calls[0]![2].reply_markup, 0, msg.from!);
      await client.deliverCallbackQuery(tap);
      const inTopic = (topic: number) => ({
        ...tap,
        id: `tap-${topic}`,
        message: { ...msg, message_id: 500, message_thread_id: topic },
      });
      await client.deliverCallbackQuery(inTopic(8));
      expect(probe.commits).toHaveLength(0);
      await client.deliverCallbackQuery(inTopic(7));
      expect(probe.commits).toHaveLength(1);
      await probe.commits.shift()!();
      expect(send).toHaveBeenLastCalledWith("42", "approve", {
        message_thread_id: 7,
        reply_parameters: { message_id: 500 },
      });
      await client.deliverCallbackQuery({ ...inTopic(7), id: "another-click" });
      expect(probe.commits).toHaveLength(0);
      expect(probe.runs).toEqual(["hello", "approve"]);
    } finally {
      await bot.stop();
    }
  });

  test.each([
    [7, true, 8],
    [7, true, undefined],
    [7, undefined, 7],
    [undefined, true, 8],
  ] as const)(
    "button issuance rejects requested topic %s with returned topic flag %s and thread %s",
    async (requestedTopic, topicFlag, returnedTopic) => {
      const probe = receiptProbe(workingDir, true);
      const chat = privateChat(42),
        msg = makeMessage({
          chat,
          reply_to_message: replyTo(91),
          is_topic_message: requestedTopic ? true : undefined,
          message_thread_id: requestedTopic,
        });
      const send = vi.fn().mockResolvedValue({
        ...msg,
        message_id: 500,
        is_topic_message: topicFlag,
        message_thread_id: returnedTopic,
      });
      const { client, bot } = await startBot(
        makeHandler(),
        createWorkspace({ root: workingDir, stateDir: workingDir }),
        { sendMessage: send, answerCallbackQuery: vi.fn().mockResolvedValue(true) },
        { connect: probe.connect },
      );
      try {
        await client.deliverMessage(msg);
        await expect(probe.commits.shift()!()).rejects.toThrow(
          "Telegram did not confirm the owner button",
        );
        const tap = tapOn(chat, send.mock.calls[0]![2].reply_markup, 0, msg.from!);
        await client.deliverCallbackQuery({ ...tap, message: { ...msg, message_id: 500 } });
        expect(probe.commits).toHaveLength(0);
      } finally {
        await bot.stop();
      }
    },
  );

  test("a planned button result recovers to its registered topic without running the action again", async () => {
    const probe = receiptProbe(workingDir, true, { planPrivateReply: (_, text) => [text] });
    const chat = privateChat(42),
      msg = makeMessage({ chat, is_topic_message: true, message_thread_id: 7 });
    const send = vi.fn().mockResolvedValue({ ...msg, message_id: 500 });
    const workspace = createWorkspace({ root: workingDir, stateDir: workingDir });
    const { client, bot } = await startBot(
      makeHandler(),
      workspace,
      { sendMessage: send, answerCallbackQuery: vi.fn().mockResolvedValue(true) },
      { connect: probe.connect },
    );
    try {
      await client.deliverMessage(msg);
      await probe.commits.shift()!();
      const tap = tapOn(chat, send.mock.calls[0]![2].reply_markup, 0, msg.from!);
      await client.deliverCallbackQuery({ ...tap, message: { ...msg, message_id: 500 } });
      await probe.commits.shift()!();
      expect(probe.runs).toEqual(["hello", "approve"]);
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      await bot.stop();
      probe.close();
    }
    const journal = startTurnJournal(join(workingDir, "probe.sqlite"), connectOfficeRecords);
    try {
      const restarted = await startBot(
        makeHandler(),
        workspace,
        { sendMessage: send, getChat: vi.fn().mockResolvedValue(chat) },
        {
          connect: async (source) => {
            source.install(async () => {
              throw Error("unexpected work");
            });
            const outbox = journal.connectOutbox(source.recovery);
            await outbox.retry();
            await outbox.retry();
          },
        },
      );
      try {
        expect(send).toHaveBeenCalledTimes(2);
        expect(send).toHaveBeenLastCalledWith(42, "approve", {
          message_thread_id: 7,
          reply_parameters: { message_id: 100 },
        });
      } finally {
        await restarted.bot.stop();
      }
    } finally {
      journal.close();
    }
  });

  test.each([7, 8, undefined])("owner button reply receipt in topic %s", async (returnedTopic) => {
    const chat = privateChat(42),
      msg = makeMessage({ chat, is_topic_message: true, message_thread_id: 7 });
    const send = vi
      .fn()
      .mockResolvedValue({ chat, message_id: 501, message_thread_id: returnedTopic });
    const confirm = vi.fn();
    const { client, bot } = await startBot(
      makeHandler(),
      createWorkspace({ root: workingDir, stateDir: workingDir }),
      {
        sendMessage: send,
        answerCallbackQuery: vi.fn().mockResolvedValue(true),
      },
      {
        connect: (source) =>
          source.install(async (actual) => {
            await source.delivery(actual)!.reply("result", confirm);
          }),
      },
    );
    try {
      const keyboard = {
        inline_keyboard: [[{ text: "approve", callback_data: `mikan:approve:${"a".repeat(32)}` }]],
      };
      await client.deliverCallbackQuery({
        ...tapOn(chat, keyboard, 0, msg.from!),
        message: { ...msg, message_id: 500 },
      });
      expect(send).toHaveBeenCalledExactlyOnceWith("42", "result", {
        message_thread_id: 7,
        reply_parameters: { message_id: 500 },
      });
      expect(confirm.mock.calls).toEqual(
        returnedTopic === 7 ? [[{ channel: "42", message: "501" }]] : [],
      );
    } finally {
      await bot.stop();
    }
  });

  function privateBoot(workspace: Workspace, message: Message): Boot {
    return async (connect, record) => {
      const { bot, client } = await startBot(
        makeHandler(),
        workspace,
        {
          getChat: vi.fn().mockResolvedValue(privateChat(123)),
          sendMessage: async (chat, text, options) => {
            record(String(chat), options?.reply_parameters?.message_id ?? null, text);
            return { message_id: 501, date: message.date, chat: privateChat(123), text };
          },
        },
        { connect },
      );
      return { admit: () => client.deliverMessage(message, 101), stop: () => bot.stop() };
    };
  }

  test.each(["acknowledged", "claimed", "unknown"] as const)(
    "Telegram owner tap failure after dispatch (%s)",
    async (outcome) => {
      const message = makeMessage({ text: "issue" });
      const chat = privateChat(123);
      const workspace = createWorkspace({ root: workingDir, stateDir: workingDir });
      let click: CallbackQuery | undefined;
      await checkOwnerTapFailure(workspace, "123", 501, outcome, async (connect, record) => {
        const { bot, client } = await startBot(
          makeHandler(),
          workspace,
          {
            getChat: vi.fn().mockResolvedValue(chat),
            sendMessage: async (id, text, opts) => {
              const keyboard = opts?.reply_markup;
              const button =
                keyboard && "inline_keyboard" in keyboard
                  ? keyboard.inline_keyboard[0]?.[0]
                  : undefined;
              const data = button && "callback_data" in button ? button.callback_data : undefined;
              const reply = { message_id: data ? 501 : 502, date: message.date, chat, text };
              if (data)
                click = {
                  id: "same-click",
                  chat_instance: "fixture",
                  from: message.from!,
                  message: reply,
                  data,
                };
              record(
                data ? "button" : "final",
                String(id),
                opts?.reply_parameters?.message_id ?? null,
                text,
              );
              return reply;
            },
            answerCallbackQuery: async (_id, opts) => {
              if (opts?.text) record("hint", "123", null, opts.text);
              return true;
            },
          },
          { connect },
        );
        return {
          issue: () => client.deliverMessage(message, 101),
          tap(valid) {
            if (!click || !click.message) throw new Error("Missing button from Telegram send");
            return client.deliverCallbackQuery(
              valid ? click : { ...click, message: { ...click.message, message_id: 601 } },
            );
          },
          stop: () => bot.stop(),
        };
      });
    },
  );

  test.each([
    ["exact", "x".repeat(4096)],
    ["over", "x".repeat(4097)],
    ["two full parts", "x".repeat(8174)],
    ["same prefix with a third part", "x".repeat(8175)],
    ["emoji", "🍊".repeat(2200) + "End"],
    ["newline", "x".repeat(4086) + "\r\n" + "y".repeat(20)],
  ])("private topic plain messages: %s", async (kind, answer) => {
    const workspace = createWorkspace({ root: workingDir, stateDir: workingDir });
    const chat = privateChat(42);
    let native: NativeSource;
    const probe = receiptProbe(
      workingDir,
      false,
      {
        disclosePrivateReply: (text) => text,
        planPrivateReply: (_, text) => native.recovery!.planFinalParts!(text),
      },
      kind === "emoji" ? "d".repeat(4097) : undefined,
    );
    const writes: string[] = [];
    const destinations: unknown[] = [];
    const { bot, client } = await startBot(
      makeHandler(),
      workspace,
      {
        getChat: vi.fn().mockResolvedValue(chat),
        sendMessage: async (id, text, options) => {
          writes.push(text);
          destinations.push([
            String(id),
            options?.message_thread_id,
            options?.reply_parameters?.message_id,
          ]);
          return {
            chat,
            text,
            date: 1,
            message_id: 500 + writes.length,
            is_topic_message: true as const,
            message_thread_id: 71,
          };
        },
      },
      {
        connect(source) {
          native = source;
          return probe.connect(source);
        },
      },
    );
    try {
      await client.deliverMessage(
        makeMessage({
          chat,
          text: answer,
          message_id: 11,
          is_topic_message: true,
          message_thread_id: 71,
        }),
      );
      await probe.commits[0]!();
      expect(destinations).toEqual(writes.map(() => ["42", 71, 11]));
      expect(writes.every((p) => p.length <= 4096 && Buffer.from(p).toString() === p)).toBe(true);
      if (answer.length <= 4096) expect(writes).toEqual([answer]);
      else {
        if (answer.length === 8174) expect(writes).toHaveLength(2);
        if (answer.length === 8175) expect(writes).toHaveLength(3);
        const bodies = writes.map((p, i) => {
          const label = `(${i === writes.length - 1 ? "last" : "part"} ${i + 1})\n`;
          expect(p.startsWith(label)).toBe(true);
          return p.slice(label.length);
        });
        expect(bodies.join("")).toBe(answer);
        expect(bodies.some((p) => p.endsWith("\r"))).toBe(false);
      }
    } finally {
      await bot.stop();
    }
  });

  test.each(recoveryCases)("Telegram private work: %s", async (mode) => {
    const message = makeMessage({ text: "inspect" });
    const workspace = createWorkspace({ root: workingDir, stateDir: workingDir });
    await checkPrivateRecovery(
      workspace,
      createOfficeAddress("telegram", "123"),
      message.message_id,
      mode,
      privateBoot(workspace, message),
    );
  });

  test.each([
    { lost: false, draft: undefined },
    { lost: true, draft: undefined },
    { lost: false, draft: "Working" },
  ])("a stopped Telegram reply is recovered once: %o", async ({ lost, draft }) => {
    const message = makeMessage({ text: "inventory summary" });
    const workspace = createWorkspace({ root: workingDir, stateDir: workingDir });
    await checkPlannedReply(
      workingDir,
      ["123", message.message_id, "inventory summary"],
      lost,
      privateBoot(workspace, message),
      draft,
    );
  });

  test("the sender's own private chat is an admitted personal cause", async () => {
    expect(await admitted(makeMessage({ chat: privateChat(42) }))).toBe(true);
  });

  test("a private chat that is not the sender's own is not personal", async () => {
    expect(await admitted(makeMessage({ chat: privateChat(123) }))).toBe(false);
  });

  test.each(["/login github", "/login@mikan_bot github", "/pi-login forget github"])(
    "channel login text %s gives only a DM next step to a native human",
    async (text) => {
      const handler = makeHandler();
      const workspace = createWorkspace({ root: workingDir, stateDir: workingDir });
      const send = vi.fn().mockResolvedValue(makeMessage());
      const { bot, client } = await startBot(handler, workspace, { sendMessage: send });
      try {
        const msg = makeMessage({ chat: groupChat(-999), text });
        await client.deliverMessage({ ...msg, via_bot: msg.from });
        await client.deliverMessage(makeMessage({ chat: privateChat(123), text }));
        expect(send).not.toHaveBeenCalled();
        await client.deliverMessage(msg);
        expect(send).toHaveBeenCalledExactlyOnceWith(-999, "Run /login in your DM with me.", {
          reply_parameters: { message_id: 100 },
        });
        expect(handler.handleEvent).not.toHaveBeenCalled();
      } finally {
        await bot.stop();
      }
    },
  );
  test("a verified sender whose private send fails gets only a bearer-free reply at the group message", async () => {
    const handler = makeHandler();
    const workspace = createWorkspace({ root: workingDir, stateDir: workingDir });
    const send = vi
      .fn()
      .mockRejectedValueOnce(new Error("user has not started the bot"))
      .mockResolvedValue(makeMessage());
    const getChat = vi.fn().mockResolvedValue(privateChat(42));
    const { bot, client } = await startBot(handler, workspace, { getChat, sendMessage: send });
    try {
      const msg = makeMessage({ chat: groupChat(-999), text: "/login private-canary" });
      await client.deliverMessage({ ...msg, via_bot: msg.from });
      expect(getChat).not.toHaveBeenCalled();
      await client.deliverMessage(msg);
      expect(send.mock.calls).toEqual([
        [42, "Account setup is private. Send /login <service> here in this DM."],
        [-999, "Run /login in your DM with me.", { reply_parameters: { message_id: 100 } }],
      ]);
      expect(handler.handleEvent).not.toHaveBeenCalled();
      expect(existsSync(officeLogPath(workspace.stateDir, "-999"))).toBe(false);
    } finally {
      await bot.stop();
    }
  });
  test("a group message is admitted but not personal", async () => {
    expect(
      await admitted(makeMessage({ chat: groupChat(999), message_id: 51, text: "@mikan_bot hi" })),
    ).toBe(false);
  });
});

describe("TelegramMessagingBot command routing", () => {
  let workingDir: string;
  let workspace: Workspace;

  beforeEach(() => {
    workingDir = join(tmpdir(), `mikan-telegram-commands-${Date.now()}`);
    mkdirSync(workingDir, { recursive: true });
    workspace = createWorkspace({ root: workingDir, stateDir: join(workingDir, "state") });
  });

  afterEach(() => {
    if (existsSync(workingDir)) rmSync(workingDir, { recursive: true, force: true });
  });

  test.each(["command", "text"] as const)(
    "Telegram shared login %s gives only a private usage hint and never records enrollment",
    async (kind) => {
      const handler = makeHandler();
      const send = vi.fn().mockResolvedValue(makeMessage({ chat: privateChat(42) }));
      const { bot, client } = await startBot(handler, workspace, {
        getChat: vi.fn().mockResolvedValue(privateChat(42)),
        sendMessage: send,
      });
      try {
        const msg = makeMessage({
          chat: groupChat(-123),
          text: kind === "command" ? "/login github" : "@mikan_bot /login github",
        });
        await client.deliverMessage(msg);
        expect(send).toHaveBeenCalledWith(42, expect.stringMatching(/private.*\/login/i));
        expect(send).toHaveBeenCalledTimes(1);
        expect(existsSync(officeLogPath(workspace.stateDir, "-123"))).toBe(false);
        expect(handler.handleEvent).not.toHaveBeenCalled();
      } finally {
        await bot.stop();
      }
    },
  );
  test.each(["absent sender", "on behalf of a chat", "wrong DM peer"])(
    "a Telegram command from %s cannot be recorded or dispatched",
    async (source) => {
      const handler = makeHandler();
      const { bot, client } = await startBot(handler, workspace);
      const chat = source === "wrong DM peer" ? privateChat(123) : groupChat(-123);
      const message = makeMessage({ chat, text: "/admin" });
      await client.deliverCommand("admin", {
        ...message,
        from: source === "absent sender" ? undefined : message.from,
        sender_chat: source === "on behalf of a chat" ? groupChat(-456) : undefined,
      });
      await bot.stop();
      expect(existsSync(officeLogPath(workspace.stateDir, String(chat.id)))).toBe(false);
      expect(handler.handleEvent).not.toHaveBeenCalled();
    },
  );

  test("a private topic control keeps the ordinary DM root session", async () => {
    const handler = makeHandler();
    const probe = receiptProbe(workingDir);
    const { bot, client } = await startBot(handler, workspace, {}, { connect: probe.connect });
    await client.deliverCommand(
      "compact",
      makeMessage({ text: "/compact@mikan_bot", is_topic_message: true, message_thread_id: 7 }),
    );
    await bot.stop();
    expect(probe.commits).toHaveLength(0);
    expect(handledEvent(handler)).toMatchObject({
      type: "command",
      sessionKey: "123",
      text: "/compact",
    });
  });

  test("retired /new is neither registered nor dispatched as a message", async () => {
    const handler = makeHandler();
    const probe = receiptProbe(workingDir);
    const { bot, client } = await startBot(handler, workspace, {}, { connect: probe.connect });
    expect(() => client.deliverCommand("new", undefined)).toThrow("new handler not installed");
    for (const chat of [privateChat(42), groupChat(123)]) {
      await client.deliverMessage(makeMessage({ chat, text: "/new@mikan_bot" }));
    }
    await bot.stop();
    expect(handler.handleEvent).not.toHaveBeenCalled();
    expect(probe.commits).toHaveLength(0);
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

  test("a Telegram file send does not retry a network error shaped like a rate limit", async () => {
    const lost = Object.assign(Error("connection dropped"), { error_code: 429 });
    const sendDocument = vi.fn().mockRejectedValueOnce(lost).mockResolvedValue(makeMessage());
    const { bot } = await startBot(makeHandler(), workspace, { sendDocument });
    try {
      await expect(bot.uploadFile("123", "file.csv")).rejects.toBe(lost);
      expect(sendDocument).toHaveBeenCalledOnce();
    } finally {
      await bot.stop();
    }
  });

  test.each(["confirmed", "parent", "wrong topic", "lost", "ambiguous"])(
    "a multipart group answer waits for each Telegram topic receipt: %s",
    async (outcome) => {
      const handler = makeHandler();
      const chat = forum;
      const sendRichMessage = vi.fn().mockImplementation(async () => {
        const message_id = 500 + sendRichMessage.mock.calls.length;
        if (message_id === 502 && outcome === "lost") throw Error("ack lost");
        if (message_id === 502 && outcome === "ambiguous")
          throw Object.assign(Error("connection dropped"), { error_code: 429 });
        return makeMessage({
          chat,
          message_id,
          is_topic_message: true,
          message_thread_id: message_id === 502 && outcome === "wrong topic" ? 8 : 7,
        });
      });
      const deleteMessage = vi.fn().mockResolvedValue(true);
      const sendDocument = vi.fn().mockResolvedValue(makeMessage({ chat, message_thread_id: 7 }));
      const sendChatAction = vi.fn().mockResolvedValue(true);
      const { bot, client } = await startBot(handler, workspace, {
        sendRichMessage,
        deleteMessage,
        editMessageText: vi.fn().mockResolvedValue(true),
        sendDocument,
        sendChatAction,
      });
      try {
        await client.deliverMessage(
          makeMessage({
            chat,
            text: "@mikan_bot write",
            reply_to_message: outcome === "parent" ? { ...replyTo(77), chat } : undefined,
            is_topic_message: true,
            message_thread_id: 7,
          }),
        );
        await vi.waitFor(() => expect(handler.handleEvent).toHaveBeenCalledOnce());
        const responder = vi.mocked(handler.handleEvent).mock.calls[0]![2].responder;
        await responder.setTyping(true);
        await responder.uploadFile("report.csv");
        const delivery = responder.replaceResponse("x".repeat(61000), { final: true });
        const success = outcome === "confirmed" || outcome === "parent";
        if (success) await delivery;
        else await expect(delivery).rejects.toThrow();
        await responder.setWorking(false);
        expect(handledEvent(handler).sessionKey).toBe("-123:topic-7");
        expect(sendRichMessage).toHaveBeenCalledTimes(success ? 3 : 2);
        for (const [, , options] of sendRichMessage.mock.calls)
          expect(options.reply_parameters).toEqual({ message_id: outcome === "parent" ? 77 : 100 });
        expect(sendDocument).toHaveBeenCalledOnce();
        expect(sendChatAction).toHaveBeenCalledOnce();
        for (const [id, , options] of [
          ...sendRichMessage.mock.calls,
          ...sendDocument.mock.calls,
          ...sendChatAction.mock.calls,
        ]) {
          expect(id).toBe(chat.id);
          expect(options).toMatchObject({ message_thread_id: 7 });
        }
        await responder.deleteResponse();
        expect(deleteMessage.mock.calls).toEqual(
          (success ? [502, 503, 501] : [501]).map((id) => [chat.id, id]),
        );
      } finally {
        await bot.stop();
      }
    },
  );

  test("native restart replay of a Telegram update", async () => {
    const handler = makeHandler();
    for (const update_id of [15, 15, null]) {
      const probe = replayProbe(workingDir, handler),
        client = new FakeTelegramClient({});
      const bot = new TelegramMessagingBot(handler, {
        client,
        token: "test",
        installIntake: officeInstallations(workspace, installSessionStorage).installTelegramIntake,
        connectPublic: probe.connectPublic,
      });
      try {
        await bot.start();
        await client.deliverMessage(
          makeMessage({ message_id: update_id === null ? 101 : 100 }),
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
    await client.deliverCommand("compact", undefined);
    await bot.stop();

    expect(handler.handleEvent).not.toHaveBeenCalled();
    expect(existsSync(officeLogPath(workspace.stateDir, "123"))).toBe(false);
  });

  test("ignores messages sent before startup", async () => {
    const handler = makeHandler();
    const { bot, client } = await startBot(handler, workspace);

    await client.deliverMessage(makeMessage({ date: Math.floor(Date.now() / 1000) - 60 }));
    await bot.stop();

    expect(handler.handleEvent).not.toHaveBeenCalled();
    expect(existsSync(officeLogPath(workspace.stateDir, "123"))).toBe(false);
  });

  test("ignores bot messages", async () => {
    const handler = makeHandler();
    const { bot, client } = await startBot(handler, workspace);

    await client.deliverMessage(
      makeMessage({ from: { id: 1, is_bot: true, username: "bot", first_name: "Bot" } }),
    );
    await bot.stop();

    expect(handler.handleEvent).not.toHaveBeenCalled();
    expect(existsSync(officeLogPath(workspace.stateDir, "123"))).toBe(false);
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

  test("only a full Telegram mention addresses the bot or disappears from the text", async () => {
    const handler = makeHandler();
    const { bot, client } = await startBot(handler, workspace);
    const chat = groupChat(-123);
    const other = "contact foo@mikan_bot.example or @mikan_bot_helper";
    await client.deliverMessage(makeMessage({ chat, text: other }));
    await client.deliverMessage(
      makeMessage({ chat, message_id: 101, text: `@MIKAN_BOT ${other}` }),
    );
    await bot.stop();
    expect(handler.handleEvent).toHaveBeenCalledOnce();
    expect(handledEvent(handler).text).toBe(other);
    const lines = readFileSync(officeLogPath(workspace.stateDir, "-123"), "utf8")
      .trim()
      .split("\n");
    expect(lines.map((line) => JSON.parse(line).text)).toEqual([other, other]);
  });

  test("group chat: successive top-level messages use one conversation", async () => {
    const handler = makeHandler();
    const { bot, client } = await startBot(handler, workspace);

    await client.deliverMessage(
      makeMessage({ chat: groupChat(999), message_id: 50, text: "@mikan_bot hello" }),
    );
    await client.deliverMessage(
      makeMessage({ chat: groupChat(999), message_id: 51, text: "@mikan_bot follow-up" }),
    );
    await bot.stop();
    expect(handledEvent(handler, 0).sessionKey).toBe("999");
    expect(handledEvent(handler, 1).sessionKey).toBe("999");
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

  test("stop in a topic targets and acknowledges that session even while the group is running", async () => {
    const handler = makeHandlerWithRunningKeys(["-123", "-123:topic-7"]);
    const sendMessage = vi
      .fn()
      .mockResolvedValue(makeMessage({ chat: forum, message_id: 82, message_thread_id: 7 }));
    const { bot, client } = await startBot(handler, workspace, { sendMessage });
    vi.mocked(handler.handleStop).mockImplementation(async (_address, _key, _bot, reply) => {
      if (typeof reply === "function") await reply("Stopping");
    });
    await client.deliverMessage(
      makeMessage({
        chat: forum,
        is_topic_message: true,
        message_thread_id: 7,
        message_id: 81,
        text: "stop",
      }),
    );
    await bot.stop();
    expect(handler.handleStop).toHaveBeenCalledWith(
      officeOf("-123"),
      "-123:topic-7",
      bot,
      expect.any(Function),
    );
    expect(sendMessage).toHaveBeenCalledWith("-123", "Stopping", {
      message_thread_id: 7,
      reply_parameters: { message_id: 81 },
    });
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

  test.each(["message", "command", "tap"])(
    "a %s cannot write into a Telegram office bound to another bot",
    async (kind) => {
      const handler = makeHandler();
      const { bot, client } = await startBot(handler, workspace);
      const registry = officeInstallations(workspace, installSessionStorage);
      const chat = groupChat(-987);
      expect(
        registry.nativeIngress(() => ({
          platform: "telegram",
          kind: "shared" as const,
          installation: "old-bot",
          conversation: String(chat.id),
          nativeId: "prior",
        }))({}),
      ).toBeDefined();
      if (kind === "command")
        await client.deliverCommand("admin", makeMessage({ chat, text: "/admin" }));
      else if (kind === "message")
        await client.deliverMessage(makeMessage({ chat, text: "@mikan_bot hello" }));
      else
        await client.deliverCallbackQuery(
          tapOn(chat, suggestedReplyKeyboard(["reply"], `${chat.id}:41`)!, 0, {
            id: 8,
            is_bot: false,
            first_name: "Bob",
          }),
        );
      await bot.stop();
      expect(existsSync(officeLogPath(workspace.stateDir, String(chat.id)))).toBe(false);
      expect(handler.handleEvent).not.toHaveBeenCalled();
    },
  );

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

    const lines = readFileSync(officeLogPath(workspace.stateDir, "999"), "utf-8")
      .trim()
      .split("\n");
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

    const lines = readFileSync(officeLogPath(workspace.stateDir, "123"), "utf-8")
      .trim()
      .split("\n");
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
      { command: "login", description: "Manage optional personal accounts in your DM" },
      { command: "session", description: "Open the current session in the web viewer" },
      {
        command: "desktop",
        description: "Open this conversation's desktop to watch or use its sandbox",
      },
      { command: "model", description: "Switch this conversation's LLM model" },
      { command: "stop", description: "Stop ongoing conversation" },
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
      connectPublic: publicTo(makeHandler()),
      token: "T",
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
      connectPublic: publicTo(makeHandler()),
      token: "T",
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

  const destinations = [
    "direct",
    "private topic",
    "shared",
    "shared topic",
    "private tap",
    "private tap topic",
    "shared tap topic",
  ] as const;
  test.each(destinations)(
    "delivers generated bytes to the admitted Telegram %s destination",
    async (kind) => {
      const { runtime, snapshots, connectLive, connectPublic, drain } =
        generatedFileRuntime(workspace);
      const tap = kind.includes("tap"),
        topic = kind.endsWith("topic"),
        direct = !kind.startsWith("shared"),
        chat = direct ? privateChat(123) : topic ? forum : groupChat(-123);
      const received = vi.fn();
      vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("id,value\n2, clean\n"));
      const client = new FakeTelegramClient({
        answerCallbackQuery: async () => true,
        editMessageReplyMarkup: async () => true as const,
        getFile: async (id) => ({ file_id: id, file_unique_id: id, file_path: "files/sample.csv" }),
        getChat: async () => ({ ...chat }) as never,
        sendChatAction: async () => true,
        sendDocument: async (office, document, opts) => {
          if (!(document instanceof InputFile)) throw Error("missing document");
          received(office, document.filename, await document.toRaw(), opts);
          return {
            message_id: 501,
            date: 1,
            chat,
            message_thread_id: topic ? 7 : undefined,
            reply_to_message: topic ? { ...replyTo(tap ? 500 : 100), chat } : undefined,
            document: makeDocument("file", "cleaned.csv"),
          };
        },
      });
      const bot = new TelegramMessagingBot(runtime, {
        token: "fixture",
        client,
        connectLive,
        connectPublic,
        installIntake: snapshots.installTelegramIntake,
      });
      await bot.start();
      try {
        if (tap) {
          const query = tapOn(
            chat,
            suggestedReplyKeyboard(["Clean CSV"], topic ? `${chat.id}:topic-7` : String(chat.id))!,
            0,
            makeMessage().from!,
          );
          await client.deliverCallbackQuery({
            ...query,
            message: topic
              ? { ...query.message!, is_topic_message: true, message_thread_id: 7 }
              : { ...query.message!, reply_to_message: undefined },
          });
        } else
          await client.deliverMessage(
            makeMessage(
              direct
                ? {
                    text: undefined,
                    document: makeDocument("sample", "sample.csv"),
                    ...(topic ? { is_topic_message: true as const, message_thread_id: 7 } : {}),
                    caption: "Make a cleaned CSV and attach it here; don’t paste the rows.",
                  }
                : {
                    chat,
                    text: "@mikan_bot clean",
                    ...(topic
                      ? { is_topic_message: true as const, message_thread_id: 7 }
                      : { reply_to_message: replyTo(77) }),
                  },
            ),
          );
        await vi.waitFor(() =>
          expect(received).toHaveBeenCalledExactlyOnceWith(
            chat.id,
            "cleaned.csv",
            Buffer.from(direct && !tap ? "id,value\n2,clean\n" : "id,value\n1,clean\n"),
            {
              ...(topic ? { message_thread_id: 7 } : {}),
              reply_parameters: { message_id: tap ? 500 : direct || topic ? 100 : 77 },
            },
          ),
        );
        await drain();
      } finally {
        await bot.stop();
      }
    },
  );

  test("reopening Telegram group files preserves topic, numeric reply and top-level destinations", async () => {
    const path = join(workingDir, "reopened.sqlite");
    startTurnJournal(path, connectOfficeRecords).close();
    const db = new DatabaseSync(path);
    const files = fileOutbox(db, () => false);
    const threads = ["topic-7", "77", null, "topic-07", "topic-8"];
    try {
      for (const [index, thread] of threads.entries()) {
        const target = {
          platform: "telegram",
          installation: "99",
          office: "-123",
          peer: "shared",
          kind: "shared" as const,
          thread,
          occurrence: String(100 + index),
        };
        await expect(
          files.enqueue(
            { work: `test-${index}`, task: 1 },
            target,
            Buffer.from("data"),
            "file.csv",
            undefined,
          ),
        ).rejects.toThrow(/pending/);
      }
    } finally {
      db.close();
    }
    const sendDocument = vi.fn<TelegramApi["sendDocument"]>(async (_chat, _file, options) => ({
      message_id: 501,
      date: 1,
      chat: forum,
      document: makeDocument("file", "file.csv"),
      message_thread_id: options?.message_thread_id === 8 ? 9 : options?.message_thread_id,
      reply_to_message: { ...replyTo(options?.reply_parameters?.message_id ?? 0), chat: forum },
    }));
    for (const chat of [groupChat(-124), forum, forum]) {
      const journal = startTurnJournal(path, connectOfficeRecords);
      const bot = new TelegramMessagingBot(makeHandler(), {
        token: "fixture",
        client: new FakeTelegramClient({ getChat: vi.fn().mockResolvedValue(chat), sendDocument }),
        connectLive: async (source) => {
          source.install(async () => {});
          await journal.connectOutbox(source.recovery).retry();
        },
      });
      try {
        await bot.start();
        if (chat.id === -124) expect(sendDocument).not.toHaveBeenCalled();
      } finally {
        await bot.stop();
        journal.close();
      }
    }
    expect(
      sendDocument.mock.calls.map(([chat, , opts]) => [
        chat,
        opts?.message_thread_id,
        opts?.reply_parameters?.message_id,
      ]),
    ).toEqual([
      [-123, 7, 100],
      [-123, undefined, 77],
      [-123, undefined, 102],
      [-123, 8, 104],
    ]);
    const reopened = new DatabaseSync(path, { readOnly: true });
    try {
      expect(
        reopened
          .prepare("SELECT status FROM file_replies ORDER BY rowid")
          .all()
          .map((row) => row.status),
      ).toEqual(["acknowledged", "acknowledged", "acknowledged", "pending", "unknown"]);
    } finally {
      reopened.close();
    }
  });

  test("only the original bot drains a reopened private topic, without retrying ambiguous confirmations", async () => {
    const boot = () => startTurnJournal(join(workingDir, "pending.sqlite"), connectOfficeRecords);
    let journal = boot();
    const bytes = Buffer.from("cleaned bytes");
    const upload = vi.fn<TelegramApi["sendDocument"]>(async (_chat, file, opts) => {
      if (!(file instanceof InputFile)) throw Error("missing document");
      expect(await file.toRaw()).toEqual(bytes);
      const occurrence = opts?.reply_parameters?.message_id;
      return {
        message_id: 501,
        date: 1,
        chat: privateChat(123),
        document: makeDocument("file", "clean.csv"),
        message_thread_id: occurrence === 103 ? 8 : 7,
        reply_to_message: replyTo(occurrence === 104 ? 99 : occurrence!),
      };
    });
    async function retry(id: number) {
      const client = new FakeTelegramClient({
        getMe: async () => ({ ...BOT_USER, id }),
        getChat: async () => privateChat(123) as never,
        sendDocument: upload,
      });
      const bot = new TelegramMessagingBot(makeHandler(), {
        token: "fixture",
        client,
        connectLive: async (source) => {
          source.install(async () => {});
          await journal.connectOutbox(source.recovery).retry();
        },
      });
      try {
        await bot.start();
      } finally {
        await bot.stop();
      }
    }
    try {
      const work = (thread: string, occurrence: string) =>
        journal.start({
          platform: "telegram",
          installation: "99",
          privateOfficeId: "123",
          privatePeerId: "123",
          ownerUserId: "123",
          replyThreadId: thread,
          occurrenceId: occurrence,
          encodedCause: "fixture",
        })!;
      for (const [thread, occurrence] of [
        ["topic-7", "100"],
        ["topic-07", "101"],
        ["topic-7e0", "102"],
        ["topic-7", "0x65"],
        ["topic-7", "103"],
        ["topic-7", "104"],
      ] as const) {
        await expect(
          work(thread, occurrence).attachBytes(bytes, "clean.csv", undefined, 1),
        ).rejects.toThrow(/pending/);
      }
      journal.close();
      journal = boot();
      await retry(98);
      expect(upload).not.toHaveBeenCalled();
      await retry(99);
      expect(upload.mock.calls.map(([chat, , opts]) => [chat, opts])).toEqual(
        [100, 103, 104].map((message_id) => [
          123,
          { message_thread_id: 7, reply_parameters: { message_id } },
        ]),
      );
      const works = journal.recover();
      expect(works).toHaveLength(6);
      for (const recovered of works) {
        const occurrence = recovered.anchor.occurrenceId;
        const replay = recovered.attachBytes(bytes, "clean.csv", undefined, 1);
        if (occurrence === "100") await replay;
        else
          await expect(replay).rejects.toThrow(
            ["103", "104"].includes(occurrence) ? /unknown/ : /pending/,
          );
      }
      await retry(99);
      expect(upload).toHaveBeenCalledTimes(3);
    } finally {
      journal.close();
    }
  });

  test.each(["path", "size", "unknown", "legacy"] as const)(
    "admitted DM gives safe attachment guidance for %s",
    async (failure) => {
      const { runtime, snapshots, connectLive, connectPublic, drain } = generatedFileRuntime(
        workspace,
        failure,
      );
      const sendMessage = vi
        .fn<TelegramApi["sendMessage"]>()
        .mockResolvedValue(makeMessage() as never);
      const sendDocument = vi
        .fn<TelegramApi["sendDocument"]>()
        .mockRejectedValue(Error("../private-fixture Bearer fixture"));
      const client = new FakeTelegramClient({
        getChat: async () => privateChat(123) as never,
        sendDocument,
        sendMessage,
      });
      const bot = new TelegramMessagingBot(runtime, {
        token: "fixture",
        client,
        connectLive,
        connectPublic,
        installIntake: snapshots.installTelegramIntake,
      });
      await bot.start();
      try {
        await client.deliverMessage(
          makeMessage({ text: "Make a cleaned CSV and attach it here; don’t paste the rows." }),
        );
        await drain();
        expect(sendMessage).toHaveBeenCalledExactlyOnceWith(
          "123",
          failure === "legacy"
            ? "Legacy file delivery requires reconciliation. Check the original conversation; do not resend."
            : failure === "unknown"
              ? "File delivery is unconfirmed. Check the original conversation before deciding whether to resend."
              : "I had trouble preparing an attachment. Check this chat for files already sent. If a file is missing, check that it's readable in the workspace and no larger than 100 MiB.",
          { reply_parameters: { message_id: 100 } },
        );
        expect(sendDocument).toHaveBeenCalledTimes(failure === "unknown" ? 1 : 0);
      } finally {
        await bot.stop();
      }
    },
  );

  test("the bot exposes no chat-selectable attachment writer", async () => {
    const { bot } = await startBot(makeHandler(), workspace);
    try {
      expect("processAttachments" in bot).toBe(false);
    } finally {
      await bot.stop();
    }
  });
  test("a different private peer cannot publish the attachment into that chat", async () => {
    const getFile = vi.fn<TelegramApi["getFile"]>(unexpectedApiCall);
    const { bot, client } = await startBot(makeHandler(), workspace, { getFile });
    try {
      await client.deliverMessage(
        makeMessage({ chat: privateChat(456), document: makeDocument("foreign", "private.txt") }),
      );
      expect(getFile).not.toHaveBeenCalled();
      expect(existsSync(join(workingDir, officeKey(createOfficeAddress("telegram", "456"))))).toBe(
        false,
      );
    } finally {
      await bot.stop();
    }
  });
  test("an admitted message waits for downloads and returns completed metadata", async () => {
    const getFile = vi.fn<TelegramApi["getFile"]>(async (fileId) => ({
      file_id: fileId,
      file_unique_id: `unique-${fileId}`,
      file_path: `files/${fileId}`,
    }));
    const handler = makeHandler();
    const { bot, client } = await startBot(handler, workspace, { getFile });
    vi.spyOn(globalThis, "fetch").mockImplementation(
      async () => new Response(new Uint8Array([1, 2, 3, 4])),
    );

    await client.deliverMessage(
      makeMessage({
        message_id: 42,
        photo: [makePhotoSize("small-photo"), makePhotoSize("large-photo")],
        document: makeDocument("doc-1", "report.pdf"),
      }),
    );

    try {
      await vi.waitFor(() => expect(handler.handleEvent).toHaveBeenCalledOnce());
    } finally {
      await bot.stop();
    }
    const attachments = vi.mocked(handler.handleEvent).mock.calls[0]?.[0].attachments ?? [];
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

  test.each([
    ["refused", 2],
    ["refused twice", 3],
    ["lost", 1],
    ["lost on retry", 2],
  ] as const)(
    "a failed Telegram group download stays in its topic after a notice is %s",
    async (outcome, attempts) => {
      const handler = makeHandler(),
        replay = replayProbe(workingDir, handler);
      const refused = new GrammyError(
        "rate limited",
        { ok: false, error_code: 429, description: "rate limited" },
        "sendMessage",
        {},
      );
      const lost = Error("offline");
      const send = vi.fn().mockRejectedValueOnce(outcome === "lost" ? lost : refused);
      if (outcome === "lost on retry") send.mockRejectedValueOnce(lost);
      if (outcome === "refused twice") send.mockRejectedValueOnce(refused);
      send.mockResolvedValue(makeMessage({ chat: groupChat(-123), message_thread_id: 42 }));
      const live = receiptProbe(workingDir);
      let retry!: () => Promise<void>;
      const { bot, client } = await startBot(
        handler,
        workspace,
        {
          sendMessage: send,
          getFile: async () => {
            throw Error("/private/path");
          },
        },
        {
          connect: (source) => {
            retry = replay.connectOutbox(source.recovery).retry;
            return live.connect(source);
          },
          public: replay.connectPublic,
        },
      );
      try {
        await client.deliverMessage(
          makeMessage({
            chat: groupChat(-123),
            message_id: 55,
            message_thread_id: 42,
            is_topic_message: true,
            text: "@mikan_bot read",
            document: makeDocument("bad", "report.pdf"),
          }),
        );
        await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
        await retry();
        await retry();
        expect(send).toHaveBeenCalledTimes(attempts);
        for (const call of send.mock.calls.slice(1)) expect(call).toEqual(send.mock.calls[0]);
        expect(send.mock.calls[0]?.[0]).toBe("-123");
        expect(send.mock.calls[0]?.[2]).toMatchObject({
          message_thread_id: 42,
          reply_parameters: { message_id: 55 },
        });
        expect(JSON.stringify(send.mock.calls[0]?.[1])).toContain("I didn't start work");
        expect(handler.handleEvent).not.toHaveBeenCalled();
      } finally {
        await bot.stop();
        replay.close();
      }
    },
  );
  test("expiry during a Telegram download is not a reportable file failure", async () => {
    const actual = {};
    let active = true;
    let stage!: () => Promise<SavedAttachments>;
    const receipt = {
      installation: "install",
      nativeId: "1",
      channel: "123",
      user: "123",
      direct: true,
      ts: "1",
      date: "2026-01-01",
      text: "file",
      files: ["late.txt"],
      active: () => active,
      replyId: () => undefined,
      attachments: {
        items: [
          {
            name: "late.txt",
            download: async (path: string) => {
              active = false;
              await writeFile(path, "download completed");
            },
          },
        ],
        bind(read: typeof stage) {
          stage = read;
        },
      },
    };
    const { installTelegramIntake } = officeInstallations(workspace, installSessionStorage);
    expect(
      installTelegramIntake((candidate) => (candidate === actual ? receipt : undefined))(actual),
    ).toBeTruthy();
    await expect(stage()).rejects.toThrow(/inactive/i);
    const office = workspace.office(createOfficeAddress("telegram", "123"));
    expect(readdirSync(office.dir).filter((name) => name.startsWith("attachment-"))).toEqual([]);
    expect(existsSync(join(office.stateDir, "receipts"))).toBe(false);
  });
  test("partial and all-failed Telegram files stop in the original DM; a fresh receipt can run", async () => {
    const probe = receiptProbe(workingDir);
    const send = vi.fn().mockResolvedValue(makeMessage());
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("ok"));
    const canary = "/host/private/save-path-canary";
    const { bot, client } = await startBot(
      makeHandler(),
      workspace,
      {
        sendMessage: send,
        getFile: async (id) => {
          if (id === "broken") throw new Error(canary);
          return { file_id: id, file_unique_id: id, file_path: "files/ok" };
        },
      },
      { connect: probe.connect },
    );
    const output = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      for (const id of [42, 43]) {
        await client.deliverMessage(
          makeMessage({
            message_id: id,
            ...(id === 43 ? { is_topic_message: true as const, message_thread_id: 7 } : {}),
            photo: id === 42 ? [makePhotoSize("good")] : undefined,
            document: makeDocument("broken", "report.pdf"),
          }),
        );
        expect(probe.commits).toHaveLength(0);
        expect(send.mock.calls.at(-1)).toEqual([
          "123",
          "I didn't start work on one message with attachments. Some files may already be in the workspace. Other messages are handled separately.",
          { ...(id === 43 ? { message_thread_id: 7 } : {}), reply_parameters: { message_id: id } },
        ]);
      }
      await client.deliverMessage(
        makeMessage({
          message_id: 44,
          text: "retry",
          document: makeDocument("fixed", "report.pdf"),
        }),
      );
      await probe.commits.shift()!();
      expect(probe.runs).toEqual(["retry"]);
    } finally {
      await bot.stop();
    }
    const logs = output.mock.calls.flat().join("\n");
    expect(logs).not.toContain(canary);
    expect(logs).not.toContain("report.pdf");
  });
  test("attachment downloads go via the bot token and write the file", async () => {
    const getFile = vi.fn<TelegramApi["getFile"]>(async (fileId) => ({
      file_id: fileId,
      file_unique_id: `unique-${fileId}`,
      file_path: "photos/file_123.jpg",
    }));
    const handler = makeHandler();
    const { bot, client } = await startBot(handler, workspace, { getFile });
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => new Response(new Uint8Array([1, 2, 3, 4])));

    await client.deliverMessage(
      makeMessage({ message_id: 7, document: makeDocument("file-id", "photo.jpg") }),
    );

    try {
      await vi.waitFor(() => expect(handler.handleEvent).toHaveBeenCalledOnce());
    } finally {
      await bot.stop();
    }
    const [attachment] = vi.mocked(handler.handleEvent).mock.calls[0]?.[0].attachments ?? [];
    expect(getFile).toHaveBeenCalledWith("file-id");
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.telegram.org/file/botT/photos/file_123.jpg",
    );
    expect(attachment).toMatchObject({
      name: "photo.jpg",
      workspaceFile: expect.stringMatching(/^attachment-.*-photo\.jpg$/),
    });

    if (!attachment) throw new Error("expected one downloaded attachment");
    const savedFile = join(
      workingDir,
      officeKey(createOfficeAddress("telegram", "123")),
      attachment.workspaceFile,
    );
    expect(existsSync(savedFile)).toBe(true);
    expect(readFileSync(savedFile)).toEqual(Buffer.from([1, 2, 3, 4]));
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
    message: {
      message_id: 500,
      date: 1,
      chat,
      reply_markup: keyboard,
      reply_to_message: { message_id: 41, date: 1, chat, reply_to_message: undefined },
    },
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
    const sendRichMessage = vi.fn().mockResolvedValue(makeMessage({ message_id: 500 }));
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
    const responder = createTelegramResponder(event as never, bot);

    await responder.replaceResponse("Draft.", { final: true, suggestions: ["Make it shorter"] });
    await createTelegramResponder(event as never, bot).replaceResponse("Plain.", {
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

  test.each(["foreign sender", "bot sender", "matching human"])(
    "an ordinary private tap from a %s",
    async (source) => {
      const answerCallbackQuery = vi.fn().mockResolvedValue(true);
      const editMessageReplyMarkup = vi.fn().mockResolvedValue(true);
      const handler = makeHandler();
      const { bot, client } = await startBot(handler, workspace, {
        answerCallbackQuery,
        editMessageReplyMarkup,
      });
      const peer = 7;
      const keyboard = suggestedReplyKeyboard(["Draft again"], String(peer))!;
      const sender = {
        ...bob,
        id: source === "foreign sender" ? 8 : peer,
        is_bot: source === "bot sender",
      };
      await client.deliverCallbackQuery(tapOn(privateChat(peer), keyboard, 0, sender));
      await bot.stop();
      const accepted = source === "matching human";
      expect(answerCallbackQuery).toHaveBeenCalledWith("cb-1");
      expect(handler.handleEvent).toHaveBeenCalledTimes(accepted ? 1 : 0);
      expect(editMessageReplyMarkup).toHaveBeenCalledTimes(accepted ? 1 : 0);
      expect(
        existsSync(workspace.office(createOfficeAddress("telegram", String(peer))).logPath),
      ).toBe(accepted);
    },
  );

  test("an ordinary DM topic reply and its suffixless tap keep root context and topic delivery", async () => {
    const chat = privateChat(bob.id);
    const topic = { is_topic_message: true, message_thread_id: 7 } as const;
    const handler = makeHandler();
    const sendRichMessage = vi
      .fn()
      .mockResolvedValue(makeMessage({ chat, ...topic, message_id: 500 }));
    const ordinary = await startBot(handler, workspace, { sendRichMessage });
    try {
      await ordinary.client.deliverMessage(
        makeMessage({ chat, ...topic, from: bob, text: "Draft" }),
      );
      await vi.waitFor(() => expect(handler.handleEvent).toHaveBeenCalledOnce());
      expect(handledEvent(handler).sessionKey).toBe("8");
      const responder = vi.mocked(handler.handleEvent).mock.calls[0]![2].responder;
      await responder.replaceResponse("Draft.", { final: true, suggestions: ["Shorter"] });
    } finally {
      await ordinary.bot.stop();
    }
    const keyboard = suggestedReplyKeyboard(["Shorter"], "8")!;
    expect(sendRichMessage.mock.calls[0]![2]).toEqual({
      message_thread_id: 7,
      reply_parameters: { message_id: 100 },
      reply_markup: keyboard,
    });
    const tap = tapOn(chat, keyboard, 0, bob);
    const personal = vi.fn().mockResolvedValue(undefined);
    const { bot, client } = await startBot(
      handler,
      workspace,
      {
        answerCallbackQuery: async () => true,
        editMessageReplyMarkup: async () => true as const,
        sendRichMessage,
      },
      { connect: (source) => source.install(personal) },
    );
    try {
      await client.deliverCallbackQuery({ ...tap, message: { ...tap.message!, ...topic } });
      await vi.waitFor(() => expect(handler.handleEvent).toHaveBeenCalledTimes(2));
      expect(handledEvent(handler, 1)).toMatchObject({ sessionKey: "8", text: "Shorter" });
      expect(personal).not.toHaveBeenCalled();
      const responder = vi.mocked(handler.handleEvent).mock.calls[1]![2].responder;
      await responder.replaceResponse("Done.", { final: true });
      expect(sendRichMessage.mock.calls[1]![2]).toEqual({
        message_thread_id: 7,
        reply_parameters: { message_id: 500 },
      });
    } finally {
      await bot.stop();
    }
  });

  test.each([undefined, 7])(
    "a private preview tap in topic %s stays ordinary and answers there",
    async (topic) => {
      const handler = makeHandler();
      const chat = privateChat(bob.id);
      const message = makeMessage({
        chat,
        message_id: 500,
        is_topic_message: topic ? true : undefined,
        message_thread_id: topic,
      });
      const editMessageText = vi.fn().mockResolvedValue(message);
      const sendRichMessage = vi.fn().mockResolvedValue({ ...message, message_id: 501 });
      const editMessageReplyMarkup = vi.fn().mockResolvedValue(true);
      const snapshots = officeInstallations(workspace, installSessionStorage);
      const journal = startTurnJournal(
        join(workingDir, "preview.sqlite"),
        snapshots.officeRecords,
        undefined,
        undefined,
        {
          disclosePrivateReply: (text) => text,
          planPrivateReply: (_, text) => [text],
        },
      );
      const commits: (() => Promise<void>)[] = [];
      const sessions: string[] = [];
      const { bot, client } = await startBot(
        handler,
        workspace,
        {
          getChat: vi.fn().mockResolvedValue(chat),
          answerCallbackQuery: vi.fn().mockResolvedValue(true),
          sendMessage: vi.fn().mockResolvedValue(message),
          editMessageText,
          editMessageReplyMarkup,
          sendRichMessage,
        },
        {
          connect(listener) {
            const source = { ...listener, evidence: snapshots.nativeIngress(listener.evidence) };
            return mountLiveReceipts({
              source,
              journal,
              ...createIdentity({
                evidence: source.evidence,
                hostRecords: journal.facts,
                clock: Date.now,
              }),
              queue: (commit) => commits.push(commit),
              async consume(_, run) {
                sessions.push(run.sessionKey);
                run.finalSuggestions!("Draft.", ["More formal"]);
                return "Draft.";
              },
            });
          },
        },
      );
      try {
        await client.deliverMessage({ ...message, message_id: 41, from: bob });
        await commits.shift()!();
        expect(sessions).toEqual([topic ? "8:topic-7" : "8"]);
        const tap = tapOn(chat, editMessageText.mock.calls[0]![3].reply_markup, 0, bob);
        if (topic)
          await client.deliverCallbackQuery({
            ...tap,
            message: { ...tap.message!, is_topic_message: true, message_thread_id: 9 },
          });
        await client.deliverCallbackQuery({
          ...tap,
          message: { ...tap.message!, is_topic_message: true, message_thread_id: undefined },
        });
        if (topic) await client.deliverCallbackQuery(tap);
        expect(editMessageReplyMarkup).not.toHaveBeenCalled();
        await client.deliverCallbackQuery({
          ...tap,
          message: {
            ...tap.message!,
            is_topic_message: message.is_topic_message,
            message_thread_id: topic,
          },
        });
        expect(commits).toHaveLength(0);
        expect(editMessageReplyMarkup).toHaveBeenCalledOnce();
        await vi.waitFor(() => expect(handler.handleEvent).toHaveBeenCalledOnce());
        expect(handledEvent(handler)).toMatchObject({
          sessionKey: sessions[0],
          text: "More formal",
          user: "8",
          ts: "tap:cb-1",
        });
        const responder = vi.mocked(handler.handleEvent).mock.calls[0]![2].responder;
        await responder.replaceResponse("Revised.", { final: true, suggestions: ["Shorter"] });
        expect(sendRichMessage).toHaveBeenCalledExactlyOnceWith(
          8,
          { markdown: "Revised." },
          {
            ...(topic ? { message_thread_id: 7, reply_parameters: { message_id: 500 } } : {}),
            reply_markup: suggestedReplyKeyboard(["Shorter"], topic ? "8:topic-7" : "8"),
          },
        );
      } finally {
        await bot.stop();
        journal.close();
      }
    },
  );

  test("a replayed forum tap starts once and addresses its failure notice to the tapped message", async () => {
    const handler = makeHandler();
    vi.mocked(handler.handleEvent).mockRejectedValue(new Error("setup failed"));
    const routes: unknown[] = [];
    const sendMessage = vi.fn().mockImplementation(async () => {
      const db = new DatabaseSync(join(workingDir, "replay.sqlite"), { readOnly: true });
      try {
        routes.push(db.prepare("SELECT thread, occurrence FROM replies").get());
      } finally {
        db.close();
      }
      return makeMessage({ chat: forum, message_id: 501, message_thread_id: 7 });
    });
    const tap = tapOn(forum, suggestedReplyKeyboard(["Again"], "-123:topic-7")!, 0, bob);
    for (let attempt = 0; attempt < 2; attempt++) {
      const replay = replayProbe(workingDir, handler);
      const { bot, client } = await startBot(
        handler,
        workspace,
        {
          answerCallbackQuery: async () => true,
          editMessageReplyMarkup: async () => true as const,
          sendMessage,
        },
        { connect: (source) => source.install(vi.fn()), public: replay.connectPublic },
      );
      try {
        await client.deliverCallbackQuery({
          ...tap,
          message: { ...tap.message!, is_topic_message: true, message_thread_id: 7 },
        });
      } finally {
        await bot.stop();
        replay.close();
      }
    }
    expect(handler.handleEvent).toHaveBeenCalledOnce();
    expect(handledEvent(handler).sessionKey).toBe("-123:topic-7");
    expect(sendMessage).toHaveBeenCalledExactlyOnceWith("-123", expect.any(String), {
      message_thread_id: 7,
      reply_parameters: { message_id: 500 },
    });
    expect(routes).toEqual([{ thread: "7", occurrence: "500" }]);
  });

  test("a tap in a group becomes the tapping person's message in the session it natively replies in", async () => {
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
      thread_ts: "41",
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

test("tapped reply truncation keeps a joined emoji whole", () => {
  const prefix = "x".repeat(123);
  expect(tappedKeyboard("A", prefix + "👩‍💻!").inline_keyboard[0]?.[0]?.text).toBe(
    "A: " + prefix + "…",
  );
});

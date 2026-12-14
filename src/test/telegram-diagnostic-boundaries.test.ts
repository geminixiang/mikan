import assert from "node:assert/strict";
import * as Sentry from "@sentry/node";
import type { BotFullInfo, Message } from "grammy/types";
import { onTestFinished, test } from "vitest";
import { CompactCommandHandler } from "../adapters/commands/compact.js";
import type { CommandContext } from "../adapters/commands/types.js";
import { TelegramMessagingBot } from "../adapters/telegram/bot.js";
import type { TelegramClient, TelegramUpdateHandler } from "../adapters/telegram/types.js";
import type { PublicConnection } from "../adapters/types.js";
import { createSentryInitOptions } from "../observability/sentry.js";
import { connectOfficeRecords } from "../office/scope.js";
import { createConversationRuntime } from "../runtime/conversation-runtime.js";
import type { MessagingBot, RunnerFactory } from "../runtime/types.js";
import { ComputerProvisioningFailure } from "../sandbox/provisioning-failure.js";

const raw = "synthetic operations detail 453";
const deep = "synthetic nested detail 453";
const safeRunReply = "Could not complete the request. Please reply to retry or revise it.";
const failure = () => new Error(raw, { cause: new Error(deep) });
const noop = async () => {};
const unexpected = async (): Promise<never> => {
  throw Error("Unexpected Telegram API call in fixture");
};
const adminTokenStore = {
  create() {
    throw Error("Unexpected link request");
  },
};
const chat = { id: -123, type: "group", title: "Fixture" } as const;
const address = { platform: "telegram", conversationId: String(chat.id) } as const;
const botUser: BotFullInfo = {
  id: 6,
  first_name: "Fixture",
  username: "fixture_bot",
  is_bot: true,
  can_join_groups: false,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
  supports_guest_queries: false,
  needs_inline_query_location: false,
  supports_join_request_queries: false,
  can_connect_to_business: false,
  has_main_web_app: false,
  has_topics_enabled: false,
  allows_users_to_create_topics: false,
  has_topic_sidebar: false,
  can_manage_bots: false,
};

function capture() {
  const logs: string[] = [],
    events: Sentry.Event[] = [];
  const previous = console.log;
  console.log = (...args: unknown[]) => logs.push(args.join(" "));
  let transported = 0;
  const options = createSentryInitOptions("https://fixture@example.invalid/1", true);
  Sentry.init({
    ...options,
    defaultIntegrations: false,
    integrations: [Sentry.linkedErrorsIntegration()],
    enableLogs: false,
    tracesSampleRate: 0,
    transport: () => ({
      send: async (envelope) => {
        transported += envelope[1].filter(([header]) => header.type === "event").length;
        return { statusCode: 200 };
      },
      flush: async () => true,
    }),
    beforeSend(event, hint) {
      const ready = options.beforeSend(event, hint);
      if (ready) events.push(ready);
      return ready;
    },
  });
  onTestFinished(async () => {
    console.log = previous;
    await Sentry.close(1000);
  });
  return {
    logs,
    async sent() {
      assert(await Sentry.flush(1000));
      assert.equal(transported, events.length);
      return events;
    },
  };
}

interface FixtureOptions {
  runnerFactory?: RunnerFactory;
  failDelivery?: () => Error | undefined;
  onPollingFailure?: (error: Error) => void;
  canClaim?: boolean;
  commandScope?: boolean;
}
async function fixture(options: FixtureOptions = {}) {
  const commands = new Map<string, TelegramUpdateHandler>();
  const updates = new Map<string, TelegramUpdateHandler>();
  let failPolling: (reason: unknown) => void = () => {
    throw Error("Polling not started");
  };
  const polling = new Promise<void>((_resolve, reject) => {
    failPolling = reject;
  });
  const attempts: string[] = [],
    posted: string[] = [];
  let wireId = 100,
    accepted = 0;
  const client: TelegramClient = {
    start: () => polling,
    stop: noop,
    catch() {},
    command(name, fn) {
      commands.set(name, fn);
    },
    on(name, fn) {
      updates.set(name, fn);
    },
    api: {
      getMe: async () => botUser,
      setMyCommands: async () => true,
      sendChatAction: async () => true,
      setMessageReaction: async () => true,
      editMessageText: unexpected,
      editMessageReplyMarkup: unexpected,
      answerCallbackQuery: unexpected,
      sendMessage: unexpected,
      deleteMessage: unexpected,
      sendDocument: unexpected,
      getFile: unexpected,
      async sendRichMessage(id, rich) {
        assert.equal(Number(id), chat.id);
        const body = JSON.stringify(rich);
        attempts.push(body);
        const rejected = options.failDelivery?.();
        if (rejected) throw rejected;
        posted.push(body);
        return { message_id: ++wireId, date: 1, chat, rich_message: { blocks: [] } };
      },
    },
  };
  let connectPublic: PublicConnection | undefined;
  const runtime = createConversationRuntime(
    {
      models: { find: () => undefined },
      adminTokenStore,
      sessionViewTokenStore: adminTokenStore,
      runnerFactory: options.runnerFactory ?? unexpected,
    },
    undefined,
    (connect) => {
      connectPublic = (source) =>
        connect(
          source.lookup,
          () => options.canClaim !== false,
          options.commandScope ? connectOfficeRecords : undefined,
          noop,
        );
    },
  );
  const bot = new TelegramMessagingBot(runtime, {
    token: "fixture",
    client,
    connectPublic,
    onPollingFailure: options.onPollingFailure,
    installIntake: (inspect) => (handle) => {
      const record = inspect(handle);
      assert(record);
      accepted++;
      return (proof) => {
        const id = record.replyId(proof);
        assert(id);
        return { id, append() {} };
      };
    },
  });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await bot.stop();
    await runtime.shutdown();
  };
  onTestFinished(close);
  await bot.start();
  return {
    attempts,
    posted,
    close,
    accepted: () => accepted,
    rejectPolling(error: unknown) {
      failPolling(error);
    },
    async input(text: string, command?: string) {
      const handler = command ? commands.get(command) : updates.get("message");
      assert(handler);
      const message: Message = {
        message_id: 10,
        date: Math.ceil(Date.now() / 1000) + 3,
        chat,
        from: { id: 1, is_bot: false, first_name: "Fixture" },
        text,
      };
      await handler({ update: { update_id: 10 }, message, callbackQuery: undefined });
      await turn();
      await close();
    },
  };
}

const turn = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
const tags = (events: readonly Sentry.Event[]) =>
  events.map((event) => `${String(event.tags?.error_surface)}:${String(event.tags?.operation)}`);
function privateBits(text: string) {
  return { raw: text.includes(raw), cause: text.includes(deep) };
}

for (const [label, custom, stopped] of [
  ["default", false, false],
  ["custom", true, false],
  ["retired", true, true],
] as const) {
  test(`polling ${label} preserves lifecycle without leaking in the default warning`, async () => {
    const { logs, sent } = capture();
    const error = failure();
    const delivered: Error[] = [];
    const f = await fixture({
      onPollingFailure: custom
        ? (e) => {
            delivered.push(e);
          }
        : undefined,
    });
    if (stopped) await f.close();
    f.rejectPolling(error);
    await turn();
    assert.equal(f.attempts.length, 0);
    assert.equal((await sent()).length, 0);
    assert.equal(delivered.length, custom && !stopped ? 1 : 0);
    if (custom && !stopped) assert.equal(delivered[0], error);
    assert.equal(logs.filter((x) => x.includes("Telegram polling error")).length, custom ? 0 : 1);
    assert.deepEqual(privateBits(logs.join("\n")), { raw: false, cause: false });
  });
}

for (const kind of ["message-run-fallback", "command-response-fault"] as const) {
  test(`${kind} retains the operation in Sentry without the rejected transport exception`, async () => {
    const { logs, sent } = capture();
    let compacts = 0,
      runs = 0;
    const error = failure();
    const f = await fixture({
      failDelivery: () => error,
      commandScope: kind === "command-response-fault",
      runnerFactory: async () => ({
        async run() {
          runs++;
          throw Error("fixture primary run rejected");
        },
        async compact() {
          compacts++;
          return { compacted: false };
        },
        dispose: noop,
        syncChatHistory: noop,
      }),
    });
    if (kind === "message-run-fallback") await f.input("@fixture_bot synthetic request");
    else await f.input("/compact", "compact");
    assert.equal(f.accepted(), 1, kind + " intake");
    assert.equal(runs, Number(kind === "message-run-fallback"), kind + " runs");
    assert.equal(compacts, Number(kind === "command-response-fault"), kind + " compacts");
    assert.equal(f.attempts.length, 1, kind + " attempts");
    assert.equal(f.posted.length, 0);
    assert(
      f.attempts[0]?.includes(
        kind === "message-run-fallback" ? safeRunReply : "Nothing to compact yet",
      ),
    );
    const events = await sent();
    const expected =
      kind === "message-run-fallback"
        ? ["agent_run:run", "chat_response:replace_response"]
        : ["chat_response:respond_diagnostic"];
    assert.deepEqual(tags(events), expected);
    const transport = events.at(-1);
    assert.equal(transport?.tags?.platform, "telegram");
    assert.deepEqual(privateBits(logs.join("\n")), { raw: false, cause: false });
    assert.deepEqual(privateBits(JSON.stringify(transport)), { raw: false, cause: false });
    assert.deepEqual(
      transport?.exception?.values?.map((x) => x.value),
      ["Chat response failed"],
    );
  });
}

for (const kind of ["failure", "provisioning", "success", "unclaimed"] as const) {
  test(`command-compact ${kind} posts only the intended guidance`, async () => {
    const { sent } = capture();
    let compacts = 0;
    const f = await fixture({
      canClaim: kind !== "unclaimed",
      commandScope: true,
      runnerFactory: async () => ({
        run: unexpected,
        dispose: noop,
        syncChatHistory: noop,
        async compact(instructions) {
          compacts++;
          assert.equal(instructions, "preserve decisions");
          if (kind === "failure") throw failure();
          if (kind === "provisioning") throw new ComputerProvisioningFailure({ cause: failure() });
          return { compacted: true, tokensBefore: 100, tokensAfter: 25 };
        },
      }),
    });
    await f.input("/compact preserve decisions", "compact");
    assert.equal(f.accepted(), 1);
    assert.equal(compacts, Number(kind !== "unclaimed"));
    assert.equal(f.attempts.length, compacts);
    assert.equal(f.posted.length, compacts);
    assert.equal((await sent()).length, 0);
    const written = f.posted.join("\n");
    assert.deepEqual(privateBits(written), { raw: false, cause: false });
    if (kind === "failure")
      assert(
        written.includes("If a run is in progress, wait for it to finish before trying again."),
      );
    if (kind === "provisioning") assert(written.includes(ComputerProvisioningFailure.notice));
    if (kind === "success")
      assert(written.includes("Earlier messages stay in the session history."));
  });
}

test("a rejecting compact summary uses only one existing fallback and preserves its rejection", async () => {
  let compacts = 0;
  const diagnostics: string[] = [];
  const final = failure();
  const bot: MessagingBot = {
    start: noop,
    stop: noop,
    postMessage: unexpected,
    updateMessage: unexpected,
    conversationKindOf: () => "shared",
    getMessagingInfo: () => ({ name: "telegram", formattingGuide: "", channels: [], users: [] }),
  };
  const context: CommandContext = {
    bot,
    platform: "telegram",
    address,
    conversationId: address.conversationId,
    sessionKey: address.conversationId,
    commandText: "/compact",
    privateConversation: false,
    directConversation: false,
    verifiedMessage: true,
    platformUserId: "1",
    messagingInfo: { name: "telegram", formattingGuide: "", channels: [], users: [] },
    services: {
      adminTokenStore,
      runtime: {
        async handleCompactCommand() {
          compacts++;
          return { compacted: false };
        },
        refreshConversation: () => false,
      },
    },
    responder: {
      setTyping: noop,
      setWorking: noop,
      async respondDiagnostic(text) {
        diagnostics.push(text);
        throw diagnostics.length === 1 ? failure() : final;
      },
    },
  };
  await assert.rejects(new CompactCommandHandler().tryHandle(context), (error) => error === final);
  assert.equal(compacts, 1);
  assert.equal(diagnostics.length, 2);
  assert(diagnostics[0]?.includes("Nothing to compact yet"));
  assert.deepEqual(privateBits(diagnostics[1] ?? ""), { raw: false, cause: false });
  assert(diagnostics[1]?.includes("Could not send the compact result."));
});

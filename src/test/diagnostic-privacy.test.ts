import assert from "node:assert/strict";
import * as Sentry from "@sentry/node";
import { Api, BotError, Context } from "grammy";
import { onTestFinished, test } from "vitest";
import { TelegramMessagingBot } from "../adapters/telegram/bot.js";
import type { TelegramClient } from "../adapters/telegram/types.js";
import { createSentryInitOptions } from "../observability/sentry.js";
import { createConversationRuntime } from "../runtime/conversation-runtime.js";
import type {
  ConversationContext,
  ConversationEvent,
  MessagingBot,
  RunnerFactory,
} from "../runtime/types.js";
import { ComputerProvisioningFailure } from "../sandbox/provisioning-failure.js";

import { ProjectUnavailable } from "../sandbox/project-error.js";
import { startFailureNotice } from "../runtime/turn-start-error.js";

test("SSH setup failure reaches chat without transport diagnostics or a fallback promise", async () => {
  const failure = new ProjectUnavailable({ cause: Error("sensitive-host-detail") });

  assert.equal(startFailureNotice(failure), ProjectUnavailable.notice);
  const { submit } = ordinaryConversation(async () => ({
    async run() {
      throw failure;
    },
    compact: async () => ({ compacted: false }),
    async syncChatHistory() {},
    dispose: noop,
  }));
  await assert.rejects(submit(), (error) => error === failure);
});

const mainMarker = "synthetic inventory narrative 449";
const causeMarker = "synthetic internal nested narrative 449";
const noop = async () => {};

function capture() {
  const logs: string[] = [];
  const events: Sentry.Event[] = [];
  let sent = 0;
  Sentry.init({
    ...createSentryInitOptions("https://fixture@example.invalid/1", true),
    defaultIntegrations: false,
    integrations: [Sentry.linkedErrorsIntegration()],
    enableLogs: false,
    tracesSampleRate: 0,
    transport: () => ({
      send: async (envelope) => {
        sent += envelope[1].filter(([header]) => header.type === "event").length;
        return { statusCode: 200 };
      },
      flush: async () => true,
    }),
    beforeSend(event, hint) {
      const sanitized = createSentryInitOptions().beforeSend(event, hint);
      if (sanitized) events.push(sanitized);
      return sanitized;
    },
  });
  const consoleLog = console.log;
  console.log = (...args: unknown[]) => logs.push(args.join(" "));
  onTestFinished(async () => {
    console.log = consoleLog;
    await Sentry.close(1000);
  });
  return { logs, events, sent: () => sent };
}

function ordinaryConversation(runnerFactory: RunnerFactory) {
  const unavailableLink = {
    create() {
      throw Error("Unexpected link in an ordinary run");
    },
  };
  const runtime = createConversationRuntime({
    adminTokenStore: unavailableLink,
    sessionViewTokenStore: unavailableLink,
    models: { find: () => undefined },
    runnerFactory,
  });
  onTestFinished(() => runtime.shutdown());
  const address = { platform: "slack", conversationId: "C449" } as const;
  const event: ConversationEvent = {
    type: "message",
    address,
    conversationKind: "shared",
    ts: "1000.1",
    user: "U449",
    text: "Synthetic request",
    sessionKey: "C449",
  };
  const replies: string[] = [];
  const context: ConversationContext = {
    address,
    message: {
      address,
      id: event.ts,
      sessionKey: "C449",
      conversationKind: "shared",
      userId: "U449",
      text: event.text,
    },
    responder: {
      respond: noop,
      async replaceResponse(text) {
        replies.push(text);
      },
      respondDiagnostic: noop,
      setTyping: noop,
      setWorking: noop,
      uploadFile: noop,
      deleteResponse: noop,
    },
    platform: { name: "slack", formattingGuide: "", channels: [], users: [] },
  };
  const bot: MessagingBot = {
    start: noop,
    stop: noop,
    postMessage: async () => "1000.2",
    updateMessage: noop,
    conversationKindOf: () => "shared",
    getMessagingInfo: () => context.platform,
  };
  return {
    replies,
    submit(ts = event.ts) {
      return runtime.handleEvent({ ...event, ts }, bot, {
        ...context,
        message: { ...context.message, id: ts },
      });
    },
  };
}

for (const fault of ["factory", "history", "run", "provisioning"] as const) {
  test(`runtime ${fault} retains error behavior without exporting exception content`, async () => {
    const { logs, events, sent } = capture();
    const cause = new Error(causeMarker);
    const failure =
      fault === "provisioning"
        ? new ComputerProvisioningFailure({ cause })
        : new Error(mainMarker, { cause });
    const setup = fault === "factory" || fault === "history";
    let active = true;
    let runs = 0;
    const { submit, replies } = ordinaryConversation(async () => {
      if (active && fault === "factory") throw failure;
      return {
        async run(_message, reply) {
          runs++;
          if (active) throw failure;
          await reply.replaceResponse("Recovered on the next turn", { final: true });
          return { stopReason: "stop" };
        },
        compact: async () => ({ compacted: false }),
        async syncChatHistory() {
          if (active && fault === "history") throw failure;
        },
        dispose: noop,
      };
    });
    if (setup || fault === "provisioning")
      await assert.rejects(submit(), (error) => error === failure);
    else await submit();
    assert.equal(runs, setup ? 0 : 1);
    assert.deepEqual(
      replies,
      fault === "run"
        ? ["Could not complete the request. Please reply to retry or revise it."]
        : [],
    );
    active = false;
    await submit("1000.3");
    assert.equal(runs, setup ? 1 : 2);
    assert.equal(replies.at(-1), "Recovered on the next turn");
    assert(await Sentry.flush(1000));
    assert.equal(events.length, 1);
    assert.equal(sent(), 1);
    const [event] = events;
    assert.equal(event?.tags?.error_surface, setup ? "session_setup" : "agent_run");
    assert.equal(event?.tags?.operation, setup ? "get_or_create_state" : "run");
    const values = event?.exception?.values?.map((x) => x.value) ?? [];
    const telemetry = JSON.stringify(event);
    const logText = logs.join("\n");
    if (!setup) assert(logText.includes("[C449] Run error"));
    const observed = {
      topInLog: logText.includes(mainMarker),
      causeInLog: logText.includes(causeMarker),
      topInTelemetry: telemetry.includes(mainMarker),
      causeInTelemetry: telemetry.includes(causeMarker),
      provisioningNoticeInTelemetry: values.includes(ComputerProvisioningFailure.notice),
      expectedDiagnostic: values.includes(
        setup ? "Session setup failed" : "Conversation run failed",
      ),
    };
    assert.deepEqual(observed, {
      topInLog: false,
      causeInLog: false,
      topInTelemetry: false,
      causeInTelemetry: false,
      provisioningNoticeInTelemetry: false,
      expectedDiagnostic: true,
    });
  });
}

function telegramCatch() {
  const notCalled = async (): Promise<never> => {
    throw Error("Unexpected Telegram API call");
  };
  let catchUpdate: Parameters<TelegramClient["catch"]>[0] | undefined;
  const client: TelegramClient = {
    api: {
      getMe: notCalled,
      getFile: notCalled,
      setMyCommands: notCalled,
      setMessageReaction: notCalled,
      editMessageText: notCalled,
      editMessageReplyMarkup: notCalled,
      answerCallbackQuery: notCalled,
      sendRichMessage: notCalled,
      sendMessage: notCalled,
      deleteMessage: notCalled,
      sendChatAction: notCalled,
      sendDocument: notCalled,
    },
    catch(handler) {
      catchUpdate = handler;
    },
    start: notCalled,
    stop: noop,
    command() {},
    on() {},
  };
  const bot = new TelegramMessagingBot(
    {
      isRunning: () => false,
      getRunningSessions: () => [],
      handleEvent: notCalled,
      handleStop: notCalled,
      forceStop: notCalled,
    },
    { token: "fixture", client },
  );
  onTestFinished(() => bot.stop());
  assert(catchUpdate);
  return catchUpdate;
}

test("Telegram update failure logs the boundary, not the grammY exception", () => {
  const { logs } = capture();
  const catchUpdate = telegramCatch();
  const ctx = new Context({ update_id: 449 }, new Api("fixture"), {
    id: 449,
    is_bot: true,
    first_name: "Fixture",
    username: "fixture_bot",
    can_join_groups: false,
    can_read_all_group_messages: false,
    supports_inline_queries: false,
    needs_inline_query_location: false,
    supports_join_request_queries: false,
    supports_guest_queries: false,
    can_connect_to_business: false,
    has_main_web_app: false,
    has_topics_enabled: false,
    allows_users_to_create_topics: false,
    has_topic_sidebar: false,
    can_manage_bots: false,
  });
  catchUpdate(new BotError(new Error(mainMarker, { cause: new Error(causeMarker) }), ctx));
  const logText = logs.join("\n");
  assert(logText.includes("Telegram error"));
  assert.deepEqual(
    { topInLog: logText.includes(mainMarker), causeInLog: logText.includes(causeMarker) },
    { topInLog: false, causeInLog: false },
  );
});

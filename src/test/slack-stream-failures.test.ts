import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebClient } from "@slack/web-api";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { SlackMessagingBot } from "../adapters/slack/bot.js";
import { createSlackResponder } from "../adapters/slack/context.js";
import { privateSlackStream } from "../adapters/slack/private-stream.js";
import type { SlackEvent } from "../adapters/slack/types.js";
import { createOfficeAddress } from "../office/index.js";
import { SLACK_STREAM_TEXT_LIMIT, fakeSlack, type SlackFault } from "./fixtures/fake-slack.js";
import { slackReceiptJournal } from "./workspace-fixture.js";

const CHANNEL = "C001";
const FINAL = "Draft extended to the end";
const refused = (error: string): [string, SlackFault] => [
  error,
  { reply: { error }, applied: false },
];
const rateLimits: [string, SlackFault][] = [
  ["HTTP 429", { reply: { status: 429 }, applied: false }],
  refused("rate_limited"),
];
const unknownOutcomes: [string, SlackFault][] = [
  ["a request that never reaches Slack", { reply: "dropped", applied: false }],
  ["a lost acknowledgement", { reply: "dropped", applied: true }],
  ["HTTP 500 before Slack acts", { reply: { status: 500 }, applied: false }],
  ["HTTP 500 after Slack acts", { reply: { status: 500 }, applied: true }],
  ["fatal_error before Slack acts", { reply: { error: "fatal_error" }, applied: false }],
  ["fatal_error after Slack acts", { reply: { error: "fatal_error" }, applied: true }],
  ["internal_error before Slack acts", { reply: { error: "internal_error" }, applied: false }],
  ["internal_error after Slack acts", { reply: { error: "internal_error" }, applied: true }],
];
const stopFaults: [string, SlackFault][] = [
  ...[
    "message_not_found",
    "message_not_owned_by_app",
    "channel_not_found",
    "is_archived",
    "not_in_channel",
    "service_unavailable",
    "request_timeout",
    "ratelimited",
    "token_revoked",
  ].map(refused),
  ...unknownOutcomes,
];
const appendFaults: [string, SlackFault][] = [
  ...[
    "stopped_by_user",
    "msg_too_long",
    "streaming_mode_mismatch",
    "messaging_processing_failed",
  ].map(refused),
  ...stopFaults,
];

async function settled(work: Promise<unknown>): Promise<void> {
  const waiting = Symbol("waiting");
  const tick = vi.advanceTimersByTimeAsync(1000).then(() => waiting);
  const first = await Promise.race([work, tick]);
  await tick;
  if (first === waiting) return settled(work);
}

async function threadReply(slack: ReturnType<typeof fakeSlack>) {
  vi.useFakeTimers();
  const dir = mkdtempSync(join(tmpdir(), "slack-stream-failures-"));
  onTestFinished(() => {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });
  const closedWhileStreaming: boolean[] = [];
  const socket = { on: () => socket, start: async () => {}, disconnect: async () => {} };
  const handler = {
    isRunning: () => false,
    getRunningSessions: () => [],
    handleEvent: async () => {},
    handleStop: async () => {},
    forceStop: async () => {},
  };
  const bot = new SlackMessagingBot(handler, {
    appToken: "test",
    botToken: "test",
    receiptJournal: slackReceiptJournal(dir),
    socket,
    fetch: slack.fetch,
    channelStreams: {
      opened: () => {},
      closed: () => closedWhileStreaming.push(slack.shown().some((message) => message.streaming)),
      pending: () => [],
    },
  });
  await bot.start();
  onTestFinished(() => bot.stop());
  const event: SlackEvent = {
    type: "mention",
    address: createOfficeAddress("slack", CHANNEL),
    channel: CHANNEL,
    conversationKind: "shared",
    ts: "1000.0001",
    user: "U001",
    text: "hello",
  };
  const responder = createSlackResponder(event, bot, { replyMode: "thread" });
  return {
    closedWhileStreaming,
    show: async (text: string) => {
      vi.advanceTimersByTime(300_001);
      await settled(responder.replaceResponse(text));
    },
    stopWorking: () => settled(responder.setWorking(false)),
    finish: async () => {
      await settled(responder.replaceResponse(FINAL, { final: true }).catch(() => undefined));
      await settled(responder.setWorking(false));
    },
  };
}

function expectOneClosedFinalReply(
  slack: ReturnType<typeof fakeSlack>,
  closedWhileStreaming: boolean[],
) {
  expect(slack.shown()).toEqual([{ text: FINAL, streaming: false }]);
  expect(closedWhileStreaming).toEqual([false]);
}

describe("a Slack thread reply whose native stream fails", () => {
  test("ends complete after the stream expires before the next append", async () => {
    const slack = fakeSlack();
    const reply = await threadReply(slack);
    await reply.show("Draft");
    slack.expire();
    await reply.show("Draft extended");
    await reply.finish();
    expectOneClosedFinalReply(slack, reply.closedWhileStreaming);
  });

  test("ends complete after the stream expires before it is stopped", async () => {
    const slack = fakeSlack();
    const reply = await threadReply(slack);
    await reply.show("Draft");
    slack.expire();
    await reply.finish();
    expectOneClosedFinalReply(slack, reply.closedWhileStreaming);
  });

  test.each([...appendFaults, ...rateLimits])(
    "ends complete after an append meets %s",
    async (_, fault) => {
      const slack = fakeSlack();
      const reply = await threadReply(slack);
      await reply.show("Draft");
      slack.fail("chat.appendStream", fault);
      await reply.show("Draft extended");
      await reply.finish();
      expectOneClosedFinalReply(slack, reply.closedWhileStreaming);
    },
  );

  test.each([...appendFaults, ...rateLimits])(
    "ends complete after the final append meets %s",
    async (_, fault) => {
      const slack = fakeSlack();
      const reply = await threadReply(slack);
      await reply.show("Draft");
      slack.fail("chat.appendStream", fault);
      await reply.finish();
      expectOneClosedFinalReply(slack, reply.closedWhileStreaming);
    },
  );

  test.each([...stopFaults, ...rateLimits])(
    "ends complete after the final stop meets %s",
    async (_, fault) => {
      const slack = fakeSlack();
      const reply = await threadReply(slack);
      await reply.show(FINAL);
      slack.fail("chat.stopStream", fault);
      await reply.finish();
      expectOneClosedFinalReply(slack, reply.closedWhileStreaming);
    },
  );

  test.each(stopFaults)(
    "ends complete once the work ends after both final stops meet %s",
    async (_, fault) => {
      const slack = fakeSlack();
      const reply = await threadReply(slack);
      await reply.show("Draft");
      slack.fail("chat.stopStream", fault, fault);
      await reply.finish();
      expectOneClosedFinalReply(slack, reply.closedWhileStreaming);
    },
  );

  test.each([...stopFaults, ...rateLimits])(
    "ends complete after the stop before a rewrite meets %s",
    async (_, fault) => {
      const slack = fakeSlack();
      const reply = await threadReply(slack);
      await reply.show("Draft");
      slack.fail("chat.stopStream", fault);
      await reply.show("Rewritten draft");
      await reply.finish();
      expectOneClosedFinalReply(slack, reply.closedWhileStreaming);
    },
  );

  test.each([...stopFaults, ...rateLimits])(
    "ends complete after an append is lost and the stop meets %s",
    async (_, fault) => {
      const slack = fakeSlack();
      const reply = await threadReply(slack);
      await reply.show("Draft");
      slack.fail("chat.appendStream", { reply: "dropped", applied: true });
      slack.fail("chat.stopStream", fault);
      await reply.show("Draft extended");
      await reply.finish();
      expectOneClosedFinalReply(slack, reply.closedWhileStreaming);
    },
  );

  test.each(stopFaults)("records no closure when the only stop meets %s", async (_, fault) => {
    const slack = fakeSlack();
    const reply = await threadReply(slack);
    await reply.show("Draft");
    slack.fail("chat.stopStream", fault);
    await reply.stopWorking();
    expect(slack.shown()).toEqual([{ text: "Draft", streaming: !fault.applied }]);
    expect(reply.closedWhileStreaming).toEqual([]);
  });

  test("shows a first view longer than one stream in one message", async () => {
    const slack = fakeSlack();
    const reply = await threadReply(slack);
    const long = `${"x".repeat(SLACK_STREAM_TEXT_LIMIT - 1)}\n\nEND`;
    await reply.show(long);
    await reply.stopWorking();
    expect(slack.shown()).toEqual([{ text: long, streaming: false }]);
  });
});

describe("a private Slack stream", () => {
  function privateStream(slack: ReturnType<typeof fakeSlack>) {
    const web = new WebClient("xoxb-test", { retryConfig: { retries: 0 }, fetch: slack.fetch });
    return privateSlackStream({
      channel: "D001",
      thread: "1",
      peer: "U001",
      installation: "T001",
      current: () => true,
      reserve: () => true,
      chunks: (text) => [text],
      apiCall: web.apiCall.bind(web),
    });
  }

  test.each([...appendFaults, ...rateLimits])(
    "reports an append that meets %s without repeating it",
    async (_, fault) => {
      const slack = fakeSlack();
      const stream = await privateStream(slack).start("Draft", () => true);
      slack.fail("chat.appendStream", fault);
      await expect(stream.append(" extended")).rejects.toThrow();
      expect(slack.calls).toEqual(["chat.startStream", "chat.appendStream"]);
      expect(slack.shown()).toEqual([
        { text: fault.applied ? "Draft extended" : "Draft", streaming: true },
      ]);
    },
  );

  test("reports an append to an expired stream", async () => {
    const slack = fakeSlack();
    const stream = await privateStream(slack).start("Draft", () => true);
    slack.expire();
    await expect(stream.append(" extended")).rejects.toMatchObject({
      data: { error: "message_not_in_streaming_state" },
    });
    expect(slack.shown()).toEqual([{ text: "Draft", streaming: false }]);
  });

  test.each([...stopFaults, ...rateLimits])(
    "does not count a stop that meets %s as closed",
    async (_, fault) => {
      const slack = fakeSlack();
      const stream = privateStream(slack);
      const { message } = await stream.start("Draft", () => true);
      slack.fail("chat.stopStream", fault);
      await expect(stream.stop(message)).rejects.toThrow();
      expect(slack.calls).toEqual(["chat.startStream", "chat.stopStream"]);
    },
  );

  test("does not count an HTTP error naming the ended state as closed", async () => {
    const slack = fakeSlack();
    const stream = privateStream(slack);
    const { message } = await stream.start("Draft", () => true);
    slack.fail("chat.stopStream", {
      reply: { error: "message_not_in_streaming_state", status: 500 },
      applied: false,
    });
    await expect(stream.stop(message)).rejects.toMatchObject({ code: "slack_webapi_http_error" });
    expect(slack.shown()).toEqual([{ text: "Draft", streaming: true }]);
  });

  test("counts a stop as closed once Slack confirms the stream already ended", async () => {
    const slack = fakeSlack();
    const stream = privateStream(slack);
    const { message } = await stream.start("Draft", () => true);
    slack.expire();
    await expect(stream.stop(message)).resolves.toBeUndefined();
    expect(slack.calls).toEqual(["chat.startStream", "chat.stopStream"]);
  });
});

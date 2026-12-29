import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebAPIPlatformError, WebAPIRateLimitedError, WebClient } from "@slack/web-api";
import { assert, describe, expect, onTestFinished, test, vi } from "vitest";
import { SlackMessagingBot } from "../adapters/slack/bot.js";
import { rejectedWrite } from "../adapters/slack/confirm-delivery.js";
import { createSlackResponder } from "../adapters/slack/context.js";
import { privateSlackStream, stopSlackStream } from "../adapters/slack/private-stream.js";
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

test("only a definite Slack rejection permits another write", () => {
  expect(rejectedWrite(new WebAPIRateLimitedError(1))).toBe(true);
  for (const error of [
    "invalid_auth",
    "ekm_access_denied",
    "restricted_action_non_threadable_channel",
    "restricted_action_read_only_channel",
    "restricted_action_thread_locked",
    "restricted_action_thread_only_channel",
    "posting_to_channel_denied",
    "send_on_behalf_not_allowed",
    "team_access_not_granted",
    "two_factor_setup_required",
    "missing_scope",
    "is_archived",
    "channel_not_found",
    "invalid_blocks",
    "msg_too_long",
  ]) {
    const data = { ok: false, error };
    expect(rejectedWrite(new WebAPIPlatformError(data))).toBe(true);
    expect(rejectedWrite(Object.assign(new Error(error), { data }))).toBe(false);
    expect(rejectedWrite(new WebAPIPlatformError({ ok: true, error }))).toBe(false);
  }
  for (const error of [
    "internal_error",
    "thread_not_found",
    "block_mismatch",
    "streaming_state_conflict",
    "fatal_error",
    "request_timeout",
    "restricted_action_unknown",
    "some_new_error",
  ]) {
    expect(rejectedWrite(new WebAPIPlatformError({ ok: false, error }))).toBe(false);
  }
});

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
  const finishHistory = vi.fn();
  const responder = createSlackResponder(event, bot, {
    replyMode: "thread",
    history: { post: (send) => send(), finish: finishHistory },
  });
  return {
    closedWhileStreaming,
    finishHistory,
    responder,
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
  test("a different overflow can be delivered but not certified beside an unconfirmed tail", async () => {
    const slack = fakeSlack();
    const reply = await threadReply(slack);
    await reply.show("Draft");
    slack.fail("chat.postMessage", { reply: "dropped", applied: true });
    for (const marker of ["A", "B"]) {
      slack.fail("chat.update", refused("msg_too_long")[1]);
      const text = marker.repeat(3000) + `tail ${marker}`;
      await expect(reply.responder.replaceResponse(text, { final: true })).rejects.toThrow();
    }
    expect(
      slack
        .shown()
        .map((m) => m.text.slice(-6))
        .slice(1),
    ).toEqual(["tail A", "tail B"]);
    expect(slack.count("chat.postMessage")).toBe(2);
    expect(reply.finishHistory).not.toHaveBeenCalled();
  });

  test("an unconfirmed diagnostic is not repeated and a different notice still arrives", async () => {
    const slack = fakeSlack();
    const reply = await threadReply(slack);
    slack.fail("chat.postMessage", { reply: "dropped", applied: true });
    await reply.responder.respondDiagnostic("detail");
    await reply.responder.respondDiagnostic("detail");
    await reply.responder.respondDiagnostic("different");
    expect(slack.shown().map((m) => m.text)).toEqual(["detail", "different"]);
    expect(slack.count("chat.postMessage")).toBe(2);
  });

  test("cancellation closes a streamed code fence in the same message", async () => {
    const slack = fakeSlack();
    const reply = await threadReply(slack);
    await reply.show("```ts\nvalue");
    expect(slack.shown()).toEqual([{ text: "```ts\nvalue", streaming: true }]);
    await reply.stopWorking();
    expect(slack.shown()).toEqual([{ text: "```ts\nvalue\n```", streaming: false }]);
    expect(slack.count("chat.postMessage")).toBe(0);
    expect(slack.count("chat.update")).toBe(1);
  });

  test("a lost stop acknowledgement only repeats a payload-free close, not the final append", async () => {
    const slack = fakeSlack();
    const reply = await threadReply(slack);
    await reply.show("Draft");
    slack.fail("chat.stopStream", { reply: "dropped", applied: true });
    await reply.finish();
    expectOneClosedFinalReply(slack, reply.closedWhileStreaming);
    expect(slack.count("chat.appendStream")).toBe(1);
    expect(slack.count("chat.postMessage")).toBe(0);
    const stops = slack.fetch.mock.calls.filter(([url]) =>
      String(url).endsWith("/chat.stopStream"),
    );
    expect(stops).toHaveLength(2);
    for (const [, init] of stops) {
      const form = new URLSearchParams(String(init?.body));
      expect([...form.keys()].toSorted()).toEqual(["channel", "ts"]);
      expect(form.get("channel")).toBe(CHANNEL);
      expect(form.get("ts")).toBe("100.1");
    }
  });

  test("cancellation after expiry leaves no working suffix even if cleanup never reaches Slack", async () => {
    const slack = fakeSlack();
    const reply = await threadReply(slack);
    await reply.show("Draft");
    slack.expire();
    await reply.show("Draft extended");
    slack.fail("chat.update", { reply: "dropped", applied: false });
    await reply.stopWorking();
    expect(slack.shown()).toEqual([{ text: "Draft extended", streaming: false }]);
    expect(reply.closedWhileStreaming).toEqual([false]);
    expect(slack.count("chat.update")).toBe(1);
  });

  test.each(unknownOutcomes)(
    "does not replay a final edit after expiry on %s",
    async (_, fault) => {
      const slack = fakeSlack();
      const reply = await threadReply(slack);
      await reply.show("Draft");
      slack.expire();
      await reply.show("Draft extended");
      slack.fail("chat.update", fault);
      await expect(reply.responder.replaceResponse(FINAL, { final: true })).rejects.toThrow();
      await reply.stopWorking();
      expect(slack.shown()).toEqual([
        { text: fault.applied ? FINAL : "Draft extended", streaming: false },
      ]);
      expect(slack.count("chat.update")).toBe(2);
    },
  );

  test("an unconfirmed draft edit cannot mask a different final reply matching the earlier draft", async () => {
    const slack = fakeSlack();
    const reply = await threadReply(slack);
    await reply.show(FINAL);
    slack.expire();
    slack.fail("chat.update", { reply: "dropped", applied: true });
    await reply.show(`${FINAL} extra`);
    await reply.finish();
    expectOneClosedFinalReply(slack, reply.closedWhileStreaming);
    expect(slack.count("chat.startStream")).toBe(1);
    expect(slack.count("chat.postMessage")).toBe(0);
    expect(slack.count("chat.update")).toBe(2);
  });

  test("does not replay an interrupted final continuation during cleanup", async () => {
    const slack = fakeSlack();
    const reply = await threadReply(slack);
    await reply.show("Draft");
    slack.expire();
    slack.fail("chat.postMessage", { reply: "dropped", applied: true });
    const text = `${"x".repeat(36000)}END`;
    await expect(reply.responder.replaceResponse(text, { final: true })).rejects.toThrow();
    await reply.stopWorking();
    await expect(reply.responder.replaceResponse("Short", { final: true })).rejects.toThrow();
    expect(slack.count("chat.postMessage")).toBe(1);
    expect(slack.shown().map((message) => message.text.endsWith("END"))).toEqual([false, true]);
  });

  test.each(["chat.postMessage", "chat.update"])(
    "an unconfirmed %s does not resend without suggestions",
    async (method) => {
      const slack = fakeSlack();
      const reply = await threadReply(slack);
      if (method === "chat.update") await reply.show("Draft");
      slack.fail(method, { reply: "dropped", applied: true });
      await expect(
        reply.responder.replaceResponse(FINAL, { final: true, suggestions: ["More"] }),
      ).rejects.toThrow();
      await reply.stopWorking();
      expect(slack.count(method)).toBe(1);
      expect(slack.shown().map((message) => message.text.trim())).toEqual([FINAL]);
    },
  );

  test.each(["block_mismatch", "thread_not_found", "streaming_state_conflict"])(
    "a new post reporting %s is not repeated with or without buttons",
    async (error) => {
      const slack = fakeSlack();
      const reply = await threadReply(slack);
      slack.fail("chat.postMessage", { reply: { error }, applied: true });
      await expect(
        reply.responder.replaceResponse(FINAL, { final: true, suggestions: ["More"] }),
      ).rejects.toThrow();
      await expect(reply.responder.replaceResponse("Changed", { final: true })).rejects.toThrow();
      expect(slack.count("chat.postMessage")).toBe(1);
      expect(slack.shown().map((message) => message.text.trim())).toEqual([FINAL]);
    },
  );

  test("an unconfirmed stream start cannot create a suggested continuation after teardown", async () => {
    const slack = fakeSlack();
    const reply = await threadReply(slack);
    slack.fail("chat.startStream", { reply: "dropped", applied: true });
    await reply.show("Draft");
    await reply.responder.deleteResponse();
    await expect(
      reply.responder.replaceResponse("x".repeat(36000), { final: true, suggestions: ["More"] }),
    ).rejects.toThrow();
    expect(slack.count("chat.startStream")).toBe(1);
    expect(slack.count("chat.postMessage")).toBe(0);
    expect(slack.shown()).toEqual([{ text: "Draft", streaming: true }]);
  });

  test("a confirmed draft refusal does not block the final post", async () => {
    const slack = fakeSlack();
    const reply = await threadReply(slack);
    slack.fail("chat.startStream", refused("invalid_arguments")[1]);
    slack.fail("chat.postMessage", refused("invalid_blocks")[1]);
    await reply.show(FINAL);
    expect(slack.shown()).toEqual([]);
    await reply.responder.replaceResponse(FINAL, { final: true });
    expect(slack.shown()).toEqual([{ text: FINAL, streaming: false }]);
    expect(slack.count("chat.postMessage")).toBe(2);
  });

  test.each(["invalid_blocks", "invalid_blocks_format", "msg_blocks_too_long"])(
    "a definite %s rejection still delivers the answer without buttons",
    async (error) => {
      const slack = fakeSlack();
      const reply = await threadReply(slack);
      slack.fail("chat.postMessage", refused(error)[1]);
      await reply.responder.replaceResponse(FINAL, { final: true, suggestions: ["More"] });
      await reply.stopWorking();
      expect(slack.count("chat.postMessage")).toBe(2);
      expect(slack.shown()).toEqual([{ text: FINAL, streaming: false }]);
    },
  );

  test.each(["chat.startStream", "chat.postMessage"])(
    "an unconfirmed %s cannot create another reply even if the final text changes",
    async (method) => {
      const slack = fakeSlack();
      const reply = await threadReply(slack);
      if (method === "chat.postMessage")
        slack.fail("chat.startStream", refused("invalid_arguments")[1]);
      slack.fail(method, { reply: "dropped", applied: true });
      await reply.show("Draft");
      expect(slack.shown()).toEqual([{ text: "Draft", streaming: method === "chat.startStream" }]);
      slack.expire();
      await expect(reply.responder.replaceResponse(FINAL, { final: true })).rejects.toThrow();
      await reply.stopWorking();
      expect(slack.shown()).toEqual([{ text: "Draft", streaming: false }]);
      expect(slack.count("chat.startStream")).toBe(1);
      expect(slack.count("chat.postMessage")).toBe(method === "chat.postMessage" ? 1 : 0);
    },
  );

  test("a lost final edit acknowledgement invalidates the earlier confirmed text", async () => {
    const slack = fakeSlack();
    const reply = await threadReply(slack);
    await reply.responder.replaceResponse(FINAL, { final: true });
    slack.fail("chat.update", { reply: "dropped", applied: true });
    await expect(reply.responder.replaceResponse("Other", { final: true })).rejects.toThrow();
    await reply.finish();
    expect(slack.shown()).toEqual([{ text: FINAL, streaming: false }]);
    expect(slack.count("chat.postMessage")).toBe(1);
    expect(slack.count("chat.update")).toBe(2);
  });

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

  test("a rejected edit while the stream is still open can replace the draft after closure", async () => {
    const slack = fakeSlack();
    const reply = await threadReply(slack);
    await reply.show("Old answer");
    const lost: SlackFault = { reply: "dropped", applied: false };
    slack.fail("chat.stopStream", lost, lost);
    await reply.finish();
    expectOneClosedFinalReply(slack, reply.closedWhileStreaming);
    expect(slack.count("chat.postMessage")).toBe(0);
  });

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
      assert(stream);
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
    assert(stream);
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
      const started = await stream.start("Draft", () => true);
      assert(started);
      const { message } = started;
      slack.fail("chat.stopStream", fault);
      await expect(stream.stop(message)).rejects.toThrow();
      expect(slack.calls).toEqual(["chat.startStream", "chat.stopStream"]);
    },
  );

  test("an inconsistent SDK payload does not prove that the stream already closed", async () => {
    const failure = new WebAPIPlatformError({ ok: true, error: "message_not_in_streaming_state" });
    const apiCall = vi.fn().mockRejectedValue(failure);
    await expect(stopSlackStream({ apiCall }, "C001", "1")).rejects.toBe(failure);
  });

  test("does not count an HTTP error naming the ended state as closed", async () => {
    const slack = fakeSlack();
    const stream = privateStream(slack);
    const started = await stream.start("Draft", () => true);
    assert(started);
    const { message } = started;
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
    const started = await stream.start("Draft", () => true);
    assert(started);
    const { message } = started;
    slack.expire();
    await expect(stream.stop(message)).resolves.toBeUndefined();
    expect(slack.calls).toEqual(["chat.startStream", "chat.stopStream"]);
  });
});

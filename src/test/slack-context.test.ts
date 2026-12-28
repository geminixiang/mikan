import { replayFailedNotice } from "./fixtures/setup-notice-retry.js";
import { describe, expect, test, vi } from "vitest";
import { SlackMessagingBot } from "../adapters/slack/bot.js";
import type { SlackEvent, SlackResponderBot } from "../adapters/slack/types.js";
import { createSlackResponder } from "../adapters/slack/context.js";
import { createOfficeAddress } from "../office/index.js";

type FakeSlackMessagingBot = SlackResponderBot &
  Pick<SlackMessagingBot, "getAllChannels" | "getAllUsers">;

function makeSlackMessagingBot(
  overrides: Partial<FakeSlackMessagingBot> = {},
): FakeSlackMessagingBot {
  return {
    getUser: vi.fn().mockReturnValue(undefined),
    getAllChannels: vi.fn().mockReturnValue([]),
    getAllUsers: vi.fn().mockReturnValue([]),
    postMessage: vi.fn().mockResolvedValue("T001"),
    postInThread: vi.fn().mockResolvedValue("T002"),
    updateMessage: vi.fn().mockResolvedValue(undefined),
    startMessageStream: vi.fn().mockRejectedValue(new Error("streaming unsupported in mock")),
    tryReserveStreamStart: vi.fn().mockReturnValue(true),
    appendMessageStream: vi.fn().mockResolvedValue(undefined),
    stopMessageStream: vi.fn().mockResolvedValue(undefined),
    deleteMessage: vi.fn().mockResolvedValue(undefined),
    setAssistantStatus: vi.fn().mockResolvedValue(undefined),
    uploadFile: vi.fn().mockResolvedValue(undefined),
    postInThreadBlocks: vi.fn().mockRejectedValue(new Error("postInThreadBlocks not stubbed")),
    addReaction: vi.fn().mockRejectedValue(new Error("addReaction not stubbed")),
    getMessagingInfo: SlackMessagingBot.prototype.getMessagingInfo,
    ...overrides,
  };
}

test("failed setup notice stays in its thread and is retried without posting transport details", async () => {
  const send = vi
    .fn()
    .mockRejectedValueOnce(new Error("private-transport-canary"))
    .mockResolvedValue("101");
  const bot = makeSlackMessagingBot({
    tryReserveStreamStart: vi.fn(() => false),
    postInThread: send,
  });
  const event = makeEvent({ thread_ts: "1001" });
  const responder = createSlackResponder(event, bot);
  await replayFailedNotice("slack", event.address.conversationId, "1001", responder);
  expect(bot.postMessage).not.toHaveBeenCalled();
  expect(send.mock.calls).toEqual(
    Array.from({ length: 2 }, () => [
      event.address.conversationId,
      "1001",
      "Couldn't start. Try again once. If it still fails, tell the operator which platform you used and when it happened.",
    ]),
  );
});

function makeEvent(overrides: Partial<SlackEvent> = {}): SlackEvent {
  const { channel: overrideChannel, ...rest } = overrides;
  const channel = overrideChannel ?? "C001";
  return {
    type: "mention",
    address: createOfficeAddress("slack", channel),
    channel,
    conversationKind: channel.startsWith("D") ? "direct" : "shared",
    ts: "1000.0001",
    user: "U001",
    text: "hello",
    ...rest,
  };
}

describe("respond() — non-threaded", () => {
  test("first call posts top-level in the channel", async () => {
    const bot = makeSlackMessagingBot();
    const event = makeEvent({ thread_ts: undefined });
    const responder = createSlackResponder(event, bot);
    await responder.respond("hello");
    expect(bot.postMessage).toHaveBeenCalledWith("C001", expect.stringContaining("hello"));
    expect(bot.postInThread).not.toHaveBeenCalled();
  });

  test("event anchor session updates that top-level message", async () => {
    const bot = makeSlackMessagingBot({ updateMessage: vi.fn().mockResolvedValue(undefined) });
    const event = makeEvent({
      ts: "event:deploy-reminder.json",
      text: "Deploy now",
      thread_ts: undefined,
      sessionKey: "C001:T001",
    });
    const responder = createSlackResponder(event, bot, {
      initialMessageTs: "T001",
    });

    await responder.respond("done");

    expect(bot.updateMessage).toHaveBeenCalledWith("C001", "T001", expect.stringContaining("done"));
    expect(bot.postMessage).not.toHaveBeenCalled();
    expect(bot.postInThread).not.toHaveBeenCalled();
  });

  test("event-file-shaped ts in a Slack thread replies inside the original thread", async () => {
    const bot = makeSlackMessagingBot();
    const event = makeEvent({
      ts: "event:deploy-reminder.json",
      text: "Deploy now",
      thread_ts: "1000.0001",
    });
    const responder = createSlackResponder(event, bot);
    await responder.respond("done");
    expect(bot.postInThread).toHaveBeenCalledWith(
      "C001",
      "1000.0001",
      expect.stringContaining("done"),
    );
  });

  test("subsequent calls update the same message", async () => {
    const bot = makeSlackMessagingBot({ postMessage: vi.fn().mockResolvedValue("MSG1") });
    const event = makeEvent({ thread_ts: undefined });
    const responder = createSlackResponder(event, bot);
    await responder.respond("first");
    await responder.respond("second");
    expect(bot.postMessage).toHaveBeenCalledTimes(1);
    expect(bot.updateMessage).toHaveBeenCalledWith(
      "C001",
      "MSG1",
      expect.stringContaining("second"),
    );
  });

  test("event-file-shaped ts without a Slack ts posts a normal channel message first", async () => {
    const bot = makeSlackMessagingBot({ postMessage: vi.fn().mockResolvedValue("BOT_MSG") });
    const event = makeEvent({ ts: "event:reminder.json" });
    const responder = createSlackResponder(event, bot);
    await responder.respond("hello");
    expect(bot.postMessage).toHaveBeenCalledWith("C001", expect.stringContaining("hello"));
    expect(bot.postInThread).not.toHaveBeenCalled();
  });

  test("default top-level reply mode uses chat.update streaming", async () => {
    vi.useFakeTimers();
    const bot = makeSlackMessagingBot({
      postMessage: vi.fn().mockResolvedValue("MSG1"),
      startMessageStream: vi.fn().mockResolvedValue("STREAM1"),
    });
    const event = makeEvent({ thread_ts: undefined });
    const finish = vi.fn();
    const responder = createSlackResponder(event, bot, {
      history: { post: (send) => send(), finish },
    });

    await responder.replaceResponse("first");
    vi.advanceTimersByTime(2000);
    await responder.replaceResponse(`first${" second".repeat(20)}`);
    await responder.replaceResponse("final", { final: true });
    vi.useRealTimers();

    expect(bot.startMessageStream).not.toHaveBeenCalled();
    expect(bot.postMessage).toHaveBeenCalledWith("C001", expect.stringContaining("first"));
    expect(bot.updateMessage).toHaveBeenCalledWith(
      "C001",
      "MSG1",
      expect.stringContaining("second"),
    );
    expect(bot.updateMessage).toHaveBeenLastCalledWith("C001", "MSG1", "final");
    expect(finish).toHaveBeenCalledExactlyOnceWith("final", "MSG1", undefined);
  });

  test.each(["# Heading", "| A | B |\n|---|---|\n| 1 | 2 |", "```\ncode"])(
    "keeps the working indicator outside headings, tables, and fences: %s",
    async (source) => {
      const bot = makeSlackMessagingBot({ postMessage: vi.fn().mockResolvedValue("MSG1") });
      const responder = createSlackResponder(makeEvent({ thread_ts: undefined }), bot);
      await responder.replaceResponse(source);
      const closed = source.startsWith("```") ? `${source}\n\`\`\`` : source;
      expect(bot.postMessage).toHaveBeenCalledWith("C001", `${closed}\n\n...`);
      await responder.replaceResponse(closed, { final: true });
      expect(bot.updateMessage).toHaveBeenLastCalledWith("C001", "MSG1", closed);
    },
  );

  test("progress replacement keeps the next assistant turn on the same message", async () => {
    vi.useFakeTimers();
    const bot = makeSlackMessagingBot({
      postMessage: vi.fn().mockResolvedValue("MSG1"),
      startMessageStream: vi.fn().mockResolvedValue("STREAM1"),
    });
    const event = makeEvent({ thread_ts: undefined });
    const responder = createSlackResponder(event, bot);

    await responder.replaceResponse("✓ recovered context");
    vi.advanceTimersByTime(2000);
    await responder.replaceResponse("final answer");
    await responder.replaceResponse("final answer", { final: true });
    vi.useRealTimers();

    expect(bot.postMessage).toHaveBeenCalledTimes(1);
    expect(bot.startMessageStream).not.toHaveBeenCalled();
    expect(bot.updateMessage).toHaveBeenCalledWith("C001", "MSG1", "final answer\n\n...");
    expect(bot.updateMessage).toHaveBeenLastCalledWith("C001", "MSG1", "final answer");
  });

  test("thread reply mode streams top-level inputs in the user message thread", async () => {
    vi.useFakeTimers();
    const bot = makeSlackMessagingBot({
      startMessageStream: vi.fn().mockResolvedValue("STREAM1"),
      appendMessageStream: vi.fn().mockResolvedValue(undefined),
      stopMessageStream: vi.fn().mockResolvedValue(undefined),
    });
    const event = makeEvent({ thread_ts: undefined });
    const responder = createSlackResponder(event, bot, { replyMode: "thread" });

    const suffix = " second".repeat(20);
    await responder.replaceResponse("first");
    vi.advanceTimersByTime(2000);
    await responder.replaceResponse(`first${suffix}`);
    await responder.replaceResponse(`first${suffix}`, { final: true });
    vi.useRealTimers();

    expect(bot.startMessageStream).toHaveBeenCalledWith("C001", "first", "1000.0001", "U001");
    expect(bot.appendMessageStream).toHaveBeenCalledTimes(1);
    expect(bot.appendMessageStream).toHaveBeenCalledWith("C001", "STREAM1", suffix);
    expect(bot.stopMessageStream).toHaveBeenCalledWith("C001", "STREAM1");
    expect(bot.postMessage).not.toHaveBeenCalled();
    expect(bot.updateMessage).not.toHaveBeenCalled();
  });
});

describe("respond() — threaded", () => {
  test("streaming stays in user's thread regardless of top-level reply mode", async () => {
    const bot = makeSlackMessagingBot({
      startMessageStream: vi.fn().mockResolvedValue("STREAM1"),
      appendMessageStream: vi.fn().mockResolvedValue(undefined),
      stopMessageStream: vi.fn().mockResolvedValue(undefined),
    });
    const event = makeEvent({ ts: "1000.0003", thread_ts: "1000.0001" });
    const responder = createSlackResponder(event, bot, { replyMode: "top-level" });

    await responder.replaceResponse("first");
    await responder.replaceResponse("first", { final: true });

    expect(bot.startMessageStream).toHaveBeenCalledWith("C001", "first", "1000.0001", "U001");
    expect(bot.postMessage).not.toHaveBeenCalled();
  });

  test("first call posts in user's thread (rootTs)", async () => {
    const bot = makeSlackMessagingBot();
    const event = makeEvent({ ts: "1000.0003", thread_ts: "1000.0001" });
    const responder = createSlackResponder(event, bot);
    await responder.respond("hello");
    expect(bot.postInThread).toHaveBeenCalledWith(
      "C001",
      "1000.0001",
      expect.stringContaining("hello"),
    );
    expect(bot.postMessage).not.toHaveBeenCalled();
  });

  test("subsequent calls update the in-thread message", async () => {
    const bot = makeSlackMessagingBot({ postInThread: vi.fn().mockResolvedValue("THREAD_MSG1") });
    const event = makeEvent({ ts: "1000.0003", thread_ts: "1000.0001" });
    const responder = createSlackResponder(event, bot);
    await responder.respond("first");
    await responder.respond("second");
    expect(bot.postInThread).toHaveBeenCalledTimes(1);
    expect(bot.updateMessage).toHaveBeenCalledWith(
      "C001",
      "THREAD_MSG1",
      expect.stringContaining("second"),
    );
  });
});

describe("respondDiagnostic()", () => {
  test("non-threaded: anchors diagnostics under the bot message when one exists", async () => {
    const bot = makeSlackMessagingBot({
      postMessage: vi.fn().mockResolvedValue("BOT_MSG"),
      postInThread: vi.fn().mockResolvedValue("THREAD_MSG"),
    });
    const event = makeEvent({ thread_ts: undefined });
    const responder = createSlackResponder(event, bot);
    await responder.respond("main");
    await responder.respondDiagnostic("detail");
    expect(bot.postInThread).toHaveBeenCalledWith(
      "C001",
      "BOT_MSG",
      expect.stringContaining("detail"),
    );
  });

  test("threaded: anchors diagnostics under the bot message when one exists", async () => {
    const bot = makeSlackMessagingBot({
      postInThread: vi.fn().mockResolvedValue("BOT_THREAD_MSG"),
    });
    const event = makeEvent({ ts: "1000.0003", thread_ts: "1000.0001" });
    const responder = createSlackResponder(event, bot);
    await responder.respond("main");
    vi.clearAllMocks();
    await responder.respondDiagnostic("detail");
    expect(bot.postInThread).toHaveBeenCalledWith(
      "C001",
      "BOT_THREAD_MSG",
      expect.stringContaining("detail"),
    );
  });

  test("non-threaded: anchors to event.ts even without a prior respond()", async () => {
    const bot = makeSlackMessagingBot();
    const event = makeEvent({ thread_ts: undefined });
    const responder = createSlackResponder(event, bot);
    await responder.respondDiagnostic("detail");
    expect(bot.postInThread).toHaveBeenCalledWith(
      "C001",
      "1000.0001",
      expect.stringContaining("detail"),
    );
  });

  test("a job notice has no message to react to", async () => {
    const bot = makeSlackMessagingBot();
    const responder = createSlackResponder(makeEvent({ ts: "job:a1b2c3d4" }), bot);

    await responder.react?.("saluting_face");

    expect(bot.addReaction).not.toHaveBeenCalled();
  });

  test("event-file-shaped ts diagnostics anchor to the bot message after respond", async () => {
    const postInThread = vi.fn().mockResolvedValue("THREAD_MSG");
    const bot = makeSlackMessagingBot({
      postMessage: vi.fn().mockResolvedValue("BOT_MSG"),
      postInThread,
    });
    const event = makeEvent({ ts: "event:reminder.json" });
    const responder = createSlackResponder(event, bot);
    await responder.respond("main");
    await responder.respondDiagnostic("detail");
    expect(postInThread).toHaveBeenCalledWith("C001", "BOT_MSG", expect.stringContaining("detail"));
  });

  test("event-file-shaped ts diagnostics before a main response are dropped instead of using invalid thread_ts", async () => {
    const bot = makeSlackMessagingBot();
    const event = makeEvent({ ts: "event:reminder.json" });
    const responder = createSlackResponder(event, bot);
    await responder.respondDiagnostic("detail");
    expect(bot.postInThread).not.toHaveBeenCalled();
    expect(bot.postMessage).not.toHaveBeenCalled();
  });
});

describe("non-blocking assistant status", () => {
  test("pending Thinking cannot block runner start or finish/stop cleanup", async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const status = vi.fn().mockReturnValueOnce(pending).mockResolvedValue(undefined);
    const bot = makeSlackMessagingBot({ setAssistantStatus: status });
    const responder = createSlackResponder(makeEvent({ thread_ts: "1000.0001" }), bot);
    let started = false;
    const run = (async () => {
      await responder.setTyping(true);
      await responder.setWorking(true);
      started = true;
      await responder.setWorking(false);
    })();
    try {
      for (let i = 0; i < 40; i++) await Promise.resolve();
      expect(started).toBe(true);
      await run;
      expect(status).toHaveBeenLastCalledWith("C001", "1000.0001", "");
      const calls = status.mock.calls.length;
      await responder.setTyping(true);
      expect(status).toHaveBeenCalledTimes(calls);
    } finally {
      release();
      await run;
    }
  });

  test("finish clears pending Thinking once and prevents stale restart", async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const status = vi.fn().mockReturnValueOnce(pending).mockResolvedValue(undefined);
    const bot = makeSlackMessagingBot({ setAssistantStatus: status });
    const responder = createSlackResponder(makeEvent(), bot);
    let finished = false;
    const done = (async () => {
      await responder.setTyping(true);
      await responder.replaceResponse("", { final: true });
      finished = true;
    })();
    try {
      for (let i = 0; i < 40; i++) await Promise.resolve();
      expect(finished).toBe(true);
      expect(status.mock.calls.map((call) => call[2])).toEqual(["Thinking", ""]);
      await responder.setWorking(false);
      await responder.setTyping(true);
      expect(status).toHaveBeenCalledTimes(2);
    } finally {
      release();
      await done;
    }
  });

  test("delete without a response clears status and late rejection is absorbed", async () => {
    let reject!: (error: Error) => void;
    const pending = new Promise<void>((_resolve, fail) => {
      reject = fail;
    });
    const status = vi.fn().mockReturnValueOnce(pending).mockResolvedValue(undefined);
    const bot = makeSlackMessagingBot({ setAssistantStatus: status });
    const responder = createSlackResponder(makeEvent(), bot);
    const typing = responder.setTyping(true);
    for (let i = 0; i < 40; i++) await Promise.resolve();
    reject(new Error("status unavailable"));
    await typing;
    await responder.deleteResponse();
    expect(status).toHaveBeenLastCalledWith("C001", "1000.0001", "");
  });
});

describe("setTyping()", () => {
  test("non-threaded: sets assistant status only", async () => {
    const bot = makeSlackMessagingBot({ setAssistantStatus: vi.fn().mockResolvedValue(undefined) });
    const event = makeEvent({ thread_ts: undefined });
    const responder = createSlackResponder(event, bot);
    await responder.setTyping(true);
    expect(bot.setAssistantStatus).toHaveBeenCalledWith("C001", "1000.0001", "Thinking");
    expect(bot.postMessage).not.toHaveBeenCalled();
    expect(bot.postInThread).not.toHaveBeenCalled();
  });

  test("event-file-shaped ts does not call assistant status with invalid ts", async () => {
    const bot = makeSlackMessagingBot({ setAssistantStatus: vi.fn().mockResolvedValue(undefined) });
    const event = makeEvent({ ts: "event:reminder.json" });
    const responder = createSlackResponder(event, bot);
    await responder.setTyping(true);
    expect(bot.setAssistantStatus).not.toHaveBeenCalled();
  });

  test("threaded: sets assistant status only", async () => {
    const bot = makeSlackMessagingBot({ setAssistantStatus: vi.fn().mockResolvedValue(undefined) });
    const event = makeEvent({ ts: "1000.0003", thread_ts: "1000.0001" });
    const responder = createSlackResponder(event, bot);
    await responder.setTyping(true);
    expect(bot.setAssistantStatus).toHaveBeenCalledWith("C001", "1000.0001", "Thinking");
    expect(bot.postMessage).not.toHaveBeenCalled();
    expect(bot.postInThread).not.toHaveBeenCalled();
  });

  test("setTyping(false) does nothing", async () => {
    const bot = makeSlackMessagingBot();
    const event = makeEvent();
    const responder = createSlackResponder(event, bot);
    await responder.setTyping(false);
    expect(bot.postMessage).not.toHaveBeenCalled();
    expect(bot.postInThread).not.toHaveBeenCalled();
  });

  test("setTyping(true) after message exists does nothing", async () => {
    const bot = makeSlackMessagingBot();
    const event = makeEvent({ thread_ts: undefined });
    const responder = createSlackResponder(event, bot);
    await responder.setTyping(true);
    vi.clearAllMocks();
    await responder.setTyping(true);
    expect(bot.postMessage).not.toHaveBeenCalled();
  });
});

describe("setWorking()", () => {
  test("setWorking(true) does not replace an existing message with a bare indicator", async () => {
    const bot = makeSlackMessagingBot();
    const event = makeEvent({ thread_ts: undefined });
    const responder = createSlackResponder(event, bot, { initialMessageTs: "MSG" });

    await responder.setWorking(true);

    expect(bot.updateMessage).not.toHaveBeenCalled();
  });

  test("setWorking(false) before first respond omits indicator and still replies top-level", async () => {
    const bot = makeSlackMessagingBot();
    const event = makeEvent({ thread_ts: undefined });
    const responder = createSlackResponder(event, bot);

    await responder.setWorking(false);
    await responder.respond("login link");

    expect(bot.postMessage).toHaveBeenCalledWith("C001", "login link");
    expect(bot.postInThread).not.toHaveBeenCalled();
  });
});

describe("text accumulation", () => {
  test("multiple respond() calls accumulate text with newlines", async () => {
    const bot = makeSlackMessagingBot({ postMessage: vi.fn().mockResolvedValue("MSG") });
    const event = makeEvent({ thread_ts: undefined });
    const responder = createSlackResponder(event, bot);
    await responder.respond("line1");
    await responder.respond("line2");
    const updateCall = vi.mocked(bot.updateMessage).mock.calls[0];
    expect(updateCall?.[2]).toContain("line1");
    expect(updateCall?.[2]).toContain("line2");
  });

  test("replaceResponse() replaces accumulated text entirely", async () => {
    const bot = makeSlackMessagingBot({ postMessage: vi.fn().mockResolvedValue("MSG") });
    const event = makeEvent({ thread_ts: undefined });
    const responder = createSlackResponder(event, bot);
    await responder.respond("original text");
    await responder.replaceResponse("replacement", { final: true });
    const updateCall = vi.mocked(bot.updateMessage).mock.calls[0];
    expect(updateCall?.[2]).not.toContain("original text");
    expect(updateCall?.[2]).toContain("replacement");
  });

  test("Slack preview truncation keeps valid Unicode", async () => {
    const bot = makeSlackMessagingBot({ postMessage: vi.fn().mockResolvedValue("MSG") });
    const responder = createSlackResponder(makeEvent({ thread_ts: undefined }), bot);
    await responder.respond("x".repeat(34932) + "🍊🍊🍊🍊" + "x".repeat(1600));
    const posted = vi.mocked(bot.postMessage).mock.calls[0]![1];
    expect(Buffer.from(posted).toString()).toBe(posted);
  });
  test("Slack overflow does not split an emoji between the main response and thread", async () => {
    const bot = makeSlackMessagingBot({
      postMessage: vi
        .fn()
        .mockRejectedValueOnce(new Error("msg_too_long"))
        .mockResolvedValueOnce("MSG"),
    });
    const responder = createSlackResponder(makeEvent({ thread_ts: undefined }), bot);
    await responder.replaceResponse("x".repeat(2999) + "🍊" + "x".repeat(3000), { final: true });
    const posted = vi.mocked(bot.postMessage).mock.calls[1]![1];
    expect(Buffer.from(posted).toString()).toBe(posted);
    expect(vi.mocked(bot.postInThread).mock.calls[0]?.[2]).toContain("\n\n🍊" + "x".repeat(3000));
  });
  test("text is truncated at 35K chars with truncation note", async () => {
    const bot = makeSlackMessagingBot({ postMessage: vi.fn().mockResolvedValue("MSG") });
    const event = makeEvent({ thread_ts: undefined });
    const responder = createSlackResponder(event, bot);
    const longText = "x".repeat(36000);
    await responder.respond(longText);
    const postedText = vi.mocked(bot.postMessage).mock.calls[0]?.[1] as string;
    expect(postedText.length).toBeLessThan(36000);
    expect(postedText).toContain("message truncated");
  });

  test("replaceResponse posts full text without minting an overflow link when Slack accepts it", async () => {
    const bot = makeSlackMessagingBot({ postMessage: vi.fn().mockResolvedValue("BOT_MSG") });
    const event = makeEvent({ thread_ts: undefined });
    const responder = createSlackResponder(event, bot);
    const createOverflowLink = vi.fn(() => "https://portal.example/session?token=abc");
    await responder.replaceResponse("x".repeat(6000), { createOverflowLink });
    const mainText = vi.mocked(bot.postMessage).mock.calls[0]?.[1] as string;
    expect(mainText).toContain("x".repeat(6000));
    expect(mainText).not.toContain("portal.example");
    expect(createOverflowLink).not.toHaveBeenCalled();
  });

  test("replaceResponse falls back to short text with session link when Slack says msg_too_long", async () => {
    const tooLongError = new Error("An API error occurred: msg_too_long") as Error & {
      data?: { error: string };
    };
    tooLongError.data = { error: "msg_too_long" };
    const bot = makeSlackMessagingBot({
      postMessage: vi.fn().mockRejectedValueOnce(tooLongError).mockResolvedValueOnce("BOT_MSG"),
    });
    const event = makeEvent({ thread_ts: undefined });
    const responder = createSlackResponder(event, bot);
    const longText = `${"x".repeat(6000)}END`;
    const createOverflowLink = vi.fn(() => "https://portal.example/session?token=abc");
    await responder.replaceResponse(longText, { createOverflowLink, final: true });
    expect(bot.postMessage).toHaveBeenCalledTimes(2);
    expect(createOverflowLink).toHaveBeenCalledTimes(1);
    const fallbackText = vi.mocked(bot.postMessage).mock.calls[1]?.[1] as string;
    expect(fallbackText).toContain("message too long for Slack");
    expect(fallbackText).toContain("<https://portal.example/session?token=abc|open>");
    expect(fallbackText).not.toContain("END");
    expect(bot.postInThread).toHaveBeenCalledWith(
      "C001",
      "BOT_MSG",
      expect.stringContaining("END"),
    );
  });

  test("replaceResponse keeps long-message continuations in the existing thread", async () => {
    const tooLongError = new Error("An API error occurred: msg_too_long") as Error & {
      data?: { error: string };
    };
    tooLongError.data = { error: "msg_too_long" };
    const bot = makeSlackMessagingBot({
      postInThread: vi
        .fn()
        .mockRejectedValueOnce(tooLongError)
        .mockResolvedValueOnce("BOT_MSG")
        .mockResolvedValueOnce("CONTINUATION"),
    });
    const event = makeEvent({ thread_ts: "ROOT" });
    const responder = createSlackResponder(event, bot);

    await responder.replaceResponse(`${"x".repeat(6000)}END`, { final: true });

    expect(bot.postInThread).toHaveBeenLastCalledWith(
      "C001",
      "ROOT",
      expect.stringContaining("END"),
    );
  });

  test("respond falls back to short text when Slack says msg_too_long", async () => {
    const tooLongError = new Error("An API error occurred: msg_too_long") as Error & {
      data?: { error: string };
    };
    tooLongError.data = { error: "msg_too_long" };
    const bot = makeSlackMessagingBot({
      postMessage: vi.fn().mockRejectedValueOnce(tooLongError).mockResolvedValueOnce("BOT_MSG"),
    });
    const event = makeEvent({ thread_ts: undefined });
    const responder = createSlackResponder(event, bot);
    await responder.respond(`${"x".repeat(6000)}END`);
    expect(bot.postMessage).toHaveBeenCalledTimes(2);
    const fallbackText = vi.mocked(bot.postMessage).mock.calls[1]?.[1] as string;
    expect(fallbackText).toContain("message too long for Slack");
    expect(fallbackText).not.toContain("END");
  });

  test("a finished response delivers its truncated tail, not just the promise", async () => {
    const tooLongError = new Error("An API error occurred: msg_too_long") as Error & {
      data?: { error: string };
    };
    tooLongError.data = { error: "msg_too_long" };
    const bot = makeSlackMessagingBot({
      postMessage: vi.fn().mockRejectedValueOnce(tooLongError).mockResolvedValueOnce("BOT_MSG"),
    });
    const event = makeEvent({ thread_ts: undefined });
    const responder = createSlackResponder(event, bot);

    await responder.respond(`${"x".repeat(6000)}END`);
    await responder.replaceResponse(`${"x".repeat(6000)}END`, { final: true });

    expect(bot.postInThread).toHaveBeenCalledWith(
      "C001",
      "BOT_MSG",
      expect.stringContaining("END"),
    );
  });

  test("truncation falls on a line break so no line is split across the notice", async () => {
    const tooLongError = new Error("An API error occurred: msg_too_long") as Error & {
      data?: { error: string };
    };
    tooLongError.data = { error: "msg_too_long" };
    const bot = makeSlackMessagingBot({
      postMessage: vi.fn().mockRejectedValueOnce(tooLongError).mockResolvedValueOnce("BOT_MSG"),
    });
    const event = makeEvent({ thread_ts: undefined });
    const responder = createSlackResponder(event, bot);

    const lines = Array.from({ length: 600 }, (_, i) => `${String(i + 1).padStart(3, "0")} | body`);
    await responder.respond(lines.join("\n"));
    await responder.replaceResponse(lines.join("\n"), { final: true });

    const main = vi.mocked(bot.postMessage).mock.calls[1]?.[1] as string;
    const continuation = String(vi.mocked(bot.postInThread).mock.calls[0]?.[2] ?? "");
    const body = main.replace(/\n\n_\(message too long.*$/s, "");

    expect(body.endsWith(" | body")).toBe(true);
    const lastInMain = Number(body.trimEnd().slice(-"000 | body".length).slice(0, 3));
    expect(continuation).toContain(`${String(lastInMain + 1).padStart(3, "0")} | body`);
  });

  test("a rate limit is not mistaken for a length rejection", async () => {
    const rateLimited = new Error("A rate limit was exceeded") as Error & {
      data?: { error: string };
    };
    rateLimited.data = { error: "ratelimited" };
    const bot = makeSlackMessagingBot({
      postMessage: vi.fn().mockRejectedValue(rateLimited),
    });
    const event = makeEvent({ thread_ts: undefined });
    const responder = createSlackResponder(event, bot);

    await responder.respond(`${"x".repeat(6000)}END`);

    expect(bot.postMessage).toHaveBeenCalledTimes(1);
    expect(bot.postInThread).not.toHaveBeenCalled();
  });

  test("a growing response yields one continuation, not a fragment per redraw", async () => {
    const tooLongError = new Error("An API error occurred: msg_too_long") as Error & {
      data?: { error: string };
    };
    tooLongError.data = { error: "msg_too_long" };
    const bot = makeSlackMessagingBot({
      postMessage: vi.fn(async (_channel: string, text: string) => {
        if (text.length > 3200) throw tooLongError;
        return "BOT_MSG";
      }),
      updateMessage: vi.fn(async (_channel: string, _ts: string, text: string) => {
        if (text.length > 3200) throw tooLongError;
      }),
    });
    const event = makeEvent({ thread_ts: undefined });
    const responder = createSlackResponder(event, bot);

    await responder.respond(`${"x".repeat(6000)}ALPHA`);
    await responder.respond(`${"y".repeat(6000)}BETA`);
    await responder.replaceResponse(`${"x".repeat(6000)}ALPHA\n${"y".repeat(6000)}BETA`, {
      final: true,
    });

    const posts = vi.mocked(bot.postInThread).mock.calls.map((call) => String(call[2]));
    expect(posts).toHaveLength(1);
    expect(posts[0]).toContain("ALPHA");
    expect(posts[0]).toContain("BETA");
  });
});

describe("deleteResponse()", () => {
  test("deletes main message and all thread messages", async () => {
    const bot = makeSlackMessagingBot({
      postMessage: vi.fn().mockResolvedValue("MAIN"),
      postInThread: vi.fn().mockResolvedValueOnce("THREAD1"),
    });
    const event = makeEvent({ thread_ts: undefined });
    const responder = createSlackResponder(event, bot);
    await responder.respond("main");
    await responder.respondDiagnostic("detail");
    await responder.deleteResponse();
    expect(bot.deleteMessage).toHaveBeenCalledWith("C001", "THREAD1");
    expect(bot.deleteMessage).toHaveBeenCalledWith("C001", "MAIN");
  });

  test("does nothing if no message was created", async () => {
    const bot = makeSlackMessagingBot();
    const event = makeEvent();
    const responder = createSlackResponder(event, bot);
    await responder.deleteResponse();
    expect(bot.deleteMessage).not.toHaveBeenCalled();
  });
});

describe("platform info", () => {
  test("name is 'slack'", () => {
    const platform = makeSlackMessagingBot().getMessagingInfo();
    expect(platform.name).toBe("slack");
  });

  test("does not send usage summary diagnostics to Slack", () => {
    const platform = makeSlackMessagingBot().getMessagingInfo();
    expect(platform.diagnostics?.showUsageSummary).toBe(false);
  });

  test("channels and users come from SlackMessagingBot", () => {
    const bot = makeSlackMessagingBot({
      getAllChannels: vi.fn().mockReturnValue([{ id: "C001", name: "general" }]),
      getAllUsers: vi
        .fn()
        .mockReturnValue([{ id: "U001", userName: "alice", displayName: "Alice" }]),
    });
    const platform = bot.getMessagingInfo();
    expect(platform.channels).toEqual([{ id: "C001", name: "general" }]);
    expect(platform.users).toEqual([{ id: "U001", userName: "alice", displayName: "Alice" }]);
  });
});

describe("same-thread multi-round follow-up", () => {
  test("respondDiagnostic uses correct rootTs for same-thread follow-up", async () => {
    const bot = makeSlackMessagingBot({
      postInThread: vi.fn().mockResolvedValue("T002"),
    });
    const event = makeEvent({ ts: "1000.0002", thread_ts: "1000.0001" });
    const responder = createSlackResponder(event, bot);
    await responder.respondDiagnostic("reply");
    expect(bot.postInThread).toHaveBeenCalledWith("C001", "1000.0001", expect.any(String));
  });

  test("multiple respondDiagnostic calls should all go to same thread", async () => {
    const bot = makeSlackMessagingBot({
      postInThread: vi.fn().mockResolvedValue("T002"),
    });
    const event = makeEvent({ ts: "1000.0002", thread_ts: "1000.0001" });
    const responder = createSlackResponder(event, bot);
    await responder.respondDiagnostic("reply 1");
    await responder.respondDiagnostic("reply 2");
    await responder.respondDiagnostic("reply 3");
    expect(bot.postInThread).toHaveBeenCalledTimes(3);
    expect(bot.postInThread).toHaveBeenCalledWith("C001", "1000.0001", expect.any(String));
  });
});

describe("thread_ts boundary values", () => {
  test("setTyping in thread should set assistant status with correct rootTs", async () => {
    const bot = makeSlackMessagingBot({
      setAssistantStatus: vi.fn().mockResolvedValue(undefined),
    });
    const event = makeEvent({ ts: "1000.0002", thread_ts: "1000.0001" });
    const responder = createSlackResponder(event, bot);
    await responder.setTyping(true);
    expect(bot.setAssistantStatus).toHaveBeenCalledWith("C001", "1000.0001", "Thinking");
  });

  test("uploadFile for a top-level request stays top-level", async () => {
    const bot = makeSlackMessagingBot({
      uploadFile: vi.fn().mockResolvedValue(undefined),
    });
    const event = makeEvent({ ts: "1000.0001", thread_ts: undefined });
    const responder = createSlackResponder(event, bot);
    await responder.uploadFile("/path/to/file.txt", "test");
    expect(bot.uploadFile).toHaveBeenCalledWith("C001", "/path/to/file.txt", "test", undefined);
  });

  test("uploadFile in thread should use correct rootTs", async () => {
    const bot = makeSlackMessagingBot({
      uploadFile: vi.fn().mockResolvedValue(undefined),
    });
    const event = makeEvent({ ts: "1000.0002", thread_ts: "1000.0001" });
    const responder = createSlackResponder(event, bot);
    await responder.uploadFile("/path/to/file.txt", "test");
    expect(bot.uploadFile).toHaveBeenCalledWith("C001", "/path/to/file.txt", "test", "1000.0001");
  });
});

describe("streaming lifecycle", () => {
  test("thread reply mode native stream failure falls back to incremental chat.update", async () => {
    vi.useFakeTimers();
    const bot = makeSlackMessagingBot({
      startMessageStream: vi.fn().mockRejectedValue(new Error("missing required field: thread_ts")),
      postMessage: vi.fn().mockResolvedValue("T001"),
      updateMessage: vi.fn().mockResolvedValue(undefined),
    });
    const event = makeEvent({ thread_ts: undefined });
    const responder = createSlackResponder(event, bot, { replyMode: "thread" });

    await responder.replaceResponse("hello");
    vi.advanceTimersByTime(2000);
    await responder.replaceResponse(`hello${" world".repeat(20)}`);
    await responder.replaceResponse("hello final", { final: true });
    vi.useRealTimers();

    expect(bot.postInThread).toHaveBeenCalledWith(
      "C001",
      "1000.0001",
      expect.stringContaining("hello"),
    );
    expect(bot.updateMessage).toHaveBeenCalledWith(
      "C001",
      "T002",
      expect.stringContaining("world"),
    );
    expect(bot.updateMessage).toHaveBeenLastCalledWith("C001", "T002", "hello final");
  });

  test("a stream Slack rejects as too long at the end is rewritten in place, not left beside a second copy", async () => {
    const bot = makeSlackMessagingBot({
      startMessageStream: vi.fn().mockResolvedValue("STREAM1"),
      appendMessageStream: vi
        .fn()
        .mockRejectedValue(new Error("An API error occurred: msg_too_long")),
      stopMessageStream: vi.fn().mockResolvedValue(undefined),
      postInThread: vi.fn().mockResolvedValue("FALLBACK1"),
    });
    const event = makeEvent({ thread_ts: undefined });
    const responder = createSlackResponder(event, bot, { replyMode: "thread" });

    await responder.replaceResponse("partial");
    await responder.replaceResponse("partial and the rest", { final: true });

    expect(bot.stopMessageStream).toHaveBeenCalledWith("C001", "STREAM1");
    expect(bot.deleteMessage).not.toHaveBeenCalled();
    expect(bot.postInThread).not.toHaveBeenCalled();
    expect(bot.updateMessage).toHaveBeenLastCalledWith("C001", "STREAM1", "partial and the rest");
  });

  test("finish re-renders a table without outer pipes canonically", async () => {
    const bot = makeSlackMessagingBot({
      startMessageStream: vi.fn().mockResolvedValue("STREAM1"),
      appendMessageStream: vi.fn().mockResolvedValue(undefined),
      stopMessageStream: vi.fn().mockResolvedValue(undefined),
      updateMessage: vi.fn().mockResolvedValue(undefined),
    });
    const event = makeEvent({ thread_ts: undefined });
    const responder = createSlackResponder(event, bot, { replyMode: "thread" });
    const table = "Name | Count\n---- | -----\nAlice | 2";

    await responder.replaceResponse("Name");
    await responder.replaceResponse(table, { final: true });

    expect(bot.stopMessageStream).toHaveBeenCalledWith("C001", "STREAM1");
    expect(bot.updateMessage).toHaveBeenCalledWith("C001", "STREAM1", table);
  });

  test.each([
    ["a legacy Slack link", "See <https://example.org|docs>"],
    [
      "more headings than Slack shows in one message",
      Array.from({ length: 51 }, (_, i) => `# Heading ${i}`).join("\n\n"),
    ],
  ])("a stopped stream with %s ends as the reply a non-streamed turn shows", async (_, source) => {
    const streamed = makeSlackMessagingBot({
      startMessageStream: vi.fn().mockResolvedValue("STREAM1"),
    });
    const buffered = makeSlackMessagingBot({ tryReserveStreamStart: vi.fn(() => false) });

    for (const bot of [streamed, buffered]) {
      const responder = createSlackResponder(makeEvent({ thread_ts: undefined }), bot, {
        replyMode: "thread",
      });
      await responder.replaceResponse(source);
      await responder.replaceResponse(source, { final: true });
      await responder.setWorking(false);
    }

    expect(buffered.startMessageStream).not.toHaveBeenCalled();
    expect(buffered.updateMessage).toHaveBeenLastCalledWith("C001", "T002", source);
    expect(streamed.startMessageStream).toHaveBeenCalledWith("C001", source, "1000.0001", "U001");
    expect(vi.mocked(streamed.updateMessage).mock.calls).toEqual([["C001", "STREAM1", source]]);
    expect(vi.mocked(streamed.stopMessageStream).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(streamed.updateMessage).mock.invocationCallOrder[0]!,
    );
  });

  test("CJK bold currency is written once whether the reply streams or not", async () => {
    const source = "價格**$5**";
    const shown = "價格 **$5**";
    const streamed = makeSlackMessagingBot({
      startMessageStream: vi.fn().mockResolvedValue("STREAM1"),
    });
    const buffered = makeSlackMessagingBot({ tryReserveStreamStart: vi.fn(() => false) });

    for (const bot of [streamed, buffered]) {
      const responder = createSlackResponder(makeEvent({ thread_ts: undefined }), bot, {
        replyMode: "thread",
      });
      await responder.setWorking(true);
      await responder.replaceResponse(source);
      await responder.replaceResponse(source, { final: true });
      await responder.setWorking(false);
    }

    expect(vi.mocked(streamed.startMessageStream).mock.calls).toEqual([
      ["C001", shown, "1000.0001", "U001"],
    ]);
    expect(streamed.appendMessageStream).not.toHaveBeenCalled();
    expect(vi.mocked(streamed.stopMessageStream).mock.calls).toEqual([["C001", "STREAM1"]]);
    expect(streamed.updateMessage).not.toHaveBeenCalled();
    expect(vi.mocked(buffered.updateMessage).mock.calls).toEqual([["C001", "T002", shown]]);
  });

  test.each([
    ["streamed", true],
    ["buffered", false],
  ])(
    "a %s final answer longer than one message keeps its parts after the work ends",
    async (_, native) => {
      const bot = makeSlackMessagingBot({
        startMessageStream: vi.fn().mockResolvedValue("T002"),
        tryReserveStreamStart: vi.fn(() => native),
      });
      const responder = createSlackResponder(makeEvent({ thread_ts: undefined }), bot, {
        replyMode: "thread",
      });
      const source = `${"x".repeat(35900)}\n${"y".repeat(200)}END`;

      await responder.replaceResponse(source.slice(0, 100));
      await responder.replaceResponse(source, { final: true });
      await responder.setWorking(false);

      const updates = vi.mocked(bot.updateMessage).mock.calls;
      const [head = "", marker] = updates[0]?.[2].split("\n_(continued 1)_") ?? [];
      const continuation = vi.mocked(bot.postInThread).mock.calls.at(-1);
      expect(updates).toHaveLength(1);
      expect(marker).toBe("");
      expect(continuation?.slice(0, 2)).toEqual(["C001", "T002"]);
      expect(`${head}${continuation?.[2]}`).toBe(source);
    },
  );

  test("a native stream append conflict stops the stream and updates the same message", async () => {
    vi.useFakeTimers();
    const bot = makeSlackMessagingBot({
      startMessageStream: vi.fn().mockResolvedValue("STREAM1"),
      appendMessageStream: vi
        .fn()
        .mockRejectedValue(new Error("An API error occurred: streaming_state_conflict")),
      stopMessageStream: vi.fn().mockResolvedValue(undefined),
      postInThread: vi.fn().mockResolvedValue("FALLBACK1"),
      updateMessage: vi.fn().mockResolvedValue(undefined),
    });
    const event = makeEvent({ thread_ts: undefined });
    const responder = createSlackResponder(event, bot, { replyMode: "thread" });

    await responder.replaceResponse("hello");
    vi.advanceTimersByTime(2000);
    await responder.replaceResponse("hello world");
    await responder.replaceResponse("hello world, done", { final: true });
    vi.useRealTimers();

    expect(bot.stopMessageStream).toHaveBeenCalledWith("C001", "STREAM1");
    expect(bot.deleteMessage).not.toHaveBeenCalled();
    expect(bot.postInThread).not.toHaveBeenCalled();
    expect(bot.updateMessage).toHaveBeenLastCalledWith("C001", "STREAM1", "hello world, done");
  });
});

test("a final answer replacing an oversized draft never publishes the discarded draft tail", async () => {
  const bot = makeSlackMessagingBot({
    postMessage: vi.fn().mockRejectedValueOnce(new Error("msg_too_long")).mockResolvedValue("MAIN"),
  });
  const responder = createSlackResponder(makeEvent(), bot);
  await responder.respond(`${"x".repeat(3000)}discarded draft`);
  expect(bot.postInThread).not.toHaveBeenCalled();

  await responder.replaceResponse("corrected answer", { final: true });

  expect(bot.updateMessage).toHaveBeenCalledWith("C001", "MAIN", "corrected answer");
  expect(bot.postInThread).not.toHaveBeenCalled();
});

test("finishing again after an unconfirmed Slack continuation does not repeat the write", async () => {
  const lost = new Error("reply confirmation lost");
  const bot = makeSlackMessagingBot({
    postMessage: vi.fn().mockRejectedValueOnce(new Error("msg_too_long")).mockResolvedValue("MAIN"),
    postInThread: vi.fn().mockRejectedValue(lost),
  });
  const responder = createSlackResponder(makeEvent(), bot);
  const answer = `${"x".repeat(3000)}still required`;
  await responder.respond(answer);

  await expect(responder.replaceResponse(answer, { final: true })).rejects.toBe(lost);
  await expect(responder.replaceResponse(answer, { final: true })).rejects.toBe(lost);
  expect(bot.postInThread).toHaveBeenCalledTimes(1);
});

test("a shorter final Slack answer retires only the confirmed surplus part, once", async () => {
  const bot = makeSlackMessagingBot({
    postMessage: vi.fn().mockResolvedValue("MAIN"),
    postInThread: vi.fn().mockResolvedValueOnce("DIAGNOSTIC").mockResolvedValueOnce("SURPLUS"),
    deleteMessage: vi.fn().mockRejectedValueOnce(new Error("delete confirmation lost")),
  });
  const responder = createSlackResponder(makeEvent(), bot);
  await responder.respondDiagnostic("detail");
  await responder.respond("```\n" + "x".repeat(36000));
  expect(bot.postInThread).toHaveBeenCalledTimes(2);
  expect(bot.deleteMessage).not.toHaveBeenCalled();

  await responder.replaceResponse("short answer", { final: true });
  expect(bot.updateMessage).toHaveBeenCalledWith("C001", "MAIN", "short answer");
  expect(bot.deleteMessage).toHaveBeenCalledExactlyOnceWith("C001", "SURPLUS");
  await responder.deleteResponse();
  expect(vi.mocked(bot.deleteMessage).mock.calls.map(([, id]) => id)).toEqual([
    "SURPLUS",
    "DIAGNOSTIC",
    "MAIN",
  ]);
});

test("a rejected replacement leaves all Slack parts for teardown", async () => {
  const lost = new Error("update confirmation lost");
  const bot = makeSlackMessagingBot({
    postMessage: vi.fn().mockResolvedValue("MAIN"),
    postInThread: vi.fn().mockResolvedValue("TAIL"),
    updateMessage: vi.fn().mockRejectedValue(lost),
  });
  const responder = createSlackResponder(makeEvent(), bot);
  await responder.respond("```\n" + "x".repeat(36000));

  await expect(responder.replaceResponse("short", { final: true })).rejects.toBe(lost);
  expect(bot.deleteMessage).not.toHaveBeenCalled();
  await responder.deleteResponse();
  expect(vi.mocked(bot.deleteMessage).mock.calls).toEqual([
    ["C001", "TAIL"],
    ["C001", "MAIN"],
  ]);
});

test("an unconfirmed Slack tail does not block a different oversized answer or replay after it", async () => {
  const lost = new Error("first confirmation lost");
  const tooLong = new Error("msg_too_long");
  const bot = makeSlackMessagingBot({
    postMessage: vi.fn().mockRejectedValueOnce(tooLong).mockResolvedValue("MAIN"),
    updateMessage: vi.fn(async (_channel, _id, text: string) => {
      if (text.length > 3200) throw tooLong;
    }),
    postInThread: vi.fn().mockRejectedValueOnce(lost).mockResolvedValue("SECOND"),
  });
  const responder = createSlackResponder(makeEvent(), bot);
  const first = "x".repeat(3000) + "A".repeat(500);
  const second = "y".repeat(3000) + "B".repeat(500);
  await expect(responder.replaceResponse(first, { final: true })).rejects.toBe(lost);
  await responder.replaceResponse(second, { final: true });
  await expect(responder.replaceResponse(first, { final: true })).rejects.toBe(lost);
  expect(bot.postInThread).toHaveBeenCalledTimes(2);
  expect(bot.postInThread).toHaveBeenLastCalledWith(
    "C001",
    "MAIN",
    expect.stringContaining("B".repeat(500)),
  );
});

test("a provisional Slack fallback delivers the same final tail exactly once across main and thread", async () => {
  const bot = makeSlackMessagingBot({
    postMessage: vi.fn().mockRejectedValueOnce(new Error("msg_too_long")).mockResolvedValue("MAIN"),
  });
  const responder = createSlackResponder(makeEvent(), bot);
  const answer = "x".repeat(3000) + "answer tail";
  await responder.respond(answer);
  await responder.replaceResponse(answer, { final: true });

  const main =
    vi.mocked(bot.updateMessage).mock.calls.at(-1)?.[2] ??
    vi.mocked(bot.postMessage).mock.calls.at(-1)?.[1];
  expect(main).not.toContain("answer tail");
  expect(bot.postInThread).toHaveBeenCalledExactlyOnceWith(
    "C001",
    "MAIN",
    expect.stringContaining("answer tail"),
  );
});

test("Slack teardown retires confirmed overflow replies, not an unconfirmed part", async () => {
  const bot = makeSlackMessagingBot({
    postMessage: vi.fn().mockRejectedValueOnce(new Error("msg_too_long")).mockResolvedValue("MAIN"),
    postInThread: vi.fn().mockResolvedValueOnce("TAIL").mockRejectedValue(new Error("lost ACK")),
  });
  const responder = createSlackResponder(makeEvent(), bot);
  const answer = "x".repeat(25000);
  await expect(responder.replaceResponse(answer, { final: true })).rejects.toThrow("lost ACK");
  await responder.deleteResponse();
  expect(vi.mocked(bot.deleteMessage).mock.calls).toEqual([
    ["C001", "TAIL"],
    ["C001", "MAIN"],
  ]);
});

test("a revised main on the same Slack response cannot retry an identical unconfirmed tail", async () => {
  const lost = new Error("continuation confirmation lost");
  const bot = makeSlackMessagingBot({
    updateMessage: vi.fn(async (_channel, _id, text: string) => {
      if (text.length > 3200) throw new Error("msg_too_long");
    }),
    postInThread: vi.fn().mockRejectedValueOnce(lost).mockResolvedValue("REPLAY"),
  });
  const responder = createSlackResponder(makeEvent(), bot, { initialMessageTs: "MAIN" });
  for (const head of ["a", "b"]) {
    const answer = head.repeat(3000) + "same tail".repeat(50);
    await expect(responder.replaceResponse(answer, { final: true })).rejects.toBe(lost);
  }
  expect(bot.postInThread).toHaveBeenCalledExactlyOnceWith(
    "C001",
    "MAIN",
    expect.stringContaining("same tail".repeat(50)),
  );
});

test("a lost Slack continuation ACK is not retried after a different length prefix", async () => {
  const lost = new Error("delta confirmation lost");
  const bot = makeSlackMessagingBot({
    updateMessage: vi.fn(async (_channel, _id, text: string) => {
      if (text.length > 3200) throw new Error("msg_too_long");
    }),
    postInThread: vi
      .fn()
      .mockResolvedValueOnce("FIRST")
      .mockRejectedValueOnce(lost)
      .mockResolvedValue("NEXT"),
  });
  const responder = createSlackResponder(makeEvent(), bot, { initialMessageTs: "MAIN" });
  for (const prefix of ["a".repeat(3500), "b".repeat(3700)]) {
    await responder.replaceResponse(prefix, { final: true });
    await expect(responder.replaceResponse(prefix + "same delta", { final: true })).rejects.toBe(
      lost,
    );
  }
  expect(
    vi.mocked(bot.postInThread).mock.calls.filter(([, , text]) => text === "same delta"),
  ).toEqual([["C001", "MAIN", "same delta"]]);
});

test("an accepted Slack fallback with final suggestions keeps the complete source and posts its tail", async () => {
  const finish = vi.fn();
  const bot = makeSlackMessagingBot({
    updateMessage: vi
      .fn()
      .mockRejectedValueOnce(new Error("msg_too_long"))
      .mockResolvedValue(undefined),
  });
  const responder = createSlackResponder(makeEvent(), bot, {
    initialMessageTs: "MAIN",
    history: { post: (send) => send(), finish },
  });
  const answer = "x".repeat(3000) + "answer tail";
  await responder.respond(answer);
  await responder.replaceResponse(answer, {
    final: true,
    suggestions: ["More"],
    createOverflowLink: () => "https://example.com/view",
  });
  expect(finish).toHaveBeenCalledExactlyOnceWith(answer, "MAIN", ["More"]);
  expect(bot.postInThread).toHaveBeenCalledExactlyOnceWith(
    "C001",
    "MAIN",
    expect.stringContaining("answer tail"),
  );
});

test("a second Slack length rejection on final suggestions cannot replace the tail with the fallback notice", async () => {
  const tooLong = new Error("msg_too_long");
  const bot = makeSlackMessagingBot({
    updateMessage: vi
      .fn()
      .mockRejectedValueOnce(tooLong)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(tooLong)
      .mockResolvedValue(undefined),
  });
  const responder = createSlackResponder(makeEvent(), bot, { initialMessageTs: "MAIN" });
  const answer = "x".repeat(3000) + "answer tail";
  await responder.respond(answer);
  await responder.replaceResponse(answer, {
    final: true,
    suggestions: ["More"],
    createOverflowLink: () => "https://example.com/view",
  });
  expect(bot.postInThread).toHaveBeenCalledExactlyOnceWith(
    "C001",
    "MAIN",
    expect.stringContaining("answer tail"),
  );
});

test("an unconfirmed Slack tail cannot finalize reply history on first delivery or retry", async () => {
  const lost = new Error("tail acknowledgement lost");
  const finish = vi.fn();
  const bot = makeSlackMessagingBot({
    postMessage: vi.fn().mockRejectedValueOnce(new Error("msg_too_long")).mockResolvedValue("MAIN"),
    postInThread: vi.fn().mockRejectedValueOnce(lost).mockResolvedValue("REPLAY"),
  });
  const responder = createSlackResponder(makeEvent(), bot, {
    history: { post: (send) => send(), finish },
  });
  const answer = "x".repeat(3000) + "answer tail";
  await responder.respond(answer);
  await expect(responder.replaceResponse(answer, { final: true })).rejects.toBe(lost);
  await expect(responder.replaceResponse(answer, { final: true })).rejects.toBe(lost);
  expect(bot.postInThread).toHaveBeenCalledTimes(1);
  expect(finish).not.toHaveBeenCalled();
});

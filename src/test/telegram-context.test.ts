import { replayFailedNotice } from "./fixtures/setup-notice-retry.js";
import { describe, expect, test, vi } from "vitest";
import { GrammyError } from "grammy";
import { TelegramMessagingBot } from "../adapters/telegram/bot.js";
import type { TelegramEvent, TelegramResponseBot } from "../adapters/telegram/types.js";
import { createTelegramResponder } from "../adapters/telegram/context.js";
import { createOfficeAddress } from "../office/index.js";

function firstCall<T>(calls: T[], name: string): T {
  const call = calls[0];
  if (!call) throw new Error(`${name} was not called`);
  return call;
}

function makeTelegramMessagingBot(overrides: Partial<TelegramResponseBot> = {}) {
  return {
    postMessageRaw: vi.fn().mockResolvedValue(1001),
    postReply: vi.fn().mockResolvedValue(1002),
    postPlainMessage: vi.fn().mockResolvedValue(undefined),
    updateMessage: vi.fn().mockResolvedValue(undefined),
    deleteMessageRaw: vi.fn().mockResolvedValue(undefined),
    sendTyping: vi.fn().mockResolvedValue(undefined),
    uploadFile: vi.fn().mockResolvedValue(undefined),
    addReaction: vi.fn().mockResolvedValue(undefined),
    getMessagingInfo: TelegramMessagingBot.prototype.getMessagingInfo,
    ...overrides,
  };
}

test.each([
  [
    "rate limit",
    new GrammyError(
      "rate limited",
      { ok: false, error_code: 429, description: "private-transport-canary" },
      "sendRichMessage",
      {},
    ),
    2,
  ],
  ["lost acknowledgement", new Error("private-transport-canary"), 1],
  [
    "ambiguous rate limit",
    Object.assign(new Error("private-transport-canary"), { ok: false, error_code: 429 }),
    1,
  ],
] as const)(
  "setup notice stays in its thread and retries only a confirmed refusal: %s",
  async (_, failure, attempts) => {
    const send = vi.fn().mockRejectedValueOnce(failure).mockResolvedValue(101);
    const bot = makeTelegramMessagingBot({ postReply: send });
    const event = makeEvent({ thread_ts: "1001" });
    const responder = createTelegramResponder(event, bot);
    await replayFailedNotice("telegram", event.address.conversationId, "1001", responder);
    expect(bot.postPlainMessage).not.toHaveBeenCalled();
    expect(bot.postMessageRaw).not.toHaveBeenCalled();
    expect(send.mock.calls).toEqual(
      Array.from({ length: attempts }, () => [
        123456,
        1001,
        "Couldn't start. Try again once. If it still fails, tell the operator which platform you used and when it happened.",
      ]),
    );
  },
);

function makeEvent(overrides: Partial<TelegramEvent> = {}): TelegramEvent {
  return {
    type: "message",
    address: createOfficeAddress("telegram", "123456"),
    conversationKind: "direct",
    ts: "1001",
    user: "U001",
    text: "hello",
    ...overrides,
  };
}

describe("react", () => {
  test("targets the triggering message", async () => {
    const bot = makeTelegramMessagingBot();
    const event = makeEvent({ ts: "1001" });
    const responder = createTelegramResponder(event, bot);

    await responder.react!("eyes");
    expect(bot.addReaction).toHaveBeenCalledWith("123456", "1001", "eyes");
  });

  test("is unavailable for a job notice, which has no message to react to", () => {
    const event = makeEvent({ ts: "job:a1b2c3d4" });
    const responder = createTelegramResponder(event, makeTelegramMessagingBot());

    expect(responder.react).toBeUndefined();
  });
});

describe("respond() — non-threaded", () => {
  test("first call posts to channel", async () => {
    const bot = makeTelegramMessagingBot();
    const event = makeEvent({ thread_ts: undefined });
    const responder = createTelegramResponder(event, bot);
    await responder.respond("hello");
    expect(bot.postMessageRaw).toHaveBeenCalledWith(123456, expect.stringContaining("hello"));
    expect(bot.postReply).not.toHaveBeenCalled();
  });

  test("subsequent calls update the same message", async () => {
    const bot = makeTelegramMessagingBot({ postMessageRaw: vi.fn().mockResolvedValue(2001) });
    const event = makeEvent({ thread_ts: undefined });
    const responder = createTelegramResponder(event, bot);
    await responder.respond("first");
    await responder.respond("second");
    expect(bot.postMessageRaw).toHaveBeenCalledTimes(1);
    expect(bot.updateMessage).toHaveBeenCalledWith(
      "123456",
      "2001",
      expect.stringContaining("second"),
    );
  });

  test("update call accumulates text with newline", async () => {
    const bot = makeTelegramMessagingBot({ postMessageRaw: vi.fn().mockResolvedValue(2001) });
    const event = makeEvent({ thread_ts: undefined });
    const responder = createTelegramResponder(event, bot);
    await responder.respond("line1");
    await responder.respond("line2");
    const updateCall = firstCall(vi.mocked(bot.updateMessage).mock.calls, "updateMessage");
    expect(updateCall[2]).toContain("line1");
    expect(updateCall[2]).toContain("line2");
  });

  test("logs only the canonical response after finalization", async () => {
    const bot = makeTelegramMessagingBot({ postMessageRaw: vi.fn().mockResolvedValue(2001) });
    const event = makeEvent({ thread_ts: undefined });
    const append = vi.fn();
    const confirm = vi.fn((id: string) => ({ id, append }));
    const responder = createTelegramResponder(event, bot, confirm);

    await responder.respond("partial");
    await responder.replaceResponse("partial delta");
    await responder.replaceResponse("canonical final", { final: true });

    expect(confirm).toHaveBeenCalledWith("2001");
    expect(append).toHaveBeenCalledExactlyOnceWith("canonical final");
  });

  test("passes the model's text through untouched", async () => {
    const bot = makeTelegramMessagingBot();
    const event = makeEvent({ thread_ts: undefined });
    const responder = createTelegramResponder(event, bot);
    await responder.respond("Usage: gws +read --id <ID> with **bold**");
    expect(bot.postMessageRaw).toHaveBeenCalledWith(
      123456,
      "Usage: gws +read --id <ID> with **bold**",
    );
  });

  test("an unconfirmed draft is not posted again as the answer grows", async () => {
    const bot = makeTelegramMessagingBot({
      postMessageRaw: vi
        .fn()
        .mockRejectedValueOnce(new Error("private-transport-canary"))
        .mockResolvedValue(2001),
    });
    const responder = createTelegramResponder(makeEvent(), bot);
    await responder.respond("first");
    await responder.respond("second");
    expect(bot.postPlainMessage).not.toHaveBeenCalled();
    await expect(responder.replaceResponse("final", { final: true })).rejects.toThrow();
    expect(bot.postMessageRaw).toHaveBeenCalledExactlyOnceWith(123456, "first");
  });
});

describe("respond() — threaded (reply to parent message)", () => {
  test("first call posts as reply to parent message", async () => {
    const bot = makeTelegramMessagingBot();
    const event = makeEvent({ ts: "1003", thread_ts: "1001" });
    const responder = createTelegramResponder(event, bot);
    await responder.respond("hello");
    expect(bot.postReply).toHaveBeenCalledWith(123456, 1001, expect.stringContaining("hello"));
    expect(bot.postMessageRaw).not.toHaveBeenCalled();
  });

  test("subsequent calls update the reply message", async () => {
    const bot = makeTelegramMessagingBot({ postReply: vi.fn().mockResolvedValue(3001) });
    const event = makeEvent({ ts: "1003", thread_ts: "1001" });
    const responder = createTelegramResponder(event, bot);
    await responder.respond("first");
    await responder.respond("second");
    expect(bot.postReply).toHaveBeenCalledTimes(1);
    expect(bot.updateMessage).toHaveBeenCalledWith(
      "123456",
      "3001",
      expect.stringContaining("second"),
    );
  });
});

describe("respondDiagnostic()", () => {
  test("non-threaded: posts a regular diagnostic message", async () => {
    const bot = makeTelegramMessagingBot({ postMessageRaw: vi.fn().mockResolvedValue(2001) });
    const event = makeEvent({ thread_ts: undefined });
    const responder = createTelegramResponder(event, bot);
    await responder.respond("main");
    vi.clearAllMocks();
    await responder.respondDiagnostic("detail");
    expect(bot.postMessageRaw).toHaveBeenCalledWith(123456, "detail");
    expect(bot.postReply).not.toHaveBeenCalled();
  });

  test("threaded: diagnostics and continuations stay on the parent", async () => {
    const bot = makeTelegramMessagingBot({ postReply: vi.fn().mockResolvedValue(3001) });
    const event = makeEvent({ ts: "1003", thread_ts: "1001" });
    const responder = createTelegramResponder(event, bot);
    await responder.replaceResponse("x".repeat(31000), { final: true });
    await responder.respondDiagnostic("detail");
    expect(bot.postReply).toHaveBeenCalledTimes(3);
    expect(bot.postReply).toHaveBeenNthCalledWith(2, 123456, 1001, expect.any(String));
    expect(bot.postReply).toHaveBeenLastCalledWith(123456, 1001, "detail");
    expect(bot.postMessageRaw).not.toHaveBeenCalled();
  });

  test("an unconfirmed diagnostic blocks only that notice, not the answer or later notices", async () => {
    const post = vi
      .fn()
      .mockResolvedValueOnce(800)
      .mockRejectedValueOnce(new Error("lost"))
      .mockResolvedValueOnce(801)
      .mockResolvedValueOnce(802);
    const bot = makeTelegramMessagingBot({ postMessageRaw: post });
    const responder = createTelegramResponder(makeEvent(), bot);
    const notice = "x".repeat(31000);
    await responder.respondDiagnostic(notice);
    await responder.respondDiagnostic(notice);
    await responder.replaceResponse("answer", { final: true });
    await responder.respondDiagnostic("detail");
    await responder.deleteResponse();
    expect(post).toHaveBeenCalledTimes(4);
    expect(vi.mocked(bot.deleteMessageRaw).mock.calls).toEqual([
      [123456, 800],
      [123456, 802],
      [123456, 801],
    ]);
  });

  test("non-threaded: can post before a main message exists", async () => {
    const bot = makeTelegramMessagingBot();
    const event = makeEvent({ thread_ts: undefined });
    const responder = createTelegramResponder(event, bot);
    await responder.respondDiagnostic("detail");
    expect(bot.postMessageRaw).toHaveBeenCalledWith(123456, "detail");
    expect(bot.postReply).not.toHaveBeenCalled();
  });
});

describe("setTyping()", () => {
  test("sends typing action immediately", async () => {
    const bot = makeTelegramMessagingBot();
    const event = makeEvent({ thread_ts: undefined });
    const responder = createTelegramResponder(event, bot);
    await responder.setTyping(true);
    expect(bot.sendTyping).toHaveBeenCalledWith(123456);
    expect(bot.postMessageRaw).not.toHaveBeenCalled();
  });

  test("does not post placeholder message", async () => {
    const bot = makeTelegramMessagingBot();
    const event = makeEvent({ ts: "1003", thread_ts: "1001" });
    const responder = createTelegramResponder(event, bot);
    await responder.setTyping(true);
    expect(bot.sendTyping).toHaveBeenCalledWith(123456);
    expect(bot.postReply).not.toHaveBeenCalled();
    expect(bot.postMessageRaw).not.toHaveBeenCalled();
  });

  test("setTyping(false) does nothing if not typing", async () => {
    const bot = makeTelegramMessagingBot();
    const event = makeEvent();
    const responder = createTelegramResponder(event, bot);
    await responder.setTyping(false);
    expect(bot.postMessageRaw).not.toHaveBeenCalled();
    expect(bot.sendTyping).not.toHaveBeenCalled();
  });

  test("setTyping(true) twice does not duplicate interval", async () => {
    const bot = makeTelegramMessagingBot();
    const event = makeEvent({ thread_ts: undefined });
    const responder = createTelegramResponder(event, bot);
    await responder.setTyping(true);
    await responder.setTyping(true);
    expect(bot.sendTyping).toHaveBeenCalledTimes(1);
  });

  test("setTyping(false) allows re-triggering", async () => {
    const bot = makeTelegramMessagingBot();
    const event = makeEvent({ thread_ts: undefined });
    const responder = createTelegramResponder(event, bot);
    await responder.setTyping(true);
    await responder.setTyping(false);
    vi.clearAllMocks();
    await responder.setTyping(true);
    expect(bot.sendTyping).toHaveBeenCalledTimes(1);
  });
});

describe("setWorking()", () => {
  test("setWorking(false) allows typing to be re-triggered", async () => {
    const bot = makeTelegramMessagingBot();
    const event = makeEvent({ thread_ts: undefined });
    const responder = createTelegramResponder(event, bot);
    await responder.setTyping(true);
    await responder.setWorking(false);
    vi.clearAllMocks();
    await responder.setTyping(true);
    expect(bot.sendTyping).toHaveBeenCalledTimes(1);
  });

  test("respond() does not append working indicator", async () => {
    const bot = makeTelegramMessagingBot();
    const event = makeEvent({ thread_ts: undefined });
    const responder = createTelegramResponder(event, bot);
    await responder.respond("content");
    const posted = firstCall(vi.mocked(bot.postMessageRaw).mock.calls, "postMessageRaw")[1];
    expect(posted).toBe("content");
  });
});

describe("replaceResponse()", () => {
  test("replaces accumulated text entirely", async () => {
    const bot = makeTelegramMessagingBot({ postMessageRaw: vi.fn().mockResolvedValue(2001) });
    const event = makeEvent({ thread_ts: undefined });
    const responder = createTelegramResponder(event, bot);
    await responder.respond("original text");
    await responder.replaceResponse("replacement", { final: true });
    const updateCall = firstCall(vi.mocked(bot.updateMessage).mock.calls, "updateMessage");
    expect(updateCall[2]).not.toContain("original text");
    expect(updateCall[2]).toContain("replacement");
  });

  test("a flushed shorter draft retires old continuations even when the final text is unchanged", async () => {
    vi.useFakeTimers();
    try {
      const post = vi.fn().mockResolvedValueOnce(1001).mockResolvedValueOnce(1002);
      const bot = makeTelegramMessagingBot({ postMessageRaw: post });
      const responder = createTelegramResponder(makeEvent(), bot);
      await responder.replaceResponse("x".repeat(31000));
      await responder.replaceResponse("short");
      await vi.advanceTimersByTimeAsync(1000);
      expect(bot.updateMessage).toHaveBeenCalledExactlyOnceWith("123456", "1001", "short");
      await responder.replaceResponse("short", { final: true });
      await responder.setWorking(false);
      expect(bot.deleteMessageRaw).toHaveBeenCalledExactlyOnceWith(123456, 1002);
      expect(bot.updateMessage).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  test.each(["refused", "unknown"])(
    "a %s tail deletion cannot certify a shorter final",
    async (outcome) => {
      vi.useFakeTimers();
      try {
        const failure =
          outcome === "refused"
            ? new GrammyError(
                "rate limited",
                { ok: false, error_code: 429, description: "rate limited" },
                "deleteMessage",
                {},
              )
            : Error("delete acknowledgement lost");
        const remove = vi.fn().mockRejectedValueOnce(failure).mockResolvedValue(undefined);
        const post = vi.fn().mockResolvedValueOnce(1001).mockResolvedValueOnce(1002);
        const bot = makeTelegramMessagingBot({ postMessageRaw: post, deleteMessageRaw: remove });
        const append = vi.fn();
        const responder = createTelegramResponder(makeEvent(), bot, (id) => ({ id, append }));
        await responder.replaceResponse("x".repeat(31000));
        await responder.replaceResponse("short");
        await vi.advanceTimersByTimeAsync(1000);
        await expect(responder.replaceResponse("short", { final: true })).rejects.toBe(failure);
        expect(append).not.toHaveBeenCalled();
        await responder.deleteResponse();
        expect(remove.mock.calls.map(([, id]) => id)).toEqual(
          outcome === "refused" ? [1002, 1002, 1001] : [1002, 1001],
        );
      } finally {
        vi.useRealTimers();
      }
    },
  );

  test("only a visibly different Telegram keyboard can supersede an unconfirmed edit", async () => {
    const lost = Error("lost acknowledgement");
    const update = vi.fn().mockRejectedValueOnce(lost).mockResolvedValue(undefined);
    const responder = createTelegramResponder(
      makeEvent(),
      makeTelegramMessagingBot({ updateMessage: update }),
    );
    await responder.replaceResponse("draft");
    const finish = (...suggestions: string[]) =>
      responder.replaceResponse("answer", { final: true, suggestions });
    await expect(finish("More")).rejects.toBe(lost);
    await expect(finish("More", "x".repeat(129))).rejects.toBe(lost);
    await finish("Less");
    await finish("More");
    expect(
      update.mock.calls.map(([, , , keyboard]) => keyboard.inline_keyboard[0][0].text),
    ).toEqual(["More", "Less", "More"]);
  });

  test("changing the final keyboard does not authorize replaying a plain head edit", async () => {
    const lost = Error("lost acknowledgement");
    const update = vi.fn().mockRejectedValueOnce(lost).mockResolvedValue(undefined);
    const responder = createTelegramResponder(
      makeEvent(),
      makeTelegramMessagingBot({ updateMessage: update }),
    );
    await responder.replaceResponse("draft");
    for (const button of ["More", "Less"])
      await expect(
        responder.replaceResponse("x".repeat(31000), { final: true, suggestions: [button] }),
      ).rejects.toBe(lost);
    expect(update).toHaveBeenCalledOnce();
  });

  test("an empty final cannot confirm a draft that lost its acknowledgement", async () => {
    const lost = Error("lost acknowledgement");
    const bot = makeTelegramMessagingBot({ postMessageRaw: vi.fn().mockRejectedValue(lost) });
    const responder = createTelegramResponder(makeEvent(), bot);
    await responder.replaceResponse("draft");
    await expect(responder.replaceResponse("", { final: true })).rejects.toBe(lost);
    expect(bot.postMessageRaw).toHaveBeenCalledOnce();
  });

  test("replaceResponse splits long text into continuation messages", async () => {
    const bot = makeTelegramMessagingBot({ postMessageRaw: vi.fn().mockResolvedValue(2001) });
    const event = makeEvent({ thread_ts: undefined });
    const responder = createTelegramResponder(event, bot);
    await responder.setWorking(false);
    await responder.replaceResponse("x".repeat(31000));
    const posted = firstCall(vi.mocked(bot.postMessageRaw).mock.calls, "postMessageRaw")[1];
    expect(posted.length).toBeLessThanOrEqual(30000);
    expect(posted).toContain("continued");
    expect(bot.postMessageRaw).toHaveBeenCalledTimes(2);
  });

  test("a markdown table is sent as written, for Telegram to render", async () => {
    const bot = makeTelegramMessagingBot();
    const event = makeEvent({ thread_ts: undefined });
    const responder = createTelegramResponder(event, bot);
    const table = "| Name |\n| --- |\n| Alice |";
    await responder.replaceResponse(table);
    expect(bot.postMessageRaw).toHaveBeenCalledWith(123456, table);
  });
});

describe("text splitting", () => {
  test("text past the message ceiling is split", async () => {
    const bot = makeTelegramMessagingBot();
    const event = makeEvent({ thread_ts: undefined });
    const responder = createTelegramResponder(event, bot);
    await responder.respond("x".repeat(31000));
    const posted = firstCall(vi.mocked(bot.postMessageRaw).mock.calls, "postMessageRaw")[1];
    expect(posted.length).toBeLessThanOrEqual(30000);
    expect(posted).toContain("continued");
    expect(bot.postMessageRaw).toHaveBeenCalledTimes(2);
  });

  test("text at the ceiling is not split when not working", async () => {
    const bot = makeTelegramMessagingBot();
    const event = makeEvent({ thread_ts: undefined });
    const responder = createTelegramResponder(event, bot);
    await responder.setWorking(false);
    await responder.respond("x".repeat(30000));
    const posted = firstCall(vi.mocked(bot.postMessageRaw).mock.calls, "postMessageRaw")[1];
    expect(posted.length).toBe(30000);
    expect(posted).not.toContain("continued");
    expect(bot.postMessageRaw).toHaveBeenCalledTimes(1);
  });

  test("text one character past the ceiling is split", async () => {
    const bot = makeTelegramMessagingBot();
    const event = makeEvent({ thread_ts: undefined });
    const responder = createTelegramResponder(event, bot);
    await responder.respond("x".repeat(30001));
    const posted = firstCall(vi.mocked(bot.postMessageRaw).mock.calls, "postMessageRaw")[1];
    expect(posted.length).toBeLessThanOrEqual(30000);
    expect(posted).toContain("continued");
    expect(bot.postMessageRaw).toHaveBeenCalledTimes(2);
  });
});

describe("deleteResponse()", () => {
  test("deletes main message", async () => {
    const bot = makeTelegramMessagingBot({
      postMessageRaw: vi.fn().mockResolvedValue(2001),
      postReply: vi.fn().mockResolvedValue(3001),
    });
    const event = makeEvent({ thread_ts: undefined });
    const responder = createTelegramResponder(event, bot);
    await responder.respond("main");
    await responder.deleteResponse();
    expect(bot.deleteMessageRaw).toHaveBeenCalledWith(123456, 2001);
    expect(bot.deleteMessageRaw).toHaveBeenCalledTimes(1);
  });

  test("does nothing if no message was created", async () => {
    const bot = makeTelegramMessagingBot();
    const event = makeEvent();
    const responder = createTelegramResponder(event, bot);
    await responder.deleteResponse();
    expect(bot.deleteMessageRaw).not.toHaveBeenCalled();
  });
});

describe("uploadFile()", () => {
  test("calls bot.uploadFile with channel, path, and title", async () => {
    const bot = makeTelegramMessagingBot();
    const event = makeEvent({ thread_ts: undefined });
    const responder = createTelegramResponder(event, bot);
    await responder.uploadFile("/path/to/file.txt", "My File");
    expect(bot.uploadFile).toHaveBeenCalledWith("123456", "/path/to/file.txt", "My File");
  });

  test("calls bot.uploadFile without title", async () => {
    const bot = makeTelegramMessagingBot();
    const event = makeEvent({ thread_ts: undefined });
    const responder = createTelegramResponder(event, bot);
    await responder.uploadFile("/path/to/image.png");
    expect(bot.uploadFile).toHaveBeenCalledWith("123456", "/path/to/image.png", undefined);
  });
});

describe("streaming lifecycle", () => {
  test("delta streaming posts then updates the same message", async () => {
    vi.useFakeTimers();
    const bot = makeTelegramMessagingBot();
    const event = makeEvent({ thread_ts: undefined });
    const responder = createTelegramResponder(event, bot);

    await responder.replaceResponse("hello");
    vi.advanceTimersByTime(2000);
    await responder.replaceResponse(`hello${" world".repeat(20)}`);
    await responder.replaceResponse("hello final", { final: true });
    vi.useRealTimers();

    expect(bot.postMessageRaw).toHaveBeenCalledWith(123456, expect.stringContaining("hello"));
    expect(bot.updateMessage).toHaveBeenCalledWith(
      "123456",
      "1001",
      expect.stringContaining("world"),
    );
    expect(bot.updateMessage).toHaveBeenLastCalledWith("123456", "1001", "hello final");
  });
});

describe("platform info", () => {
  test("name is 'telegram'", () => {
    const platform = makeTelegramMessagingBot().getMessagingInfo();
    expect(platform.name).toBe("telegram");
  });

  test("formattingGuide asks for ordinary Markdown", () => {
    const platform = makeTelegramMessagingBot().getMessagingInfo();
    expect(platform.formattingGuide).toContain("Markdown");
    expect(platform.formattingGuide).not.toContain("<b>");
  });

  test("does not show usage summary diagnostics", () => {
    const platform = makeTelegramMessagingBot().getMessagingInfo();
    expect(platform.diagnostics?.showUsageSummary).not.toBe(true);
  });

  test("channels and users are empty (Telegram has no guild registry)", () => {
    const platform = makeTelegramMessagingBot().getMessagingInfo();
    expect(platform.channels).toEqual([]);
    expect(platform.users).toEqual([]);
  });
});

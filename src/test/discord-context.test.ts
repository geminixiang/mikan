import { replayFailedNotice } from "./fixtures/setup-notice-retry.js";
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { DiscordMessagingBot } from "../adapters/discord/bot.js";
import type { DiscordEvent, DiscordResponseBot } from "../adapters/discord/types.js";
import { createDiscordResponder, DiscordLookupFailed } from "../adapters/discord/context.js";
import { DISCORD_V2_TEXT_LIMIT } from "../adapters/discord/components.js";
import { formatDiscordMarkdown } from "../adapters/discord/format.js";
import { createOfficeAddress } from "../office/index.js";

type FakeDiscordBot = DiscordResponseBot &
  Pick<DiscordMessagingBot, "getAllChannels" | "getAllUsers">;

function makeDiscordMessagingBot(overrides: Partial<FakeDiscordBot> = {}): FakeDiscordBot {
  return {
    postReply: vi.fn().mockResolvedValue("MSG002"),
    postInThread: vi.fn().mockResolvedValue("MSG003"),
    updateMessageRaw: vi.fn().mockResolvedValue(undefined),
    deleteMessageRaw: vi.fn().mockResolvedValue(undefined),
    sendTyping: vi.fn().mockResolvedValue(undefined),
    uploadFile: vi.fn().mockResolvedValue(undefined),
    addReaction: vi.fn().mockResolvedValue(undefined),
    getAllChannels: vi.fn().mockReturnValue([]),
    getAllUsers: vi.fn().mockReturnValue([]),
    postMessage: vi.fn().mockResolvedValue("MSG001"),
    getMessagingInfo: DiscordMessagingBot.prototype.getMessagingInfo,
    ...overrides,
  };
}

function firstCall<T>(calls: T[], name: string): T {
  const call = calls[0];
  if (!call) throw new Error(`${name} was not called`);
  return call;
}

test.each([
  ["unavailable", new DiscordLookupFailed("private-transport-canary"), 2],
  ["unconfirmed", new Error("private-transport-canary"), 1],
] as const)(
  "%s setup notice stays in its thread without leaking transport details",
  async (_outcome, error, attempts) => {
    const send = vi.fn().mockRejectedValueOnce(error).mockResolvedValue("101");
    const bot = makeDiscordMessagingBot({ postInThread: send });
    const event = makeEvent({ thread_ts: "1001" });
    const responder = createDiscordResponder(event, bot, undefined);
    await replayFailedNotice("discord", event.address.conversationId, "1001", responder);
    expect(bot.postMessage).not.toHaveBeenCalled();
    expect(send.mock.calls).toEqual(
      Array.from({ length: attempts }, () => [
        event.address.conversationId,
        "1001",
        "Couldn't start. Try again once. If it still fails, tell the operator which platform you used and when it happened.",
      ]),
    );
  },
);

function makeEvent(overrides: Partial<DiscordEvent> = {}): DiscordEvent {
  return {
    type: "mention",
    address: createOfficeAddress("discord", "CH001"),
    conversationKind: "shared",
    ts: "MSG001",
    user: "U001",
    text: "hello",
    ...overrides,
  };
}

describe("react", () => {
  test("targets the triggering message", async () => {
    const bot = makeDiscordMessagingBot();
    const event = makeEvent({ ts: "MSG001" });
    const responder = createDiscordResponder(event, bot, undefined);

    await responder.react!("eyes");
    expect(bot.addReaction).toHaveBeenCalledWith("CH001", "MSG001", "eyes");
  });

  test.each(["event:reminder.json", "job:a1b2c3d4"])(
    "is unavailable for the synthetic message reference %s",
    (ts) => {
      const bot = makeDiscordMessagingBot();
      const responder = createDiscordResponder(makeEvent({ ts }), bot, undefined);

      expect(responder.react).toBeUndefined();
    },
  );
});

describe("a job notice", () => {
  test("is answered in the channel, not as a reply to its synthetic ID", async () => {
    const bot = makeDiscordMessagingBot();
    const event = makeEvent({ ts: "job:a1b2c3d4", sessionKey: "CH001" });
    const responder = createDiscordResponder(event, bot, undefined);

    await responder.respond("the build passed");
    expect(bot.postReply).not.toHaveBeenCalled();
    expect(bot.postMessage).toHaveBeenCalledWith("CH001", expect.stringContaining("build passed"));
  });

  test("is answered in the thread its session replies in", async () => {
    const bot = makeDiscordMessagingBot();
    const event = makeEvent({ ts: "job:a1b2c3d4", thread_ts: "TH9", sessionKey: "CH001:TH9" });
    const responder = createDiscordResponder(event, bot, undefined);

    await responder.respond("the build passed");
    expect(bot.postInThread).toHaveBeenCalledWith(
      "CH001",
      "TH9",
      expect.stringContaining("build passed"),
    );
  });
});

describe("respond() — non-threaded (replies to trigger message)", () => {
  test("first call posts as reply to the trigger message", async () => {
    const bot = makeDiscordMessagingBot();
    const event = makeEvent({ ts: "MSG001", thread_ts: undefined });
    const responder = createDiscordResponder(event, bot, undefined);
    await responder.respond("hello");
    expect(bot.postReply).toHaveBeenCalledWith("CH001", "MSG001", expect.stringContaining("hello"));
    expect(bot.postInThread).not.toHaveBeenCalled();
  });

  test("subsequent calls update the same message", async () => {
    const bot = makeDiscordMessagingBot({ postReply: vi.fn().mockResolvedValue("REPLY001") });
    const event = makeEvent({ ts: "MSG001", thread_ts: undefined });
    const responder = createDiscordResponder(event, bot, undefined);
    await responder.respond("first");
    await responder.respond("second");
    expect(bot.postReply).toHaveBeenCalledTimes(1);
    expect(bot.updateMessageRaw).toHaveBeenCalledWith(
      "CH001",
      "REPLY001",
      expect.stringContaining("second"),
    );
  });

  test("update call accumulates text with newline", async () => {
    const bot = makeDiscordMessagingBot({ postReply: vi.fn().mockResolvedValue("REPLY001") });
    const event = makeEvent({ thread_ts: undefined });
    const responder = createDiscordResponder(event, bot, undefined);
    await responder.respond("line1");
    await responder.respond("line2");
    const updateCall = firstCall(vi.mocked(bot.updateMessageRaw).mock.calls, "updateMessageRaw");
    expect(updateCall[2]).toContain("line1");
    expect(updateCall[2]).toContain("line2");
  });

  test("synthetic event without a Discord message id posts to the channel", async () => {
    const bot = makeDiscordMessagingBot({ postMessage: vi.fn().mockResolvedValue("BOT_MSG") });
    const event = makeEvent({
      ts: "event:one-shot-1777454334068.json",
      thread_ts: undefined,
      text: "run",
    });
    const responder = createDiscordResponder(event, bot, undefined);
    await responder.respond("hello");
    expect(bot.postMessage).toHaveBeenCalledWith("CH001", expect.stringContaining("hello"));
    expect(bot.postReply).not.toHaveBeenCalled();
    expect(bot.postInThread).not.toHaveBeenCalled();
  });
});

describe("respond() — threaded", () => {
  test("first call posts in thread", async () => {
    const bot = makeDiscordMessagingBot();
    const event = makeEvent({ ts: "MSG003", thread_ts: "THREAD001" });
    const responder = createDiscordResponder(event, bot, undefined);
    await responder.respond("hello");
    expect(bot.postInThread).toHaveBeenCalledWith(
      "CH001",
      "THREAD001",
      expect.stringContaining("hello"),
    );
    expect(bot.postReply).not.toHaveBeenCalled();
  });

  test("subsequent calls update the thread message", async () => {
    const bot = makeDiscordMessagingBot({
      postInThread: vi.fn().mockResolvedValue("THREAD_MSG001"),
    });
    const event = makeEvent({ ts: "MSG003", thread_ts: "THREAD001" });
    const responder = createDiscordResponder(event, bot, undefined);
    await responder.respond("first");
    await responder.respond("second");
    expect(bot.postInThread).toHaveBeenCalledTimes(1);
    expect(bot.updateMessageRaw).toHaveBeenCalledWith(
      "THREAD001",
      "THREAD_MSG001",
      expect.stringContaining("second"),
    );
  });
});

describe("respondDiagnostic()", () => {
  test("non-threaded: posts as a reply to the trigger message", async () => {
    const bot = makeDiscordMessagingBot({ postReply: vi.fn().mockResolvedValue("BOT_MSG") });
    const event = makeEvent({ thread_ts: undefined });
    const responder = createDiscordResponder(event, bot, undefined);
    await responder.respond("main");
    vi.clearAllMocks();
    await responder.respondDiagnostic("detail");
    expect(bot.postReply).toHaveBeenCalledWith("CH001", "MSG001", "detail");
    expect(bot.postInThread).not.toHaveBeenCalled();
  });

  test("threaded: posts in the platform thread", async () => {
    const bot = makeDiscordMessagingBot({ postInThread: vi.fn().mockResolvedValue("THREAD_MSG") });
    const event = makeEvent({ ts: "MSG003", thread_ts: "THREAD001" });
    const responder = createDiscordResponder(event, bot, undefined);
    await responder.respond("main");
    vi.clearAllMocks();
    await responder.respondDiagnostic("detail");
    expect(bot.postInThread).toHaveBeenCalledWith("CH001", "THREAD001", "detail");
  });

  test("non-threaded: can post before a main message exists", async () => {
    const bot = makeDiscordMessagingBot();
    const event = makeEvent({ thread_ts: undefined });
    const responder = createDiscordResponder(event, bot, undefined);
    await responder.respondDiagnostic("detail");
    expect(bot.postReply).toHaveBeenCalledWith("CH001", "MSG001", "detail");
    expect(bot.postInThread).not.toHaveBeenCalled();
  });

  test("synthetic event: diagnostics after main response reply to bot message", async () => {
    const bot = makeDiscordMessagingBot({ postMessage: vi.fn().mockResolvedValue("BOT_MSG") });
    const event = makeEvent({
      ts: "event:one-shot-1777454334068.json",
      thread_ts: undefined,
      text: "run",
    });
    const responder = createDiscordResponder(event, bot, undefined);
    await responder.respond("main");
    vi.clearAllMocks();
    await responder.respondDiagnostic("detail");
    expect(bot.postReply).toHaveBeenCalledWith("CH001", "BOT_MSG", "detail");
    expect(bot.postMessage).not.toHaveBeenCalled();
  });

  test("synthetic event: diagnostics before main response post to the channel", async () => {
    const bot = makeDiscordMessagingBot({ postMessage: vi.fn().mockResolvedValue("DIAG_MSG") });
    const event = makeEvent({
      ts: "event:one-shot-1777454334068.json",
      thread_ts: undefined,
      text: "run",
    });
    const responder = createDiscordResponder(event, bot, undefined);
    await responder.respondDiagnostic("detail");
    expect(bot.postMessage).toHaveBeenCalledWith("CH001", "detail");
    expect(bot.postReply).not.toHaveBeenCalled();
    expect(bot.postInThread).not.toHaveBeenCalled();
  });
});

describe("setTyping()", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test("sends typing indicator (persistent)", async () => {
    const bot = makeDiscordMessagingBot();
    const event = makeEvent({ ts: "MSG001", thread_ts: undefined });
    const responder = createDiscordResponder(event, bot, undefined);
    await responder.setTyping(true);
    expect(bot.sendTyping).toHaveBeenCalledWith("CH001");
    expect(bot.postReply).not.toHaveBeenCalled();
  });

  test("typing repeats every 8 seconds and stops after the first response", async () => {
    const bot = makeDiscordMessagingBot();
    const responder = createDiscordResponder(makeEvent(), bot, undefined);

    await responder.setTyping(true);
    expect(bot.sendTyping).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(7999);
    expect(bot.sendTyping).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(bot.sendTyping).toHaveBeenCalledTimes(2);
    expect(bot.sendTyping).toHaveBeenNthCalledWith(2, "CH001");

    await responder.respond("hello");
    expect(bot.postReply).toHaveBeenCalledWith("CH001", "MSG001", "hello ...");
    await vi.advanceTimersByTimeAsync(16000);
    expect(bot.sendTyping).toHaveBeenCalledTimes(2);
  });

  test("setTyping(false) stops typing and allows restart", async () => {
    const bot = makeDiscordMessagingBot();
    const event = makeEvent({ thread_ts: undefined });
    const responder = createDiscordResponder(event, bot, undefined);
    await responder.setTyping(true);
    await responder.setTyping(false);
    vi.clearAllMocks();
    await responder.setTyping(true);
    expect(bot.sendTyping).toHaveBeenCalledWith("CH001");
  });

  test("threaded: sends typing indicator", async () => {
    const bot = makeDiscordMessagingBot();
    const event = makeEvent({ ts: "MSG003", thread_ts: "THREAD001" });
    const responder = createDiscordResponder(event, bot, undefined);
    await responder.setTyping(true);
    expect(bot.sendTyping).toHaveBeenCalledWith("THREAD001");
    expect(bot.postInThread).not.toHaveBeenCalled();
    await responder.setTyping(false);
  });

  test("setTyping(false) does nothing", async () => {
    const bot = makeDiscordMessagingBot();
    const event = makeEvent();
    const responder = createDiscordResponder(event, bot, undefined);
    await responder.setTyping(false);
    expect(bot.postReply).not.toHaveBeenCalled();
    expect(bot.postInThread).not.toHaveBeenCalled();
    expect(bot.sendTyping).not.toHaveBeenCalled();
  });

  test("setTyping(true) while already typing does not start a second interval", async () => {
    const bot = makeDiscordMessagingBot();
    const event = makeEvent({ thread_ts: undefined });
    const responder = createDiscordResponder(event, bot, undefined);
    await responder.setTyping(true);
    vi.clearAllMocks();
    await responder.setTyping(true);
    expect(bot.postReply).not.toHaveBeenCalled();
    expect(bot.sendTyping).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(8000);
    expect(bot.sendTyping).toHaveBeenCalledTimes(1);
  });

  test("event: sends typing indicator", async () => {
    const bot = makeDiscordMessagingBot();
    const event = makeEvent({
      ts: "event:one-shot-1777454334068.json",
      thread_ts: undefined,
      text: "run deploy",
    });
    const responder = createDiscordResponder(event, bot, undefined);
    await responder.setTyping(true);
    expect(bot.sendTyping).toHaveBeenCalledWith("CH001");
    expect(bot.postReply).not.toHaveBeenCalled();
  });
});

describe("setWorking()", () => {
  test("respond() while working appends indicator", async () => {
    const bot = makeDiscordMessagingBot();
    const event = makeEvent({ thread_ts: undefined });
    const responder = createDiscordResponder(event, bot, undefined);
    await responder.respond("content");
    const posted = firstCall(vi.mocked(bot.postReply).mock.calls, "postReply")[2];
    expect(posted).toContain(" ...");
  });

  test("setWorking(false) removes indicator on update", async () => {
    const bot = makeDiscordMessagingBot({ postReply: vi.fn().mockResolvedValue("REPLY001") });
    const event = makeEvent({ thread_ts: undefined });
    const responder = createDiscordResponder(event, bot, undefined);
    await responder.respond("content");
    await responder.setWorking(false);
    const updateCall = firstCall(vi.mocked(bot.updateMessageRaw).mock.calls, "updateMessageRaw");
    expect(updateCall[2]).not.toContain(" ...");
    expect(updateCall[2]).toContain("content");
  });
});

describe("replaceResponse()", () => {
  test("replaces accumulated text entirely", async () => {
    const bot = makeDiscordMessagingBot({ postReply: vi.fn().mockResolvedValue("REPLY001") });
    const event = makeEvent({ thread_ts: undefined });
    const responder = createDiscordResponder(event, bot, undefined);
    await responder.respond("original text");
    await responder.replaceResponse("replacement", { final: true });
    const updateCall = firstCall(vi.mocked(bot.updateMessageRaw).mock.calls, "updateMessageRaw");
    expect(updateCall[2]).not.toContain("original text");
    expect(updateCall[2]).toContain("replacement");
  });
});

describe("text splitting", () => {
  test("removing the working indicator cannot replay an unconfirmed Discord tail", async () => {
    const lost = new Error("lost after dispatch");
    const postReply = vi.fn().mockResolvedValueOnce("head").mockRejectedValueOnce(lost);
    const bot = makeDiscordMessagingBot({ postReply });
    const responder = createDiscordResponder(makeEvent(), bot, undefined);
    const text = "x".repeat(DISCORD_V2_TEXT_LIMIT);
    await responder.replaceResponse(text);
    await expect(responder.replaceResponse(text + "end", { final: true })).rejects.toBe(lost);
    await expect(responder.replaceResponse("short", { final: true })).rejects.toBe(lost);
    await responder.setWorking(false);
    expect(postReply).toHaveBeenCalledTimes(2);
  });

  test("text past the Components V2 ceiling is split", async () => {
    const bot = makeDiscordMessagingBot();
    const event = makeEvent({ thread_ts: undefined });
    const responder = createDiscordResponder(event, bot, undefined);
    await responder.respond("x".repeat(DISCORD_V2_TEXT_LIMIT + 200));
    const posted = firstCall(vi.mocked(bot.postReply).mock.calls, "postReply")[2];
    expect(posted.length).toBeLessThanOrEqual(DISCORD_V2_TEXT_LIMIT);
    expect(posted).toContain("continued");
    expect(bot.postReply).toHaveBeenCalledTimes(2);
  });

  test("text exactly at 1900 chars is not split when not working", async () => {
    const bot = makeDiscordMessagingBot();
    const event = makeEvent({ thread_ts: undefined });
    const responder = createDiscordResponder(event, bot, undefined);
    await responder.setWorking(false);
    await responder.respond("x".repeat(1900));
    const posted = firstCall(vi.mocked(bot.postReply).mock.calls, "postReply")[2];
    expect(posted.length).toBe(1900);
    expect(posted).not.toContain("continued");
    expect(bot.postReply).toHaveBeenCalledTimes(1);
  });

  test("text just past the ceiling is split", async () => {
    const bot = makeDiscordMessagingBot();
    const event = makeEvent({ thread_ts: undefined });
    const responder = createDiscordResponder(event, bot, undefined);
    await responder.respond("x".repeat(DISCORD_V2_TEXT_LIMIT - 99));
    const posted = firstCall(vi.mocked(bot.postReply).mock.calls, "postReply")[2];
    expect(posted.length).toBeLessThanOrEqual(DISCORD_V2_TEXT_LIMIT);
    expect(posted).toContain("continued");
    expect(bot.postReply).toHaveBeenCalledTimes(2);
  });
});

describe("deleteResponse()", () => {
  test("thread reactions, files and multipart cleanup stay off the parent channel", async () => {
    const bot = makeDiscordMessagingBot({
      postInThread: vi.fn().mockResolvedValueOnce("head").mockResolvedValueOnce("tail"),
    });
    const responder = createDiscordResponder(makeEvent({ thread_ts: "thread" }), bot, undefined);
    await responder.react!("eyes");
    await responder.replaceResponse("x".repeat(DISCORD_V2_TEXT_LIMIT), { final: true });
    await responder.uploadFile("report.csv", "report");
    await responder.deleteResponse();
    expect(vi.mocked(bot.deleteMessageRaw).mock.calls).toEqual([
      ["thread", "tail"],
      ["thread", "head"],
    ]);
    expect(bot.addReaction).toHaveBeenCalledExactlyOnceWith("thread", "MSG001", "eyes");
    expect(bot.uploadFile).toHaveBeenCalledExactlyOnceWith("thread", "report.csv", "report");
  });

  test("deletes main message", async () => {
    const bot = makeDiscordMessagingBot({
      postReply: vi.fn().mockResolvedValue("MAIN_MSG"),
      postInThread: vi.fn().mockResolvedValue("THREAD_MSG"),
    });
    const event = makeEvent({ thread_ts: undefined });
    const responder = createDiscordResponder(event, bot, undefined);
    await responder.respond("main");
    await responder.deleteResponse();
    expect(bot.deleteMessageRaw).toHaveBeenCalledWith("CH001", "MAIN_MSG");
    expect(bot.deleteMessageRaw).toHaveBeenCalledTimes(1);
  });

  test("does nothing if no message was created", async () => {
    const bot = makeDiscordMessagingBot();
    const event = makeEvent();
    const responder = createDiscordResponder(event, bot, undefined);
    await responder.deleteResponse();
    expect(bot.deleteMessageRaw).not.toHaveBeenCalled();
  });
});

describe("uploadFile()", () => {
  test("calls bot.uploadFile with channel, path, and title", async () => {
    const bot = makeDiscordMessagingBot();
    const event = makeEvent({ thread_ts: undefined });
    const responder = createDiscordResponder(event, bot, undefined);
    await responder.uploadFile("/path/to/file.txt", "My File");
    expect(bot.uploadFile).toHaveBeenCalledWith("CH001", "/path/to/file.txt", "My File");
  });

  test("calls bot.uploadFile without title", async () => {
    const bot = makeDiscordMessagingBot();
    const event = makeEvent({ thread_ts: undefined });
    const responder = createDiscordResponder(event, bot, undefined);
    await responder.uploadFile("/path/to/image.png");
    expect(bot.uploadFile).toHaveBeenCalledWith("CH001", "/path/to/image.png", undefined);
  });
});

describe("streaming lifecycle", () => {
  test("delta streaming posts then updates the same message", async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const bot = makeDiscordMessagingBot();
    const event = makeEvent({ thread_ts: undefined });
    const responder = createDiscordResponder(event, bot, undefined);

    await responder.replaceResponse("hello");
    vi.advanceTimersByTime(2000);
    await responder.replaceResponse(`hello${" world".repeat(20)}`);
    await responder.replaceResponse("hello final", { final: true });

    expect(bot.postReply).toHaveBeenCalledWith("CH001", "MSG001", expect.stringContaining("hello"));
    expect(bot.updateMessageRaw).toHaveBeenCalledWith(
      "CH001",
      "MSG002",
      expect.stringContaining("world"),
    );
    expect(bot.updateMessageRaw).toHaveBeenLastCalledWith("CH001", "MSG002", "hello final");
  });
});

test("a final table is written once, already laid out for Discord", async () => {
  const bot = makeDiscordMessagingBot();
  const responder = createDiscordResponder(makeEvent({ thread_ts: undefined }), bot, undefined);
  const table = "| A | B |\n| - | - |\n| 1 | 2 |";

  await responder.replaceResponse(table);
  await responder.replaceResponse(table, { final: true });
  await responder.setWorking(false);

  expect(formatDiscordMarkdown(table)).not.toBe(table);
  expect(vi.mocked(bot.updateMessageRaw).mock.calls).toEqual([
    ["CH001", "MSG002", formatDiscordMarkdown(table)],
  ]);
});

describe("platform info", () => {
  test("name is 'discord'", () => {
    const platform = makeDiscordMessagingBot().getMessagingInfo();
    expect(platform.name).toBe("discord");
  });

  test("formattingGuide mentions markdown syntax", () => {
    const platform = makeDiscordMessagingBot().getMessagingInfo();
    expect(platform.formattingGuide).toContain("**");
  });

  test("does not show usage summary diagnostics", () => {
    const platform = makeDiscordMessagingBot().getMessagingInfo();
    expect(platform.diagnostics?.showUsageSummary).not.toBe(true);
  });

  test("channels and users come from DiscordMessagingBot", () => {
    const bot = makeDiscordMessagingBot({
      getAllChannels: vi.fn().mockReturnValue([{ id: "CH001", name: "general" }]),
      getAllUsers: vi
        .fn()
        .mockReturnValue([{ id: "U001", userName: "alice", displayName: "Alice" }]),
    });
    const platform = bot.getMessagingInfo();
    expect(platform.channels).toEqual([{ id: "CH001", name: "general" }]);
    expect(platform.users).toEqual([{ id: "U001", userName: "alice", displayName: "Alice" }]);
  });
});

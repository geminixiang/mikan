import { describe, expect, test } from "vitest";
import {
  decideSlackInput,
  missedSlackMentions,
  normalizeSlackMessage,
} from "../adapters/slack/input.js";
import type { SlackInput, SlackRawMessage } from "../adapters/slack/types.js";

const CHANNEL = "C0123456789";
const BOT = "UBOT";

function normalize(
  message: SlackRawMessage,
  overrides: Partial<Parameters<typeof normalizeSlackMessage>[1]> = {},
): SlackInput | undefined {
  return normalizeSlackMessage(message, {
    channel: CHANNEL,
    delivery: "live",
    botUserId: BOT,
    botId: "B0BOT",
    isHuman: (user) => user === "U1",
    ...overrides,
  });
}

describe("normalizeSlackMessage", () => {
  test("a person's message becomes a human input named by channel and ts", () => {
    expect(normalize({ ts: "1700000000.000100", user: "U1", text: "hello &amp; welcome" })).toEqual(
      expect.objectContaining({
        id: `slack:${CHANNEL}:1700000000.000100`,
        kind: "message",
        sender: "human",
        user: "U1",
        text: "hello & welcome",
        thread: undefined,
        mentionsMe: false,
        direct: false,
        delivery: "live",
      }),
    );
  });

  test("a mention is a fact of the message, and the mention is taken off its text", () => {
    const mention = normalize({ ts: "1.000001", user: "U1", text: `<@${BOT}> check the build` });

    expect(mention).toEqual(expect.objectContaining({ mentionsMe: true, text: "check the build" }));
  });

  test("a bare mention asks for a reply to the recent conversation", () => {
    const mention = normalize({ ts: "1.000001", user: "U1", text: `<@${BOT}>` });

    expect(mention?.text).toBe("Please respond to the recent conversation context.");
  });

  test.each(["live", "history"] as const)(
    "a thread parent from a %s read is top-level and its reply is in the thread",
    (delivery) => {
      const parent = normalize(
        { ts: "5.000001", thread_ts: "5.000001", user: "U1", text: "parent" },
        { delivery },
      );
      const reply = normalize(
        { ts: "6.000001", thread_ts: "5.000001", user: "U1", text: "reply" },
        { delivery },
      );

      expect(parent?.thread).toBeUndefined();
      expect(reply?.thread).toBe("5.000001");
    },
  );

  test("a direct message is direct by channel type or channel ID", () => {
    expect(normalize({ ts: "1.000001", user: "U1", text: "hi", channel_type: "im" })?.direct).toBe(
      true,
    );
    expect(normalize({ ts: "1.000001", user: "U1", text: "hi" }, { channel: "D123" })?.direct).toBe(
      true,
    );
  });

  test("mikan's own live message is not an input, except its join", () => {
    expect(normalize({ ts: "1.000001", user: BOT, text: "my reply" })).toBeUndefined();
    expect(normalize({ ts: "1.000001", bot_id: "B0BOT", text: "my reply" })).toBeUndefined();
    expect(
      normalize({ ts: "1.000001", user: BOT, text: "joined", subtype: "channel_join" }),
    ).toEqual(expect.objectContaining({ kind: "join", sender: "mikan" }));
  });

  test("mikan's own message read from history is recorded as mikan's", () => {
    expect(
      normalize({ ts: "1.000001", user: BOT, text: "my reply" }, { delivery: "history" }),
    ).toEqual(expect.objectContaining({ kind: "message", sender: "mikan" }));
    expect(
      normalize({ ts: "1.000001", bot_id: "B0BOT", text: "my reply" }, { delivery: "history" }),
    ).toBeUndefined();
  });

  test("only a message the person typed and Slack delivered live carries their own authority", () => {
    const typed = (message: SlackRawMessage, delivery: "live" | "history" = "live") =>
      normalize({ ts: "1.000001", user: "U1", text: "push it", ...message }, { delivery })
        ?.authority;

    expect(typed({})).toBe("own_message");
    expect(typed({}, "history")).toBeUndefined();
    expect(typed({ bot_id: "B0OTHER" })).toBeUndefined();
    expect(typed({ app_id: "A0OTHER" })).toBeUndefined();
    expect(typed({ bot_profile: { id: "B0OTHER" } })).toBeUndefined();
    expect(typed({ subtype: "file_share" })).toBeUndefined();
  });

  test("another app's message is a bot input; a person posting through an app stays a person", () => {
    expect(
      normalize({ ts: "1.000001", bot_id: "B0OTHER", subtype: "bot_message", text: "deployed" }),
    ).toEqual(expect.objectContaining({ sender: "bot" }));
    expect(normalize({ ts: "1.000001", bot_id: "B0OTHER", user: "U2", text: "alert" })).toEqual(
      expect.objectContaining({ sender: "bot" }),
    );
    expect(normalize({ ts: "1.000001", bot_id: "B0OTHER", user: "U1", text: "posted" })).toEqual(
      expect.objectContaining({ sender: "human", authority: undefined }),
    );
  });

  test("edits, deletions, other joins, and empty messages are not inputs", () => {
    expect(normalize({ ts: "1.000001", user: "U1", subtype: "message_changed" })).toBeUndefined();
    expect(normalize({ ts: "1.000001", user: "U1", subtype: "message_deleted" })).toBeUndefined();
    expect(
      normalize({ ts: "1.000001", user: "U1", text: "joined", subtype: "channel_join" }),
    ).toBeUndefined();
    expect(normalize({ ts: "1.000001", user: "U1", text: "" })).toBeUndefined();
    expect(normalize({ user: "U1", text: "no ts" })).toBeUndefined();
    expect(
      normalize({ ts: "1.000001", bot_id: "B0OTHER", subtype: "bot_message", text: "" }),
    ).toBeUndefined();
  });
});

function input(overrides: Partial<SlackInput> = {}): SlackInput {
  return {
    id: `slack:${CHANNEL}:1.000001`,
    channel: CHANNEL,
    ts: "1.000001",
    thread: undefined,
    delivery: "live",
    kind: "message",
    sender: "human",
    authority: "own_message",
    user: "U1",
    text: "hello",
    mentionsMe: false,
    direct: false,
    message: { ts: "1.000001" },
    ...overrides,
  };
}

describe("decideSlackInput", () => {
  const off = { autoReply: "off", missed: false } as const;

  test.each([
    ["a mention runs", input({ mentionsMe: true }), off, "run"],
    ["a direct message runs", input({ direct: true }), off, "run"],
    ["an unaddressed message is recorded", input(), off, "record"],
    ["auto-reply on runs", input(), { autoReply: "on", missed: false }, "run"],
    [
      "auto-reply by Jev asks for a judgement",
      input(),
      { autoReply: "jev", missed: false },
      "judge",
    ],
    ["a live stop stops, addressed or not", input({ text: "stop" }), off, "stop"],
    [
      "another app's message is recorded",
      input({ sender: "bot", mentionsMe: true }),
      off,
      "record",
    ],
    [
      "mikan's own message is recorded",
      input({ sender: "mikan", delivery: "history" }),
      off,
      "record",
    ],
    [
      "a mention read from history is recorded",
      input({ delivery: "history", mentionsMe: true }),
      off,
      "record",
    ],
    [
      "a missed mention read from history runs",
      input({ delivery: "history", mentionsMe: true }),
      { autoReply: "off", missed: true },
      "run",
    ],
    [
      "a stop read from history is recorded",
      input({ delivery: "history", text: "stop", direct: true }),
      { autoReply: "off", missed: true },
      "record",
    ],
  ] as const)("%s", (_name, given, context, expected) => {
    expect(decideSlackInput(given, context)).toBe(expected);
  });
});

describe("missedSlackMentions", () => {
  const NOW = 2_000_000_000_000;
  const at = (secondsAgo: number) => `${NOW / 1000 - secondsAgo}.000100`;
  const missed = (secondsAgo: number, overrides: Partial<SlackInput> = {}) =>
    input({
      id: `slack:${CHANNEL}:${at(secondsAgo)}`,
      ts: at(secondsAgo),
      delivery: "history",
      mentionsMe: true,
      ...overrides,
    });

  test("only the newest mention of each session within the last hour is answered", () => {
    const old = missed(2 * 3600);
    const first = missed(600);
    const second = missed(300);
    const inThread = missed(900, { thread: at(5000) });
    const laterInThread = missed(100, { thread: at(5000) });

    expect(
      missedSlackMentions([old, first, second, inThread, laterInThread], {
        now: NOW,
        candidate: () => true,
      }),
    ).toEqual(new Set([second.id, laterInThread.id]));
  });

  test("a stop, another sender, a live input, and a non-candidate are never missed mentions", () => {
    const inputs = [
      missed(60, { text: "stop" }),
      missed(50, { thread: at(900), sender: "bot" }),
      missed(40, { thread: at(800), delivery: "live" }),
      missed(30, { thread: at(700), id: "not-a-candidate" }),
    ];

    expect(
      missedSlackMentions(inputs, {
        now: NOW,
        candidate: (given) => given.id !== "not-a-candidate",
      }),
    ).toEqual(new Set());
  });
});

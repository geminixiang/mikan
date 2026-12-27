import { describe, expect, test } from "vitest";
import {
  assertSessionConversationId,
  assertSessionKeyBelongsToConversation,
  assertSessionSuffix,
  conversationIdOf,
  deriveSessionKey,
  isThreadSessionKey,
  makeScheduledRunSessionKey,
  makeThreadSessionKey,
  platformThreadOf,
  scheduledRunEventOf,
  threadSuffixOf,
} from "../sessions/session-key.js";
import { createOfficeAddress } from "../office/index.js";

describe("session-key grammar", () => {
  test("bare conversation keys round-trip", () => {
    expect(isThreadSessionKey("C123")).toBe(false);
    expect(conversationIdOf("C123")).toBe("C123");
    expect(threadSuffixOf("C123")).toBeNull();
  });

  test("thread keys round-trip through make/parse", () => {
    const key = makeThreadSessionKey("C123", "1000.0001");
    expect(key).toBe("C123:1000.0001");
    expect(isThreadSessionKey(key)).toBe(true);
    expect(conversationIdOf(key)).toBe("C123");
    expect(threadSuffixOf(key)).toBe("1000.0001");
  });

  test("underscored conversation ids (GitHub) survive the grammar", () => {
    const key = makeThreadSessionKey("GH_owner_repo_42", "rc-7");
    expect(conversationIdOf(key)).toBe("GH_owner_repo_42");
    expect(threadSuffixOf(key)).toBe("rc-7");
  });

  test("a suffix containing ':' still parses at the first separator", () => {
    expect(conversationIdOf("C1:a:b")).toBe("C1");
    expect(threadSuffixOf("C1:a:b")).toBe("a:b");
  });

  test("conversation ids containing ':' are rejected at derivation", () => {
    expect(() => assertSessionConversationId("bad:id")).toThrow(/must not contain/);
    expect(() => makeThreadSessionKey("bad:id", "1")).toThrow(/must not contain/);
    expect(() =>
      deriveSessionKey({
        address: createOfficeAddress("slack", "bad:id"),
        ts: "1",
        thread_ts: undefined,
      }),
    ).toThrow(/must not contain/);
  });

  test.each(["", ".", "..", "../other", "foo/bar", String.raw`foo\bar`, "bad\u0000id"])(
    "rejects path-dangerous conversation id %j",
    (conversationId) => {
      expect(() => assertSessionConversationId(conversationId)).toThrow();
    },
  );

  test.each(["", ".", "..", "../other", "foo/bar", String.raw`foo\bar`, "bad\u0000id"])(
    "rejects path-dangerous session suffix %j",
    (suffix) => {
      expect(() => assertSessionSuffix(suffix)).toThrow();
      expect(() => makeThreadSessionKey("C1", suffix)).toThrow();
    },
  );

  test("keeps opaque suffix colons compatible", () => {
    expect(assertSessionSuffix("a:b")).toBe("a:b");
    expect(makeThreadSessionKey("C1", "a:b")).toBe("C1:a:b");
  });

  describe("session ownership", () => {
    test("accepts a bare conversation session", () => {
      expect(assertSessionKeyBelongsToConversation("C1", "C1")).toBe("C1");
    });

    test("accepts a scoped session belonging to the conversation", () => {
      expect(assertSessionKeyBelongsToConversation("C1:thread-1", "C1")).toBe("C1:thread-1");
    });

    test("rejects a session belonging to another conversation", () => {
      expect(() => assertSessionKeyBelongsToConversation("C2:thread-1", "C1")).toThrow(
        /does not belong/,
      );
    });

    test("rejects scoped keys with empty or path-dangerous suffixes", () => {
      expect(() => assertSessionKeyBelongsToConversation("C1:", "C1")).toThrow(
        /non-empty identity segment/,
      );
      expect(() => assertSessionKeyBelongsToConversation("C1:../other", "C1")).toThrow(
        /path separators/,
      );
    });

    test("a bare key from another conversation is rejected too", () => {
      expect(() => assertSessionKeyBelongsToConversation("C2", "C1")).toThrow(/does not belong/);
    });
  });

  describe("deriveSessionKey", () => {
    test("honors a matching platform-computed session key", () => {
      expect(
        deriveSessionKey({
          address: createOfficeAddress("slack", "C1"),
          sessionKey: "C1",
          ts: "9",
          thread_ts: "5",
        }),
      ).toBe("C1");
    });

    test("rejects a platform-computed session key from another conversation", () => {
      expect(() =>
        deriveSessionKey({
          sessionKey: "C2:thread-1",
          address: createOfficeAddress("slack", "C1"),
          ts: "9",
          thread_ts: "5",
        }),
      ).toThrow(/does not belong/);
    });

    test("falls back to the thread scope", () => {
      expect(
        deriveSessionKey({
          address: createOfficeAddress("slack", "C1"),
          ts: "9",
          thread_ts: "5",
        }),
      ).toBe("C1:5");
    });

    test("top-level messages keep the main conversation", () => {
      expect(deriveSessionKey({ address: createOfficeAddress("slack", "C1"), ts: "9" })).toBe("C1");
    });
  });
});

describe("scheduled-run session keys", () => {
  test("a periodic run key belongs to its conversation, names its event, and is not a platform thread", () => {
    const key = makeScheduledRunSessionKey("C123", "weekly report", "2026-12-27T04:00:00.000Z");
    expect(key).toBe("C123:event-run-1798344000000-weekly%20report");
    expect(assertSessionKeyBelongsToConversation(key, "C123")).toBe(key);
    expect(isThreadSessionKey(key)).toBe(true);
    expect(scheduledRunEventOf(key)).toBe("weekly report");
    expect(platformThreadOf(key)).toBeUndefined();
  });

  test("event names with separators or control characters still make a valid key", () => {
    const key = makeScheduledRunSessionKey("C123", "a\\b\nc-d", "2026-12-27T04:00:00.000Z");
    expect(assertSessionKeyBelongsToConversation(key, "C123")).toBe(key);
    expect(scheduledRunEventOf(key)).toBe("a\\b\nc-d");
  });

  test("a malformed run suffix is an ordinary thread, not an error", () => {
    for (const suffix of ["event-run-1798344000000-%E0", "event-run-", "event-run-x-report"]) {
      expect(scheduledRunEventOf(`C123:${suffix}`)).toBeUndefined();
      expect(platformThreadOf(`C123:${suffix}`)).toBe(suffix);
    }
  });

  test("platform threads and main sessions are not scheduled runs", () => {
    expect(scheduledRunEventOf("C123")).toBeUndefined();
    expect(scheduledRunEventOf("C123:1000.0001")).toBeUndefined();
    expect(platformThreadOf("C123")).toBeUndefined();
    expect(platformThreadOf("C123:1000.0001")).toBe("1000.0001");
    expect(platformThreadOf("-100:topic-7")).toBe("topic-7");
  });
});

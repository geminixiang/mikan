import { describe, expect, test } from "vitest";
import { resolveChatSessionKey } from "../sessions/session-key.js";

describe("resolveChatSessionKey", () => {
  test("direct top-level conversations use one persistent session", () => {
    expect(
      resolveChatSessionKey({
        conversationId: "DM1",
        conversationKind: "direct",
      }),
    ).toBe("DM1");
  });

  test("direct thread replies use the persistent conversation session by default", () => {
    expect(
      resolveChatSessionKey({
        conversationId: "DM1",
        conversationKind: "direct",
        threadTs: "M1",
      }),
    ).toBe("DM1");
  });

  test("direct thread replies can opt into scoped sessions", () => {
    expect(
      resolveChatSessionKey({
        conversationId: "DM1",
        conversationKind: "direct",
        threadTs: "M1",
        scopeDirectThreads: true,
      }),
    ).toBe("DM1:M1");
  });

  test("shared top-level messages use the conversation, not the message id", () => {
    expect(resolveChatSessionKey({ conversationId: "C1", conversationKind: "shared" })).toBe("C1");
  });

  test("an empty-string threadTs is treated as absent", () => {
    expect(
      resolveChatSessionKey({
        conversationId: "DM1",
        conversationKind: "direct",
        threadTs: "",
        scopeDirectThreads: true,
      }),
    ).toBe("DM1");
    expect(
      resolveChatSessionKey({
        conversationId: "C1",
        conversationKind: "shared",
        threadTs: "",
      }),
    ).toBe("C1");
  });

  test("shared thread replies use thread-scoped sessions", () => {
    expect(
      resolveChatSessionKey({
        conversationId: "C1",
        conversationKind: "shared",
        threadTs: "M1",
      }),
    ).toBe("C1:M1");
  });
});

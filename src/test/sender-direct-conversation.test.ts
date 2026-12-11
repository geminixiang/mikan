import { describe, expect, test, vi } from "vitest";
import { senderDirectConversationId } from "../runtime/sender.js";
import { createConversationEvent } from "../office/index.js";
import { eventRunId } from "../events/index.js";
import { jobRunId } from "../events/jobs.js";
import type { ConversationKind, MessagingBot } from "../types.js";

function event(options: { ts?: string; conversationKind?: ConversationKind } = {}) {
  return createConversationEvent({
    platform: "slack",
    type: "mention",
    conversationId: options.conversationKind === "direct" ? "D1" : "C1",
    conversationKind: options.conversationKind ?? "shared",
    ts: options.ts ?? "1700000000.000100",
    user: "U1",
    text: "hi",
  });
}

describe("senderDirectConversationId", () => {
  test("a channel message resolves the sender's DM through the platform", async () => {
    const directConversationIdOf = vi.fn(async () => "D1");

    await expect(senderDirectConversationId(event(), { directConversationIdOf })).resolves.toBe(
      "D1",
    );
    expect(directConversationIdOf).toHaveBeenCalledWith("U1");
  });

  test("a DM message is already the sender's DM", async () => {
    const directConversationIdOf = vi.fn(async () => "other");

    await expect(
      senderDirectConversationId(event({ conversationKind: "direct" }), {
        directConversationIdOf,
      }),
    ).resolves.toBe("D1");
    expect(directConversationIdOf).not.toHaveBeenCalled();
  });

  test("scheduled events and background job notices have no human sender", async () => {
    const directConversationIdOf = vi.fn(async () => "D1");
    const bot = { directConversationIdOf };

    await expect(
      senderDirectConversationId(event({ ts: eventRunId("daily.json") }), bot),
    ).resolves.toBeUndefined();
    await expect(
      senderDirectConversationId(
        event({ ts: jobRunId("abc123"), conversationKind: "direct" }),
        bot,
      ),
    ).resolves.toBeUndefined();
    expect(directConversationIdOf).not.toHaveBeenCalled();
  });

  test("a platform without DMs or a failed lookup gives no sender vault", async () => {
    const failing: Pick<MessagingBot, "directConversationIdOf"> = {
      directConversationIdOf: async () => {
        throw new Error("missing_scope");
      },
    };

    await expect(senderDirectConversationId(event(), {})).resolves.toBeUndefined();
    await expect(senderDirectConversationId(event(), failing)).resolves.toBeUndefined();
  });
});

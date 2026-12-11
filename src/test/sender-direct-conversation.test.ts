import { describe, expect, test, vi } from "vitest";
import { senderDirectConversationId } from "../runtime/sender.js";
import { createConversationEvent } from "../runtime/conversation-input.js";
import type { ConversationKind } from "../office/types.js";
import type { MessagingBot, SenderAuthority } from "../runtime/types.js";

function event(options: { conversationKind?: ConversationKind; authority?: SenderAuthority } = {}) {
  return createConversationEvent({
    platform: "slack",
    type: "mention",
    conversationId: options.conversationKind === "direct" ? "D1" : "C1",
    conversationKind: options.conversationKind ?? "shared",
    ts: "1700000000.000100",
    user: "U1",
    text: "hi",
    authority: "authority" in options ? options.authority : "own_message",
  });
}

describe("senderDirectConversationId", () => {
  test("a person's own channel message names their DM through the platform", async () => {
    const directConversationIdOf = vi.fn(async () => "D1");

    await expect(senderDirectConversationId(event(), { directConversationIdOf })).resolves.toBe(
      "D1",
    );
    expect(directConversationIdOf).toHaveBeenCalledWith("U1");
  });

  test("a person's own DM message is already their DM", async () => {
    const directConversationIdOf = vi.fn(async () => "other");

    await expect(
      senderDirectConversationId(event({ conversationKind: "direct" }), {
        directConversationIdOf,
      }),
    ).resolves.toBe("D1");
    expect(directConversationIdOf).not.toHaveBeenCalled();
  });

  test.each([
    ["a button, slash command, or interaction", { authority: "platform_action" as const }],
    ["a link, schedule, job, or unknown resumed run", { authority: undefined }],
    ["the same in a DM", { authority: undefined, conversationKind: "direct" as const }],
  ])("%s has no sender DM", async (_case, options) => {
    const directConversationIdOf = vi.fn(async () => "D1");

    await expect(
      senderDirectConversationId(event(options), { directConversationIdOf }),
    ).resolves.toBeUndefined();
    expect(directConversationIdOf).not.toHaveBeenCalled();
  });

  test("a sender without a known DM has none", async () => {
    const failing: Pick<MessagingBot, "directConversationIdOf"> = {
      directConversationIdOf: async () => {
        throw new Error("missing_scope");
      },
    };

    await expect(senderDirectConversationId(event(), {})).resolves.toBeUndefined();
    await expect(
      senderDirectConversationId(event(), { directConversationIdOf: async () => undefined }),
    ).resolves.toBeUndefined();
    await expect(senderDirectConversationId(event(), failing)).resolves.toBeUndefined();
  });
});

import { describe, expect, test, vi } from "vitest";
import { resolveRunSender } from "../runtime/sender.js";
import { createConversationEvent } from "../office/index.js";
import { eventRunId } from "../events/index.js";
import { jobRunId } from "../events/jobs.js";
import { continuedRunId } from "../harness/continued-run.js";
import type { ConversationKind, EventOrigin, MessagingBot, RunTrigger } from "../types.js";

function event(
  options: {
    ts?: string;
    type?: string;
    conversationKind?: ConversationKind;
    origin?: EventOrigin;
    continuedTrigger?: RunTrigger;
  } = {},
) {
  return createConversationEvent({
    platform: "slack",
    type: options.type ?? "mention",
    conversationId: options.conversationKind === "direct" ? "D1" : "C1",
    conversationKind: options.conversationKind ?? "shared",
    ts: options.ts ?? "1700000000.000100",
    user: "U1",
    text: "hi",
    origin: "origin" in options ? options.origin : "message",
    continuedTrigger: options.continuedTrigger,
  });
}

describe("resolveRunSender", () => {
  test("a person's own channel message names their DM through the platform", async () => {
    const directConversationIdOf = vi.fn(async () => "D1");

    await expect(resolveRunSender(event(), { directConversationIdOf })).resolves.toEqual({
      trigger: "message",
      directConversationId: "D1",
    });
    expect(directConversationIdOf).toHaveBeenCalledWith("U1");
  });

  test("a person's own DM message is already their DM", async () => {
    const directConversationIdOf = vi.fn(async () => "other");

    await expect(
      resolveRunSender(event({ conversationKind: "direct" }), { directConversationIdOf }),
    ).resolves.toEqual({ trigger: "message", directConversationId: "D1" });
    expect(directConversationIdOf).not.toHaveBeenCalled();
  });

  test.each([
    ["a session-view follow-up", { type: "session_view", origin: undefined }],
    ["a button, slash command, or interaction", { origin: "platform_action" as const }],
    ["a scheduled event", { ts: eventRunId("daily.json"), origin: undefined }],
    [
      "a background job notice",
      { ts: jobRunId("abc123"), conversationKind: "direct" as const, origin: undefined },
    ],
    ["an event without a recorded origin", { origin: undefined }],
  ])("%s is not the sender's own message", async (_case, options) => {
    const directConversationIdOf = vi.fn(async () => "D1");

    await expect(resolveRunSender(event(options), { directConversationIdOf })).resolves.toEqual({
      trigger: "other",
    });
    expect(directConversationIdOf).not.toHaveBeenCalled();
  });

  test("a resumed run keeps the recorded trigger of the run it continues", async () => {
    const directConversationIdOf = vi.fn(async () => "D1");
    const bot = { directConversationIdOf };
    const resumed = (continuedTrigger?: RunTrigger) =>
      event({ ts: continuedRunId("C1"), origin: undefined, continuedTrigger });

    await expect(resolveRunSender(resumed("message"), bot)).resolves.toEqual({
      trigger: "message",
      directConversationId: "D1",
    });
    await expect(resolveRunSender(resumed("other"), bot)).resolves.toEqual({ trigger: "other" });
    await expect(resolveRunSender(resumed(), bot)).resolves.toEqual({ trigger: "other" });
    expect(directConversationIdOf).toHaveBeenCalledTimes(1);
  });

  test("a sender without a known DM has no sender vault", async () => {
    const failing: Pick<MessagingBot, "directConversationIdOf"> = {
      directConversationIdOf: async () => {
        throw new Error("missing_scope");
      },
    };

    await expect(resolveRunSender(event(), {})).resolves.toEqual({ trigger: "message" });
    await expect(
      resolveRunSender(event(), { directConversationIdOf: async () => undefined }),
    ).resolves.toEqual({ trigger: "message" });
    await expect(resolveRunSender(event(), failing)).resolves.toEqual({ trigger: "message" });
  });
});

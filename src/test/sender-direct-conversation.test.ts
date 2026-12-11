import { describe, expect, test, vi } from "vitest";
import { resolveRunSender } from "../runtime/sender.js";
import { createConversationEvent } from "../office/index.js";
import { eventRunId } from "../events/index.js";
import { jobRunId } from "../events/jobs.js";
import { continuedRunId } from "../harness/continued-run.js";
import type { ConversationKind, MessagingBot, RunTrigger } from "../types.js";

function event(
  options: { ts?: string; conversationKind?: ConversationKind; continuedTrigger?: RunTrigger } = {},
) {
  return createConversationEvent({
    platform: "slack",
    type: "mention",
    conversationId: options.conversationKind === "direct" ? "D1" : "C1",
    conversationKind: options.conversationKind ?? "shared",
    ts: options.ts ?? "1700000000.000100",
    user: "U1",
    text: "hi",
    continuedTrigger: options.continuedTrigger,
  });
}

describe("resolveRunSender", () => {
  test("a channel message is a person whose DM the platform names", async () => {
    const directConversationIdOf = vi.fn(async () => "D1");

    await expect(resolveRunSender(event(), { directConversationIdOf })).resolves.toEqual({
      trigger: "person",
      directConversationId: "D1",
    });
    expect(directConversationIdOf).toHaveBeenCalledWith("U1");
  });

  test("a DM message is already the sender's DM", async () => {
    const directConversationIdOf = vi.fn(async () => "other");

    await expect(
      resolveRunSender(event({ conversationKind: "direct" }), { directConversationIdOf }),
    ).resolves.toEqual({ trigger: "person", directConversationId: "D1" });
    expect(directConversationIdOf).not.toHaveBeenCalled();
  });

  test("scheduled events and background job notices are unattended", async () => {
    const directConversationIdOf = vi.fn(async () => "D1");
    const bot = { directConversationIdOf };

    await expect(resolveRunSender(event({ ts: eventRunId("daily.json") }), bot)).resolves.toEqual({
      trigger: "unattended",
    });
    await expect(
      resolveRunSender(event({ ts: jobRunId("abc123"), conversationKind: "direct" }), bot),
    ).resolves.toEqual({ trigger: "unattended" });
    expect(directConversationIdOf).not.toHaveBeenCalled();
  });

  test("a resumed run keeps the trigger of the run it continues, and is unattended without one", async () => {
    const directConversationIdOf = vi.fn(async () => "D1");
    const bot = { directConversationIdOf };
    const resumed = (continuedTrigger?: RunTrigger) =>
      event({ ts: continuedRunId("C1"), continuedTrigger });

    await expect(resolveRunSender(resumed("person"), bot)).resolves.toEqual({
      trigger: "person",
      directConversationId: "D1",
    });
    await expect(resolveRunSender(resumed("unattended"), bot)).resolves.toEqual({
      trigger: "unattended",
    });
    await expect(resolveRunSender(resumed(), bot)).resolves.toEqual({ trigger: "unattended" });
    expect(directConversationIdOf).toHaveBeenCalledTimes(1);
  });

  test("a sender without a known DM is a person without a sender vault", async () => {
    const failing: Pick<MessagingBot, "directConversationIdOf"> = {
      directConversationIdOf: async () => {
        throw new Error("missing_scope");
      },
    };

    await expect(resolveRunSender(event(), {})).resolves.toEqual({ trigger: "person" });
    await expect(
      resolveRunSender(event(), { directConversationIdOf: async () => undefined }),
    ).resolves.toEqual({ trigger: "person" });
    await expect(resolveRunSender(event(), failing)).resolves.toEqual({ trigger: "person" });
  });
});

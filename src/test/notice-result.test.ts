import assert from "node:assert/strict";
import { test } from "vitest";
import { connectOfficeRecords } from "../office/scope.js";
import { createConversationRuntime } from "../runtime/conversation-runtime.js";
import { createRegistrationSource, noticeTransportRegistry } from "../runtime/registered-notice.js";
import type { ConnectNotices } from "../runtime/types.js";

for (const kind of ["scheduled", "job-completed"] as const) {
  for (const stopReason of ["stop", "aborted"] as const) {
    test(`${kind}: ${stopReason} decides whether the collected text is delivered`, async () => {
      const replies: string[] = [];
      const queue: (() => Promise<void>)[] = [];
      const transport = noticeTransportRegistry(
        {
          pendingNotices: () => [],
          deferNotice: () => false,
          admitNotice: (_id, offer) => offer(),
        },
        connectOfficeRecords,
        () => false,
      );
      transport.install("slack", (inspect) => (handle) => {
        if (!inspect(handle)) return;
        return {
          kind: "shared",
          offer(commit) {
            queue.push(commit);
            return "accepted";
          },
          async reply(text) {
            replies.push(text);
          },
        };
      });
      let connect!: ConnectNotices;
      const runtime = createConversationRuntime({
        adminTokenStore: { create: () => assert.fail("unexpected admin link") },
        sessionViewTokenStore: { create: () => assert.fail("unexpected session link") },
        models: { find: () => undefined },
        notices: {
          connect: transport.connect,
          install: (fn) => {
            connect = fn;
          },
        },
        runnerFactory: async () => ({
          compact: async () => ({ compacted: false }),
          dispose: async () => {},
          syncChatHistory: async () => {},
          async run(_message, responder) {
            await responder.replaceResponse("same ");
            await responder.respond("text");
            await responder.replaceResponse("progress", { final: false });
            return { stopReason };
          },
        }),
      });
      try {
        await transport.ready("slack", connect);
        const deliver = createRegistrationSource(connect)({
          address: { platform: "slack", conversationId: "C1" },
          sessionKey: "C1",
          kind,
          occurrence: kind === "scheduled" ? "event:alarm" : "job:example",
          fireId: "one",
          thread: undefined,
        });
        assert.equal(await deliver({ kind, text: "report" }), "accepted");
        assert.equal(queue.length, 1);
        if (stopReason === "aborted") {
          const failure = await queue[0]!().then(
            () => null,
            (error: unknown) => error,
          );
          assert.deepEqual(replies, []);
          assert(failure instanceof Error);
          assert.equal(
            failure.message,
            kind === "scheduled" ? "Scheduled event work failed" : "Registered notice interrupted",
          );
        } else {
          await queue[0]!();
          assert.deepEqual(replies, ["same text"]);
        }
      } finally {
        await runtime.shutdown();
      }
    });
  }
}

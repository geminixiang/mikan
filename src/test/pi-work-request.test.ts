import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
  createRegistry,
  defineExtension,
  defineTask,
  Harness,
  LiveDoc,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { expect, test } from "vitest";
import {
  interruptedSubmissionTask,
  ownsInvocationTask,
} from "../sessions/interrupted-submission.js";

import { vaultTaskHooks } from "../runtime/vault-task-hooks.js";

const pending = defineTask<null, { phase: "wait" }, null>({
  name: "fixture.pending",
  version: 1,
  initial: () => ({ phase: "wait" }),
  phases: {
    wait: (_task, runtime, ctx) =>
      runtime.commit(
        () => ({ status: "terminal", outcome: { status: "completed", result: null } }),
        ctx,
      ),
  },
  abort: (_task, runtime, ctx) =>
    runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
});

test("Pi persists the host request ID and exposes its exact unfinished task after reopen", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mikan-pi-request-"));
  const open = async (readOnly: boolean) => {
    const registry = createRegistry();
    registry.install(defineExtension({ name: "fixture", tasks: [pending] }));
    return Harness.open(
      await openNodeSqliteStorage(join(dir, "sessions.sqlite")),
      {
        registry,
        settings: { extensions: [] },
        models() {
          throw new Error("No model should execute");
        },
        readOnly,
      },
      context,
    );
  };
  try {
    const writer = await open(false);
    const admitted = await (async () => {
      try {
        const conversation = await writer.root(context);
        return await writer.commit(async (tx) => {
          const submission = await conversation.admit(tx, {
            type: "input",
            requestId: "work-a",
            content: "fixture",
          });
          const { run } = await tx.doc(LiveDoc, conversation.id);
          const child = await tx.createTask(pending, null, {
            ownership: { kind: "task", taskId: run!.taskId },
          });
          const nested = await tx.createTask(pending, null, {
            ownership: { kind: "task", taskId: child },
          });
          const sibling = await tx.createTask(pending, null, {
            conversationId: conversation.id,
            ownership: { kind: "conversation" },
          });
          return { conversation: conversation.id, submission, tasks: { child, nested, sibling } };
        }, context);
      } finally {
        await writer.close(context);
      }
    })();
    const inspector = await open(true);
    try {
      const work = Object.freeze({});
      const foreign = Object.freeze({});
      type Handler = Parameters<Parameters<typeof vaultTaskHooks<boolean>>[0]["install"]>[0];
      let engineHook!: Handler;
      const hooks = vaultTaskHooks<boolean>({
        install(receive) {
          engineHook = receive;
        },
        registered(conversation, request) {
          return conversation === admitted.conversation && request === "work-a" ? work : undefined;
        },
      });
      hooks.installInvocation(async (actual) => {
        expect(hooks.invocationWork(actual)).toBe(work);
        expect(await hooks.ownsTask(actual, foreign)).toBe(false);
        return hooks.ownsTask(actual, work);
      });
      for (const [kind, taskId] of Object.entries(admitted.tasks)) {
        expect(
          await engineHook(
            {
              taskId,
              conversationId: admitted.conversation,
              commit: inspector.commit.bind(inspector),
            },
            context,
          ),
        ).toBe(kind !== "sibling");
      }
      await inspector.commit(async (tx) => {
        const submission = await tx.submissionByRequest(admitted.conversation, "work-a");
        expect(submission).toMatchObject({
          id: admitted.submission,
          requestId: "work-a",
          conversationId: admitted.conversation,
          status: "placed",
        });
        expect(await tx.submissionByRequest(admitted.conversation, "work-b")).toBeUndefined();
        const { run } = await tx.doc(LiveDoc, admitted.conversation);
        expect(run?.inputs).toEqual([admitted.submission]);
        for (const task of [admitted.tasks.child, admitted.tasks.nested]) {
          expect(await ownsInvocationTask(tx, admitted.conversation, "work-a", task)).toBe(true);
          expect(await ownsInvocationTask(tx, admitted.conversation, "work-b", task)).toBe(false);
        }
        expect(
          await ownsInvocationTask(tx, admitted.conversation, "work-a", admitted.tasks.sibling),
        ).toBe(false);
        expect(
          await interruptedSubmissionTask(tx, admitted.conversation, "work-b"),
        ).toBeUndefined();
        expect(await interruptedSubmissionTask(tx, admitted.conversation, "work-a")).toBe(
          run!.taskId,
        );
        expect(await tx.task(run!.taskId)).toMatchObject({
          id: run!.taskId,
          conversationId: admitted.conversation,
        });
      }, context);
    } finally {
      await inspector.close(context);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

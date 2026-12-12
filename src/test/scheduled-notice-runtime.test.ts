import { bindScheduleRecovery } from "../office/index.js";
import { readOfficeSchedules } from "../events/registered-file.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { createWorkspace } from "../office/index.js";
import { MikanModels } from "../harness/models.js";
import { createConversationRuntime } from "../runtime/conversation-runtime.js";
import { connectOfficeRecords } from "../office/scope.js";
import { startTurnJournal } from "../runtime/turn-journal.js";
import { noticeTransportRegistry } from "../runtime/registered-notice.js";
import { EventScheduler } from "../events/scheduler.js";
import { OfficeEventStore } from "../events/index.js";
import type { ConnectNotices, ConversationMessage } from "../runtime/types.js";
import { runtimeServices } from "./runtime-services.js";

test("the scheduler runs its stored occurrence and replies through the original queue without an Edge-built turn", async ({
  onTestFinished,
}) => {
  const dir = mkdtempSync(join(tmpdir(), "notice-port-"));
  const workspace = createWorkspace({ root: join(dir, "workspace"), stateDir: join(dir, "state") });
  const office = workspace.office({ platform: "slack", conversationId: "C1" });
  office.ensure();
  const queues: (() => Promise<void>)[] = [],
    replies = vi.fn(),
    messages: ConversationMessage[] = [];
  const journal = startTurnJournal(join(dir, "journal.sqlite"), connectOfficeRecords);
  const ports = noticeTransportRegistry(journal, connectOfficeRecords);
  ports.install("slack", (inspect) => (actual) => {
    const route = inspect(actual);
    if (!route) return undefined;
    return {
      kind: "shared",
      offer: (commit) => {
        queues.push(commit);
        return "accepted";
      },
      reply: async (text) => {
        replies(route.address.conversationId, text);
      },
    };
  });
  let connect!: ConnectNotices;
  const runtime = createConversationRuntime({
    workspace,
    ...runtimeServices(workspace.stateDir),
    models: MikanModels.create({ modelsJsonPath: join(dir, "models.json") }),
    notices: {
      connect: ports.connect,
      install: (fn) => {
        connect = fn;
      },
    },
    runnerFactory: async () => ({
      compact: async () => {
        throw Error("unexpected compact");
      },
      abort: () => {},
      dispose: async () => {},
      syncChatHistory: async () => {},
      run: async (message, responder) => {
        messages.push(message);
        await responder.respond("done");
        return { stopReason: "stop" };
      },
    }),
  });
  await ports.ready("slack", connect);
  const scheduler = new EventScheduler(
    bindScheduleRecovery(workspace, readOfficeSchedules),
    connect,
  );
  onTestFinished(async () => {
    scheduler.stop();
    await runtime.shutdown();
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const handback = vi.spyOn(runtime, "handleEvent");
  const payload = {
    type: "immediate" as const,
    platform: "slack",
    conversationId: "C1",
    userId: "not-the-owner",
    text: "remind me",
  };
  scheduler.scheduleRecord({ filename: "fake.json", payload, size: 0, mtimeMs: 0 });
  expect(queues).toHaveLength(0);
  await new OfficeEventStore(office, scheduler).create("alarm.json", payload);
  expect(queues).toHaveLength(1);
  await Reflect.apply(queues[0]!, undefined, [{ conversationId: "C2" }]);
  await queues[0]!();
  await queues[0]!();
  expect(handback).not.toHaveBeenCalled();
  expect(messages).toHaveLength(1);
  expect(messages[0]).toMatchObject({
    id: "event:alarm",
    address: office.address,
    sessionKey: "C1",
    userId: "EVENT",
    text: expect.stringContaining("remind me"),
  });
  expect(messages[0]?.personal).toBeUndefined();
  expect(replies).toHaveBeenCalledExactlyOnceWith("C1", "done");
});

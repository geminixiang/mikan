import { publicOfficeSnapshots } from "../office/public-snapshots.js";
import { installSessionStorage } from "../sessions/session-store.js";
import { bindScheduleRecovery } from "../office/index.js";
import { readOfficeSchedules } from "../office/registered-file.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { listenSlackReceipts } from "../adapters/slack/live-receipts.js";
import { MikanModels } from "../harness/models.js";
import { createConversationRuntime } from "../runtime/conversation-runtime.js";
import { connectOfficeRecords } from "../office/scope.js";
import { startTurnJournal } from "../runtime/turn-journal.js";
import { createRegistrationSource, noticeTransportRegistry } from "../runtime/registered-notice.js";
import { EventScheduler } from "../events/scheduler.js";
import { OfficeEventStore } from "../events/index.js";
import type { ConnectNotices, ConversationMessage } from "../runtime/types.js";
import { runtimeServices } from "./runtime-services.js";
import { createWorkspace } from "./workspace-fixture.js";

test.each(["original-team", "replacement-team"])(
  "shared schedules without an installation binding cannot upload through %s",
  checkUnboundSchedule,
);

async function checkUnboundSchedule(team: string) {
  const dir = mkdtempSync(join(tmpdir(), "notice-port-"));
  const workspace = createWorkspace({
    root: join(dir, "workspace"),
    stateDir: join(dir, "state"),
  });
  const office = workspace.office({ platform: "slack", conversationId: "C1" });
  office.ensure();
  const queues: (() => Promise<void>)[] = [],
    replies = vi.fn(),
    messages: ConversationMessage[] = [];
  const journal = startTurnJournal(join(dir, "journal.sqlite"), connectOfficeRecords);
  const upload = vi.fn(async (_file: unknown) => ({
    ok: true,
    files: [{ ok: true, files: [{ id: "F1" }] }],
  }));
  let installation = "original-team";
  const listen = () =>
    listenSlackReceipts({
      socket: { on: () => {} },
      web: {
        auth: { test: async () => ({ ok: true, team_id: installation, user_id: "bot" }) },
        users: { info: async () => ({ ok: false }) },
        conversations: {
          info: async () => ({ ok: true, channel: { id: "C1", is_channel: true } }),
        },
        chat: { postMessage: async () => ({ ok: false }) },
        files: { uploadV2: upload },
      },
    });
  journal.connectOutbox((await listen()).recovery);
  const ports = noticeTransportRegistry(
    journal,
    connectOfficeRecords,
    publicOfficeSnapshots(workspace, installSessionStorage).conflictsWithScheduledInstallation,
  );
  ports.install("slack", (inspect) => (actual) => {
    const route = inspect(actual);
    if (!route) return undefined;
    return {
      installation,
      kind: "shared",
      offer: (commit) => {
        queues.push(commit);
        return "accepted";
      },
      reply: async (text) => {
        replies(route.address.conversationId, route.thread, text);
      },
    };
  });
  let connect!: ConnectNotices;
  const runtime = createConversationRuntime({
    ...runtimeServices(workspace.stateDir),
    models: MikanModels.create({ modelsJsonPath: join(dir, "models.json") }),
    attachBytes: journal.attachBytes,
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

      dispose: async () => {},
      syncChatHistory: async () => {},
      run: async (message, responder) => {
        messages.push(message);
        await expect(
          responder.attachBytes(Buffer.from("clean"), "cleaned.csv", undefined, 1),
        ).rejects.toThrow(/No admitted file destination/);
        await responder.respond("done");
        return { stopReason: "stop" };
      },
    }),
  });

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
  await new OfficeEventStore(office.eventFiles(), scheduler).create("alarm.json", payload);
  const threaded = createRegistrationSource(connect)({
    address: office.address,
    thread: "123",
    sessionKey: "C1:123",
    kind: "scheduled",
    occurrence: "event:threaded",
    fireId: "fire:threaded",
  })({ kind: "scheduled", text: "remind me here" });
  installation = team;
  journal.connectOutbox((await listen()).recovery);
  await ports.ready("slack", connect);
  expect(await threaded).toBe("accepted");
  expect(queues).toHaveLength(2);
  await Reflect.apply(queues[0]!, undefined, [{ conversationId: "C2" }]);
  await queues[0]!();
  await queues[0]!();
  await queues[1]!();
  expect(handback).not.toHaveBeenCalled();
  expect(messages).toHaveLength(2);
  expect(messages[0]).toMatchObject({
    id: "event:alarm",
    address: office.address,
    sessionKey: "C1",
    userId: "EVENT",
    text: expect.stringContaining("remind me"),
  });
  expect(messages[0]).not.toHaveProperty("personal");
  expect(upload).not.toHaveBeenCalled();
  expect(messages[1]).toMatchObject({
    address: office.address,
    sessionKey: "C1:123",
    threadTs: "123",
  });
  expect(replies.mock.calls).toEqual([
    ["C1", undefined, "done"],
    ["C1", "123", "done"],
  ]);
}

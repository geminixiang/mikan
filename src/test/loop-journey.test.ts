import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { MutableModels } from "@earendil-works/pi-ai";
import { expect, onTestFinished, test, vi } from "vitest";
import { MessagingQueueMap } from "../adapters/shared.js";
import { resolveSlackSessionKey } from "../adapters/slack/session.js";
import { EventScheduler } from "../events/scheduler.js";
import { MikanModels } from "../harness/models.js";
import { bindScheduleRecovery } from "../office/index.js";
import { officeInstallations } from "../office/installations.js";
import { readOfficeSchedules } from "../office/registered-file.js";
import { noticeTransportRegistry } from "../runtime/registered-notice.js";
import { startTurnJournal } from "../runtime/turn-journal.js";
import type { ConnectNotices } from "../runtime/types.js";
import { installSessionStorage } from "../sessions/session-store.js";
import { admittedConversationRuntime } from "./fixtures/admitted-conversation.js";
import { localRunnerFactory } from "./local-execution.js";
import { runtimeServices } from "./runtime-services.js";
import { createWorkspace } from "./workspace-fixture.js";

async function slackThread() {
  const dir = mkdtempSync(join(tmpdir(), "mikan-loop-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const stateDir = join(dir, "state");
  const workspace = createWorkspace({ root: join(dir, "workspace"), stateDir });
  writeFileSync(
    join(stateDir, "settings.json"),
    JSON.stringify({ llm: { provider: "faux", model: "faux-1", thinkingLevel: "off" } }),
  );
  const models = MikanModels.create({ modelsJsonPath: join(stateDir, "models.json") });
  const faux = fauxProvider();
  (models.models as MutableModels).setProvider(faux.provider);
  const offices = officeInstallations(workspace, installSessionStorage);
  const journal = startTurnJournal(join(stateDir, "notices.sqlite"), offices.officeRecords);
  const ports = noticeTransportRegistry(
    journal,
    offices.officeRecords,
    offices.conflictsWithScheduledInstallation,
  );
  const queues = new MessagingQueueMap("Slack");
  const post = vi.fn(async () => "3000.1");
  const postInThread = vi.fn(async () => "3000.2");
  ports.install(
    "slack",
    queues.noticeTarget({
      platform: "slack",
      installation: () => "acme",
      closed: () => false,
      kind: () => "shared",
      post,
      postInThread,
    }),
  );
  let connect!: ConnectNotices;
  const { channelCommit, runtime } = await admittedConversationRuntime(
    {
      ...runtimeServices(stateDir),
      workspace,
      models,
      runnerFactory: localRunnerFactory(workspace, models),
      notices: {
        connect: ports.connect,
        install: (fn) => {
          connect = fn;
        },
      },
    },
    {
      start: vi.fn(),
      stop: vi.fn(),
      postMessage: vi.fn(async () => "2000.3"),
      updateMessage: vi.fn(),
      conversationKindOf: () => "shared",
      getMessagingInfo: () => ({ name: "slack", formattingGuide: "", users: [], channels: [] }),
    },
    {
      respond: vi.fn(),
      replaceResponse: vi.fn(),
      setWorking: vi.fn(),
      setTyping: vi.fn(),
      respondDiagnostic: vi.fn(),
      uploadFile: vi.fn(),
      deleteResponse: vi.fn(),
    },
  );
  const scheduler = new EventScheduler(
    bindScheduleRecovery(workspace, readOfficeSchedules),
    connect,
  );
  onTestFinished(async () => {
    scheduler.stop();
    vi.useRealTimers();
    await queues.close();
    await runtime.shutdown(0);
    journal.close();
  });

  async function recoverTick() {
    const now = Date.now();
    async function replayMinute() {
      vi.useFakeTimers({ now });
      scheduler.start();
      await vi.advanceTimersByTimeAsync(60_000);
      scheduler.stop();
      vi.useRealTimers();
    }
    await replayMinute();
    expect(journal.pendingNotices("slack")).toHaveLength(1);
    await ports.ready("slack", connect);
    await replayMinute();
  }
  return { faux, channelCommit, queues, recoverTick, post, postInThread };
}

test("a replayed periodic tick queues once between human turns in its originating thread", async () => {
  const { faux, channelCommit, queues, recoverTick, post, postInThread } = await slackThread();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let tickInput = "";
  let tickContext = "";
  let followUp = "";
  const busy = vi.fn(async () => {
    await gate;
    return fauxAssistantMessage("WATCH-STARTED");
  });
  faux.setResponses([
    fauxAssistantMessage(
      fauxToolCall("event", {
        type: "periodic",
        text: "Check the release",
        schedule: "* * * * *",
        timezone: "UTC",
      }),
      { stopReason: "toolUse" },
    ),
    busy,
    ({ messages }) => {
      tickInput = JSON.stringify(messages.findLast((message) => message.role === "user"));
      tickContext = JSON.stringify(messages.filter((message) => message.role !== "system"));
      return fauxAssistantMessage("RELEASE-GREEN");
    },
    ({ messages }) => {
      followUp = JSON.stringify(messages.filter((message) => message.role !== "system"));
      return fauxAssistantMessage("done");
    },
  ]);
  const thread = "1000.1";
  const queue = queues.get(resolveSlackSessionKey("C123", thread));
  try {
    queue.enqueue(channelCommit("C123", thread, "Watch release ACME-42 every minute"));
    await vi.waitFor(() => expect(busy).toHaveBeenCalled(), { timeout: 3000 });
    await recoverTick();
    expect(queue.admit(channelCommit("C123", thread, "What happened?"))).toBe("waiting");
  } finally {
    release();
  }
  await queues.close();

  expect(post).not.toHaveBeenCalled();
  expect(postInThread).toHaveBeenCalledExactlyOnceWith(
    "C123",
    thread,
    expect.stringContaining("RELEASE-GREEN"),
  );
  expect(tickInput).toContain("Event Trigger Mode");
  expect(tickInput).not.toContain("peer");
  expect(tickInput).toContain(`[EVENT] [in-thread:${thread}]`);
  expect(tickInput).toContain("Check the release");
  expect(tickContext).toContain("ACME-42");
  expect(tickContext).toContain("WATCH-STARTED");
  expect(followUp).toContain("RELEASE-GREEN");
  expect(followUp).toContain("What happened?");
});

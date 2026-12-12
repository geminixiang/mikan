import { bindJobRecovery, bindScheduleRecovery } from "../office/index.js";
import { readOfficeSchedules } from "../events/registered-file.js";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, expect, onTestFinished, vi } from "vitest";
import { connectOfficeRecords } from "../office/scope.js";
import { startTurnJournal } from "../runtime/turn-journal.js";
import { noticeTransportRegistry } from "../runtime/registered-notice.js";
import { EventScheduler } from "../events/scheduler.js";
import { BackgroundJobs } from "../events/jobs.js";
import { OfficeEventStore } from "../events/index.js";
import { createWorkspace } from "./workspace-fixture.js";
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "notice-reboot-"));
  const workspace = createWorkspace({ root: join(root, "ws"), stateDir: join(root, "state") });
  const office = workspace.office({ platform: "slack", conversationId: "C1" });
  office.ensure();
  const replies: string[] = [];
  const executions: string[] = [];
  let close: () => void = () => {};
  onTestFinished(() => {
    close();
    rmSync(root, { force: true, recursive: true });
  });
  function boot(ready = true) {
    close();
    const journal = startTurnJournal(join(root, "journal.sqlite"), connectOfficeRecords),
      ports = noticeTransportRegistry(journal, connectOfficeRecords);
    const queue: (() => Promise<void>)[] = [];
    ports.install(
      "slack",
      (inspect) => (actual) =>
        inspect(actual) && {
          kind: "shared",
          offer: (commit) => {
            queue.push(commit);
            return "accepted";
          },
          reply: async (text) => {
            replies.push(text);
          },
        },
    );
    const connect: import("../runtime/types.js").ConnectNotices = (lookup) =>
      ports.connect(lookup, async (message) => {
        executions.push(message.id);
        return message.text;
      });
    const startTransport = () => ports.ready("slack", connect);
    if (ready) void startTransport();
    const scheduler = new EventScheduler(
        bindScheduleRecovery(workspace, readOfficeSchedules),
        connect,
      ),
      jobs = new BackgroundJobs(bindJobRecovery(workspace), connect);
    close = () => {
      scheduler.stop();
      jobs.stop();
      journal.close();
    };
    return { queue, scheduler, jobs, startTransport };
  }
  return { office, boot, replies, executions };
}
test.each(["before commit", "after commit"] as const)(
  "restart %s with stale producer records never reoffers an accepted job or one-shot",
  async (phase) => {
    const { office, boot, executions, replies } = fixture(),
      first = boot();
    const store = new OfficeEventStore(office);
    const payload = {
      type: "one-shot" as const,
      platform: "slack",
      conversationId: "C1",
      at: "2020-01-01T00:00:00Z",
      text: "remind",
    };
    const { path: eventFile } = await store.create("alarm.json", payload);
    const jobFile = join(office.stateDir, "jobs.json");
    const staleEvent = readFileSync(eventFile);
    first.jobs.register(office, {
      id: "a1",
      command: "true",
      label: "test",
      sessionKey: "C1",
      threadTs: undefined,
      userId: "u",
      conversationKind: "shared",
      guestDir: "/workspace/.jobs/a1",
    });
    const staleJob = readFileSync(jobFile);
    mkdirSync(join(office.dir, ".jobs", "a1"), { recursive: true });
    writeFileSync(join(office.dir, ".jobs", "a1", "exit"), "0");
    first.scheduler.start();
    await first.jobs.poll();
    expect(first.queue).toHaveLength(2);
    if (phase === "after commit") for (const commit of first.queue) await commit();
    writeFileSync(eventFile, staleEvent);
    writeFileSync(jobFile, staleJob);
    const next = boot();
    next.jobs.restore();
    next.scheduler.start();
    await next.jobs.poll();
    for (const commit of next.queue) await commit();
    expect(next.queue).toHaveLength(0);
    expect(executions).toHaveLength(phase === "after commit" ? 2 : 0);
    expect(replies).toHaveLength(executions.length);
    expect(JSON.parse(readFileSync(jobFile, "utf8")).jobs[0].delivered).toBe(true);
    expect(await store.list()).toEqual([]);
    await new OfficeEventStore(office, next.scheduler).create("alarm.json", payload);
    expect(next.queue).toHaveLength(1);
  },
);
test("Run restores pending notices even without a producer file or an in-memory waiter", async () => {
  const { office, boot, executions } = fixture();
  const first = boot(false);
  const store = new OfficeEventStore(office, first.scheduler);
  await store.create("pending.json", {
    type: "immediate",
    platform: "slack",
    conversationId: "C1",
    text: "pending",
  });
  expect(first.queue).toHaveLength(0);
  await store.delete("pending.json");
  const next = boot(false);
  await next.startTransport();
  await next.startTransport();
  expect(next.queue).toHaveLength(1);
  await next.queue[0]!();
  expect(executions).toEqual(["event:pending"]);
});
test("two legacy one-shots at one filename each reach the queue once", async () => {
  const { office, boot } = fixture();
  const dir = join(office.stateDir, "events");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const at of ["2020-01-01T00:00:00Z", "2020-01-02T00:00:00Z"]) {
    writeFileSync(
      join(dir, "same.json"),
      JSON.stringify({
        type: "one-shot",
        platform: "slack",
        conversationId: "C1",
        text: "same",
        at,
      }),
      { mode: 0o600 },
    );
    const run = boot();
    run.scheduler.start();
    run.scheduler.start();
    expect(run.queue).toHaveLength(1);
    await run.queue[0]!();
  }
});
test("two ticks of one periodic registration are different fires", async () => {
  vi.useFakeTimers();
  try {
    const { office, boot } = fixture(),
      run = boot();
    await new OfficeEventStore(office, run.scheduler).create("tick.json", {
      type: "periodic",
      platform: "slack",
      conversationId: "C1",
      schedule: "* * * * *",
      timezone: "UTC",
      text: "tick",
    });
    await vi.advanceTimersByTimeAsync(120000);
    expect(run.queue).toHaveLength(2);
  } finally {
    vi.useRealTimers();
  }
});

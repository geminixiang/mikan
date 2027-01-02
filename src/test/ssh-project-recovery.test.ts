import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { connectOfficeRecords } from "../office/scope.js";
import { startTurnJournal } from "../runtime/turn-journal.js";
import { noticeId } from "../runtime/registered-notice.js";
import { registeredScheduleFiles, scheduleFor } from "./fixtures/registered-schedule-files.js";
import { closeWorkspacePins } from "./workspace-fixture.js";

const receipt = {
  platform: "slack",
  installation: "acme",
  privateOfficeId: "D1",
  ownerUserId: "U1",
  privatePeerId: "U1",
  replyThreadId: "123.001",
  occurrenceId: "request",
  encodedCause: "synthetic",
};

function fixture(schedules = false) {
  const root = mkdtempSync(join(tmpdir(), "mikan-pinned-turn-"));
  const path = join(root, "journal");
  let journal: ReturnType<typeof startTurnJournal> | undefined;
  onTestFinished(() => {
    journal?.close();
    if (schedules) closeWorkspacePins();
    rmSync(root, { recursive: true, force: true });
  });
  return (revision?: string) => {
    journal?.close();
    journal = startTurnJournal(path, connectOfficeRecords, undefined, undefined, {
      connectSchedules: schedules ? registeredScheduleFiles(root, "acme", ["D1"]) : undefined,
      projectRevision: revision
        ? ({ platform, conversationId }) =>
            platform === "slack" && conversationId === "D1" ? revision : undefined
        : undefined,
    });
    return journal;
  };
}

test.each([
  [undefined, "project-a"],
  ["project-a", undefined],
  ["project-a", "project-b"],
])("unfinished work cannot switch computers on restart (%s to %s)", (before, after) => {
  const boot = fixture();
  const work = boot(before).start(receipt)!;
  expect(work.attachEngine("instance", 1)).toBe(true);
  expect(work.claimMutation(7, "write")).toBe("claimed");
  expect(() => boot(after)).toThrow(/unfinished.*D1.*restore/i);
  const restored = boot(before);
  expect(restored.start(receipt)).toBeUndefined();
  const [current] = restored.recover("slack", "acme");
  expect(current!.anchor.workId).toBe(work.anchor.workId);
  expect(current!.anchor.projectRevision).toBe(before);
  expect(current!.engineMatches("instance", 1)).toBe(true);
  expect(current!.claimMutation(8, "retry")).toBe("unknown");
  expect(current!.settle()).toBe(true);
  const switched = boot(after);
  expect(switched.recover()).toEqual([]);
  expect(switched.refuseProjectRecovery(work.anchor.workId)).toBe(!!before);
});

test("only the host selects the project, before a run or its files are ready", () => {
  const boot = fixture();
  const injected = { ...receipt, projectRevision: "forged" };
  const work = boot("project-a").start(injected, { text: "pending", attachments: null })!;
  expect(work.anchor.projectRevision).toBe("project-a");
  expect(() => boot()).toThrow(/unfinished/i);
  expect(boot("project-a").recover()).toEqual([]);
  expect(boot().recover()).toEqual([]);
});

test("unrelated offices and other platforms retain their managed recovery", () => {
  const boot = fixture();
  const first = boot();
  first.start({ ...receipt, privateOfficeId: "D2" });
  first.start({ ...receipt, platform: "discord" });
  expect(boot("project-a").recover()).toHaveLength(2);
});

test("a completed job cannot admit child work on a replacement computer", () => {
  const boot = fixture();
  const work = boot().start(receipt)!;
  expect(work.registerJob("task")!.complete({ status: "exited", exitCode: 0 })).toBe(true);
  expect(work.settle()).toBe(true);
  expect(() => boot("project-a")).toThrow(/unfinished.*D1/i);
  expect(boot().acceptCompletedJobs()).toHaveLength(1);
});

test.each(["pending", "unknown"])(
  "%s personal job blocks adoption only until managed recovery records the interruption",
  async (state) => {
    const boot = fixture();
    const work = boot().start(receipt)!;
    const job = work.registerJob("task")!;
    if (state === "unknown") expect(job.complete({ status: "unknown" })).toBe(true);
    expect(work.settle()).toBe(true);
    expect(() => boot("project-a")).toThrow(/unfinished.*D1/i);
    expect(() => boot("project-a")).toThrow(/unfinished.*D1/i);
    const restored = boot();
    expect(restored.acceptCompletedJobs()).toEqual([]);
    const switched = boot("project-a");
    expect(switched.recover()).toEqual([]);
    const replies: string[] = [];
    const outbox = switched.connectOutbox({
      platform: receipt.platform,
      installation: receipt.installation,
      locate: async (office) => ({
        peer: receipt.privatePeerId,
        reply: async (text, confirm) => {
          replies.push(text);
          confirm?.({ channel: office, message: "notice" });
        },
      }),
    });
    await outbox.retry();
    await outbox.retry();
    expect(replies).toEqual(["Background job: Interrupted; outcome unknown"]);
  },
);

test("queued personal schedules must drain before switching computers", () => {
  const boot = fixture(true);
  const work = boot().start(receipt)!;
  scheduleFor(work, { text: "task", at: new Date(0).toISOString() });
  work.settle();
  expect(() => boot("project-a")).toThrow(/unfinished.*D1/i);
  const restored = boot();
  expect(restored.acceptDueFires()[0]!.start()!.settle()).toBe(true);
  expect(boot("project-a").recover()).toEqual([]);
});

test("unfinished office jobs and pending notices do not migrate into a project", () => {
  const boot = fixture();
  const target = {
    address: { platform: "slack" as const, conversationId: "D1" },
    sessionKey: "D1",
    thread: undefined,
    kind: "job-completed" as const,
    fireId: "job-a",
    occurrence: "job:job-a",
  };
  expect(boot().registerPublicJob("job-a", target, "task")).toBe(true);
  expect(() => boot("project-a")).toThrow(/unfinished.*D1/i);
  expect(boot().pendingNotices("slack")).toHaveLength(1);
  expect(() => boot("project-a")).toThrow(/unfinished.*D1/i);
  expect(boot().admitNotice(noticeId(target), () => "accepted")).toBe("accepted");
  expect(boot("project-a").pendingNotices("slack")).toEqual([]);
});

test("a GitHub follow-up cannot become a new owner message on a project", () => {
  const boot = fixture();
  const work = boot().start(receipt, { text: "task", attachments: [] })!;
  work.githubOffered();
  work.completedLoginTurn();
  const digest = JSON.stringify(["request_github_login", {}]);
  expect(work.claimMutation(1, digest)).toBe("claimed");
  expect(work.acknowledge(1, digest)).toBe(true);
  expect(work.settle()).toBe(true);
  const current = boot("project-a");
  expect(
    current.acceptGitHub({
      version: "version",
      installation: receipt.installation,
      peer: receipt.privatePeerId,
      office: receipt.privateOfficeId,
      thread: receipt.replyThreadId,
      occurrence: receipt.occurrenceId,
      work: work.anchor.workId,
      done() {},
    }),
  ).toBe("unsafe");
  expect(current.recorded("slack", "acme", "D1", "github-resume:version")).toBe(false);
});

test("private Pi recovery skips only SSH turns with lost inputs, uncertain effects or settlement", () => {
  const boot = fixture();
  const first = boot("project-a");
  const active = first.start(receipt)!;
  const managed = first.start({ ...receipt, privateOfficeId: "D2" })!;
  const attach = first.start(
    { ...receipt, occurrenceId: "files" },
    { text: "task", attachments: [{ name: "a.txt" }] },
  )!;
  const fileOnly = first.start({ ...receipt, occurrenceId: "only", fileInputOnly: true })!;
  const uncertain = first.start({ ...receipt, occurrenceId: "lost" })!;
  const settled = first.start({ ...receipt, occurrenceId: "settled" })!;
  expect(active.attachEngine("same-instance", 3)).toBe(true);
  expect(uncertain.claimMutation(1, "action")).toBe("claimed");
  expect(managed.settle()).toBe(true);
  expect(settled.settle()).toBe(true);
  const next = boot("project-a");
  for (const work of [attach, fileOnly, uncertain, settled]) {
    expect(next.ownsPrivateWork(work.anchor.workId)).toBe(true);
    expect(next.refuseProjectRecovery(work.anchor.workId)).toBe(true);
  }
  expect(next.refuseProjectRecovery(active.anchor.workId)).toBe(false);
  expect(next.refuseProjectRecovery(managed.anchor.workId)).toBe(false);
  expect(next.refuseProjectRecovery("unknown")).toBe(false);
  const recovered = next.recover().find((w) => w.anchor.workId === active.anchor.workId);
  expect(recovered?.engineMatches("same-instance", 3)).toBe(true);
  expect(recovered?.anchor.projectRevision).toBe("project-a");
});

import {
  cpSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { runOfficeCommand } from "../cli/office.js";
import { beginOnboarding, pinOperatorInstallation } from "../env-manifest.js";
import { OfficeEventStore, personalScheduleFiles } from "../events/index.js";
import { EventScheduler } from "../events/scheduler.js";
import { bindScheduleRecovery } from "../office/index.js";
import { officeInstallations } from "../office/installations.js";
import { operatorOffices } from "../office/operator-view.js";
import { readOfficeSchedules, scheduleDirectory } from "../office/registered-file.js";
import { noticeTransportRegistry } from "../runtime/registered-notice.js";
import { startTurnJournal } from "../runtime/turn-journal.js";
import { installSessionStorage } from "../sessions/session-store.js";
import { createWorkspace } from "./workspace-fixture.js";

const address = { platform: "slack", conversationId: "D1" } as const;
const once = {
  ...address,
  conversationKind: "direct",
  type: "one-shot",
  text: "private sentinel",
  at: "2020-01-01T00:00:00Z",
} as const;

function setup() {
  const base = mkdtempSync(join(tmpdir(), "schedule-preflight-"));
  onTestFinished(() => rmSync(base, { recursive: true, force: true }));
  const source = join(base, "original"),
    restored = join(base, "restored");
  const stateDir = join(source, "state"),
    root = join(source, "work");
  const init = beginOnboarding(stateDir, root);
  try {
    init.recordFreshBaseline();
  } finally {
    init.release();
  }
  const workspace = createWorkspace({ stateDir, root });
  const office = workspace.office(address);
  office.ensure();
  const installation = "fixture";
  const offices = officeInstallations(workspace, installSessionStorage);
  offices.nativeIngress(() => ({
    platform: address.platform,
    conversation: address.conversationId,
    kind: "direct" as const,
    nativeId: "message",
    installation,
  }))({});
  const recover = bindScheduleRecovery(workspace, readOfficeSchedules);
  const journal = startTurnJournal(
    join(stateDir, "run-journal.sqlite"),
    offices.officeRecords,
    undefined,
    undefined,
    {
      connectSchedules: personalScheduleFiles({
        recover,
        bind: offices.schedulePublications(scheduleDirectory),
      }),
    },
  );
  onTestFinished(journal.close);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  onTestFinished(() => log.mockRestore());
  async function check(dir: string) {
    log.mockClear();
    const state = join(dir, "state");
    const journalFile = join(state, "run-journal.sqlite");
    const before = readFileSync(journalFile);
    const code = await runOfficeCommand(
      ["preflight", join(dir, "work")],
      operatorOffices(state, pinOperatorInstallation),
    );
    expect(readFileSync(journalFile).equals(before)).toBe(true);
    const output = log.mock.calls.flat().join("\n");
    expect(output).not.toMatch(/sentinel|work-|secret|thread-a/);
    return { code, output };
  }
  async function restore() {
    journal.close();
    expect((await check(source)).code).toBe(0);
    cpSync(source, restored, { recursive: true, preserveTimestamps: true });
    return check(restored);
  }
  return { journal, office, offices, installation, recover, restore, check, restored };
}

test("a copied personal file no longer matches its pending binding; exclude old cancellations and consumed one-shots", async () => {
  const { journal, installation, office, restore, check, restored } = setup();
  const work = journal.start({
    platform: address.platform,
    installation,
    privateOfficeId: address.conversationId,
    ownerUserId: "owner",
    privatePeerId: "owner",
    occurrenceId: "original",
    replyThreadId: "thread-a",
    encodedCause: "fixture",
  })!;
  work.writeSchedule(once);
  expect(journal.acceptDueFires()[0]!.start()!.settle()).toBe(true);
  const future = { ...once, at: "2099-01-01T00:00:00Z" };
  const cancelled = work.writeSchedule(future);
  const files = office.eventFiles();
  const previous = files.read(cancelled.filename);
  work.writeSchedule("delete", cancelled.filename);
  files.publish(cancelled.filename, previous.content);
  const missing = work.writeSchedule(future);
  office.eventFiles().read(missing.filename).retire();
  const pending = work.writeSchedule(future);
  const recurring = work.writeSchedule({
    ...address,
    conversationKind: "direct",
    type: "periodic",
    schedule: "0 9 * * *",
    timezone: "UTC",
    text: once.text,
  });
  work.settle();
  const { code, output } = await restore();
  expect(code).toBe(1);
  expect(output).toContain('"reason":"personal-schedule-unmatched","count":2');
  expect(output).toContain("will not fire");
  const events = join(restored, "state", "conversations", office.key, "events");
  writeFileSync(join(events, pending.filename), JSON.stringify(future));
  writeFileSync(
    join(events, recurring.filename),
    JSON.stringify({ ...future, personalSchedule: true, registrationId: "replacement" }),
  );
  expect((await check(restored)).output).toContain(
    '"reason":"personal-schedule-unmatched","count":2',
  );
  for (const { filename } of [pending, recurring]) rmSync(join(events, filename));
  expect((await check(restored)).code).toBe(0);
});

test("a pending legacy office reminder can run twice after a copy; a stable registration stays clear", async () => {
  const { office, offices, journal, recover, restore, restored, check } = setup();
  const files = office.eventFiles();
  files.publish("secret.json", JSON.stringify(once));
  const store = new OfficeEventStore(files);
  await store.create("current.json", once);
  await store.create("now.json", { ...address, type: "immediate", text: once.text });
  utimesSync(join(office.stateDir, "events", "now.json"), 2, 2);
  const ports = noticeTransportRegistry(
    journal,
    offices.officeRecords,
    offices.conflictsWithScheduledInstallation,
  );
  const scheduler = new EventScheduler(recover, (lookup) =>
    ports.connect(lookup, async () => undefined),
  );
  scheduler.start();
  scheduler.stop();
  expect(journal.pendingNotices("slack")).toHaveLength(3);
  const { code, output } = await restore();
  expect(code).toBe(1);
  expect(output).toContain('"reason":"schedule-replay-risk","count":1');
  expect(output).toContain("may run twice");
  const events = join(restored, "state", "conversations", office.key, "events");
  rmSync(join(events, "secret.json"));
  utimesSync(join(events, "now.json"), 1, 1);
  expect((await check(restored)).output).toContain('"reason":"schedule-replay-risk","count":1');
  rmSync(join(events, "now.json"));
  expect((await check(restored)).code).toBe(0);
  writeFileSync(
    join(events, "current.json"),
    JSON.stringify({ ...once, text: "x".repeat(1024 * 1024) }),
  );
  expect((await check(restored)).output).toContain("unavailable");
});

test("an unsafe journal is unavailable, not a clean schedule check", async () => {
  const { restore, restored, check } = setup();
  expect((await restore()).code).toBe(0);
  const file = join(restored, "state", "run-journal.sqlite");
  renameSync(file, file + ".secret");
  symlinkSync(file + ".secret", file);
  expect(await check(restored)).toMatchObject({
    code: 1,
    output: expect.stringContaining("unavailable"),
  });
});

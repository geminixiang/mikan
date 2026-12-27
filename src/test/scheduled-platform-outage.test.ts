import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { OfficeEventStore } from "../events/index.js";
import { EventScheduler } from "../events/scheduler.js";
import { bindScheduleRecovery } from "../office/index.js";
import { officeInstallations } from "../office/installations.js";
import { readOfficeSchedules } from "../office/registered-file.js";
import { connectOfficeRecords } from "../office/scope.js";
import { noticeTransportRegistry } from "../runtime/registered-notice.js";
import { startTurnJournal } from "../runtime/turn-journal.js";
import type { ConnectNotices } from "../runtime/types.js";
import { installSessionStorage } from "../sessions/session-store.js";
import { createWorkspace } from "./workspace-fixture.js";

vi.mock("../observability/index.js", () => ({ reportUserFacingError: vi.fn() }));

const HOUR_MS = 60 * 60 * 1000;

test("an hourly schedule stored before startup runs once, not once per missed hour, when its platform connects late", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2025-01-01T00:30:00Z"));
  const dir = mkdtempSync(join(tmpdir(), "mikan-schedule-outage-"));
  const workspace = createWorkspace({ root: join(dir, "workspace"), stateDir: join(dir, "state") });
  const office = workspace.office({ platform: "slack", conversationId: "C1" });
  office.ensure();
  await new OfficeEventStore(office.eventFiles()).create("hourly.json", {
    type: "periodic",
    platform: "slack",
    conversationId: "C1",
    text: "hourly report",
    schedule: "0 * * * *",
    timezone: "UTC",
  });
  const journal = startTurnJournal(join(dir, "journal.sqlite"), connectOfficeRecords);
  const ports = noticeTransportRegistry(
    journal,
    connectOfficeRecords,
    officeInstallations(workspace, installSessionStorage).conflictsWithScheduledInstallation,
  );
  const connect: ConnectNotices = (lookup) => ports.connect(lookup, async () => undefined);
  const scheduler = new EventScheduler(
    bindScheduleRecovery(workspace, readOfficeSchedules),
    connect,
  );
  onTestFinished(() => {
    scheduler.stop();
    journal.close();
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });
  scheduler.start();

  await vi.advanceTimersByTimeAsync(3 * HOUR_MS);
  expect(journal.pendingNotices("slack")).toHaveLength(1);

  const offered: string[] = [];
  ports.install("slack", (inspect) => (actual) => {
    const route = inspect(actual);
    if (!route) return undefined;
    return {
      installation: "T1",
      kind: "shared",
      offer: () => {
        offered.push(new Date().toISOString());
        return "accepted";
      },
      reply: async () => {},
    };
  });
  await ports.ready("slack", connect);
  expect(offered).toEqual(["2025-01-01T03:30:00.000Z"]);
  expect(journal.pendingNotices("slack")).toEqual([]);

  await vi.advanceTimersByTimeAsync(HOUR_MS);
  expect(offered).toEqual(["2025-01-01T03:30:00.000Z", "2025-01-01T04:00:00.000Z"]);
});

test("a failed delivery while a platform connects releases every held schedule instead of leaving later ticks skipped", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2025-01-01T00:30:00Z"));
  const dir = mkdtempSync(join(tmpdir(), "mikan-schedule-outage-"));
  const workspace = createWorkspace({ root: join(dir, "workspace"), stateDir: join(dir, "state") });
  const office = workspace.office({ platform: "slack", conversationId: "C1" });
  office.ensure();
  for (const name of ["first.json", "second.json"])
    await new OfficeEventStore(office.eventFiles()).create(name, {
      type: "periodic",
      platform: "slack",
      conversationId: "C1",
      text: name,
      schedule: "0 * * * *",
      timezone: "UTC",
    });
  const journal = startTurnJournal(join(dir, "journal.sqlite"), connectOfficeRecords);
  const ports = noticeTransportRegistry(
    journal,
    connectOfficeRecords,
    officeInstallations(workspace, installSessionStorage).conflictsWithScheduledInstallation,
  );
  const connect: ConnectNotices = (lookup) => ports.connect(lookup, async () => undefined);
  const scheduler = new EventScheduler(
    bindScheduleRecovery(workspace, readOfficeSchedules),
    connect,
  );
  onTestFinished(() => {
    scheduler.stop();
    journal.close();
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });
  scheduler.start();
  await vi.advanceTimersByTimeAsync(HOUR_MS);
  expect(journal.pendingNotices("slack")).toHaveLength(2);

  const offered: string[] = [];
  let failures = 1;
  ports.install("slack", (inspect) => (actual) => {
    const route = inspect(actual);
    if (!route) return undefined;
    return {
      installation: "T1",
      kind: "shared",
      offer: () => {
        if (failures-- > 0) throw new Error("synthetic queue failure");
        offered.push(new Date().toISOString());
        return "accepted";
      },
      reply: async () => {},
    };
  });
  await expect(ports.ready("slack", connect)).rejects.toThrow("synthetic queue failure");

  await vi.advanceTimersByTimeAsync(HOUR_MS);
  expect(offered).toEqual(["2025-01-01T02:00:00.000Z", "2025-01-01T02:00:00.000Z"]);
});

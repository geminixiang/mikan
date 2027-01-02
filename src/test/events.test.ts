import { bindScheduleRecovery } from "../office/index.js";
import { readOfficeSchedules } from "../office/registered-file.js";
import { observeNotices, type NoticeBot } from "./notice-observer.js";
import {
  chmodSync,
  existsSync,
  linkSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  renameSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { NativeEvent } from "../adapters/types.js";
import { OfficeEventStore, parseEventPayload } from "../events/index.js";
import { EventScheduler, buildEventPrompt } from "../events/scheduler.js";
import { createOfficeAddress } from "../office/index.js";
import type { Office } from "../office/types.js";
import { reportUserFacingError } from "../observability/index.js";
import * as disk from "../infrastructure/directory-descriptor.js";
import * as log from "../log.js";
import { createWorkspace } from "./workspace-fixture.js";

vi.mock("../observability/index.js", () => ({
  reportUserFacingError: vi.fn(),
}));

const mockReportUserFacingError = vi.mocked(reportUserFacingError);

function makeMessagingBot(platform: string) {
  const enqueueEvent = vi.fn<(event: NativeEvent) => boolean>().mockReturnValue(true);
  const bot: NoticeBot = {
    start: async () => {},
    stop: async () => {},
    postMessage: async () => "1",
    updateMessage: async () => {},
    enqueueEvent,
    conversationKindOf: () => "shared",
    getMessagingInfo: () => ({ name: platform, formattingGuide: "", channels: [], users: [] }),
  };
  return { bot, enqueueEvent };
}

let dir: string;

beforeEach(() => {
  mockReportUserFacingError.mockClear();
  dir = mkdtempSync(join(tmpdir(), "mikan-events-test-"));
  mkdirSync(join(dir, "workspace"));
});

afterEach(() => {
  vi.useRealTimers();
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
});

function workspace() {
  return createWorkspace({ root: join(dir, "workspace"), stateDir: join(dir, "state") });
}

function office(platform: "slack" | "discord", conversationId: string): Office {
  const value = workspace().office(createOfficeAddress(platform, conversationId));
  value.ensure();
  return value;
}

describe("event payload parsing", () => {
  test("names conversationId as missing when a file carries only channelId", () => {
    expect(() =>
      parseEventPayload(
        JSON.stringify({ type: "immediate", platform: "slack", channelId: "C123", text: "x" }),
        "channel-only.json",
      ),
    ).toThrow("Missing required fields (type, conversationId, text) in channel-only.json");
  });

  test("rejects event files with invalid field types", () => {
    expect(() =>
      parseEventPayload(
        JSON.stringify({ type: "immediate", conversationId: "C123", text: ["not", "a", "string"] }),
        "invalid-field.json",
      ),
    ).toThrow(/Malformed event file invalid-field\.json.*text.*must be string/);
  });

  test("rejects event files whose top-level JSON is not an object", () => {
    expect(() => parseEventPayload("[]", "array.json")).toThrow(
      /Expected top-level JSON object in array\.json/,
    );
  });
});

describe("EventScheduler", () => {
  test.skipIf(process.platform === "win32")(
    "warns once per reminder file skipped for unsafe permissions or links, naming the path and mode only",
    async () => {
      const owner = office("slack", "C1");
      const store = new OfficeEventStore(owner.eventFiles());
      const payload = {
        type: "periodic" as const,
        platform: "slack",
        conversationId: "C1",
        schedule: "0 8 * * *",
        timezone: "UTC",
        text: "private reminder text",
      };
      for (const name of ["writable.json", "linked.json", "healthy.json"])
        await store.create(name, payload);
      const events = join(owner.stateDir, "events");
      chmodSync(join(events, "writable.json"), 0o664);
      linkSync(join(events, "linked.json"), join(dir, "second-link"));
      symlinkSync(join(events, "healthy.json"), join(events, "pointer.json"));
      const { bot } = makeMessagingBot("slack");
      const scheduler = new EventScheduler(
        bindScheduleRecovery(workspace(), readOfficeSchedules),
        observeNotices({ slack: bot }),
      );
      const warning = vi.spyOn(log, "logWarning").mockImplementation(() => {});
      try {
        scheduler.start();
        expect(scheduler.scheduledCount()).toBe(1);
        const uid = process.getuid?.();
        expect(warning.mock.calls.toSorted()).toEqual([
          [
            `Skipping unsafe reminder file ${join(events, "linked.json")} (mode 600, uid ${uid}, links 2)`,
          ],
          [`Skipping unsafe reminder file ${join(events, "pointer.json")} (symbolic link)`],
          [
            `Skipping unsafe reminder file ${join(events, "writable.json")} (mode 664, uid ${uid}, links 1)`,
          ],
        ]);
        expect(JSON.stringify(warning.mock.calls)).not.toContain("private reminder text");
        expect(readdirSync(events).toSorted()).toEqual([
          "healthy.json",
          "linked.json",
          "pointer.json",
          "writable.json",
        ]);
      } finally {
        scheduler.stop();
        warning.mockRestore();
      }
    },
  );

  test("reports a failed reminder read without losing siblings or exposing the error", async () => {
    const owner = office("slack", "C1");
    const store = new OfficeEventStore(owner.eventFiles());
    for (const name of ["private.json", "healthy.json"]) {
      await store.create(name, {
        ...owner.address,
        type: "periodic",
        schedule: "0 8 * * *",
        timezone: "UTC",
        text: name,
      });
    }
    const scheduler = new EventScheduler(
      bindScheduleRecovery(workspace(), readOfficeSchedules),
      observeNotices({}),
    );
    const read = disk.withReader;
    let fail = true;
    const reader = vi.spyOn(disk, "withReader").mockImplementation((path, consume) => {
      if (fail && path.endsWith("/private.json")) throw Object.assign(Error(path), { code: "EIO" });
      return read(path, consume);
    });
    const warning = vi.spyOn(log, "logWarning").mockImplementation(() => {});
    try {
      scheduler.start();
      expect(scheduler.periodicEvents(owner.address).map((e) => e.text)).toEqual(["healthy.json"]);
      expect(warning.mock.calls).toEqual([["Some reminders could not be read."]]);
      scheduler.stop();
      fail = false;
      scheduler.start();
      expect(scheduler.scheduledCount()).toBe(2);
    } finally {
      scheduler.stop();
      reader.mockRestore();
      warning.mockRestore();
    }
  });

  test("warns once when reminder files are inaccessible and scans them again on restart", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2025-01-01T00:00:00Z"));
    const left = office("slack", "C1");
    const right = office("slack", "C2");
    async function create(owner: Office, filename: string) {
      await new OfficeEventStore(owner.eventFiles()).create(filename, {
        type: "periodic",
        platform: owner.address.platform,
        conversationId: owner.address.conversationId,
        schedule: "0 8 * * *",
        timezone: "UTC",
        text: filename,
      });
      return join(owner.stateDir, "events", filename);
    }
    const paths = [await create(left, "private-a.json"), await create(right, "private-b.json")];
    await create(right, "healthy.json");
    const original = paths.map((path) => readFileSync(path));
    let denied = true;
    const simulateRootDenial: typeof readOfficeSchedules = (directory, identity) => {
      const scan = readOfficeSchedules(directory, identity);
      if ("leafReadDenied" in scan) return scan;
      if (!denied) return scan;
      return {
        records: scan.records.filter((r) => r.filename === "healthy.json"),
        accessDenied: true,
        unsafe: scan.unsafe,
      };
    };
    const recover = bindScheduleRecovery(
      workspace(),
      process.getuid?.() === 0 ? simulateRootDenial : readOfficeSchedules,
    );
    const { bot, enqueueEvent } = makeMessagingBot("slack");
    const scheduler = new EventScheduler(recover, observeNotices({ slack: bot }));
    const warning = vi.spyOn(log, "logWarning").mockImplementation(() => {});
    try {
      for (const path of paths) chmodSync(path, 0o000);
      scheduler.start();
      expect(warning.mock.calls).toEqual([["Some reminders could not be read."]]);
      expect(scheduler.periodicEvents(right.address).map((e) => e.text)).toEqual(["healthy.json"]);
      expect(scheduler.scheduledCount()).toBe(1);
      scheduler.stop();
      denied = false;
      for (const path of paths) chmodSync(path, 0o600);
      scheduler.start();
      expect(scheduler.scheduledCount()).toBe(3);
      expect(warning).toHaveBeenCalledOnce();
      expect(paths.map((path) => readFileSync(path))).toEqual(original);
      expect(enqueueEvent).not.toHaveBeenCalled();
    } finally {
      scheduler.stop();
      warning.mockRestore();
      for (const path of paths) chmodSync(path, 0o600);
    }
  });

  test.each([
    ["malformed JSON", '{"fixture-private-content": invalid}'],
    [
      "invalid timezone",
      JSON.stringify({
        type: "periodic",
        conversationId: "C1",
        text: "fixture-private-content",
        schedule: "0 8 * * *",
        timezone: "fixture-private-content",
      }),
    ],
  ])(
    "starts other conversations when it cannot retire a stored event with %s",
    async (_case, content) => {
      const rejected = office("slack", "C1");
      const ready = office("slack", "C2");
      const eventsDir = join(rejected.stateDir, "events");
      const badFile = join(eventsDir, "fixture-private-name.json");
      mkdirSync(eventsDir, { recursive: true, mode: 0o700 });
      writeFileSync(badFile, content, { mode: 0o600 });
      await new OfficeEventStore(ready.eventFiles()).create("ready.json", {
        type: "one-shot",
        platform: "slack",
        conversationId: "C2",
        at: "2020-01-01T00:00:00Z",
        text: "Ready in the other conversation",
      });
      const recover = bindScheduleRecovery(workspace(), readOfficeSchedules);
      const canDenyUnlink = process.getuid?.() !== 0 && process.platform !== "win32";
      const recoverWithDeniedUnlink = () => {
        const scan = recover();
        const recovered = [...scan.records];
        const index = recovered.findIndex((entry) => entry.address.conversationId === "C1");
        const entry = recovered[index];
        if (!entry) throw new Error("Missing corrupt fixture");
        const retire = () => {
          throw Object.assign(new Error(badFile), { code: "EACCES" });
        };
        recovered[index] = {
          ...entry,
          record: { ...entry.record, file: { ...entry.record.file, retire } },
        };
        return { records: recovered, accessDenied: scan.accessDenied, unsafe: scan.unsafe };
      };
      const { bot, enqueueEvent } = makeMessagingBot("slack");
      const scheduler = new EventScheduler(
        canDenyUnlink ? recover : recoverWithDeniedUnlink,
        observeNotices({ slack: bot }),
      );
      const warning = vi.spyOn(log, "logWarning").mockImplementation(() => {});
      const info = vi.spyOn(log, "logInfo").mockImplementation(() => {});
      try {
        if (canDenyUnlink) chmodSync(eventsDir, 0o500);
        expect(() => scheduler.start()).not.toThrow();
        expect(enqueueEvent).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ address: expect.objectContaining({ conversationId: "C2" }) }),
        );
        await vi.waitFor(() =>
          expect(existsSync(join(ready.stateDir, "events", "ready.json"))).toBe(false),
        );
        expect(readFileSync(badFile, "utf8")).toBe(content);
        expect(info).toHaveBeenCalledWith("Event scheduler started, tracking 1 records");
        const diagnostics = warning.mock.calls.flat().join(" ");
        expect(diagnostics).toMatch(/permission denied/i);
        expect(diagnostics).not.toContain("fixture-private-");
        expect(diagnostics).not.toContain(dir);
      } finally {
        if (canDenyUnlink) chmodSync(eventsDir, 0o700);
        scheduler.stop();
        warning.mockRestore();
        info.mockRestore();
      }
    },
  );

  test.each(["admission", "retire"] as const)(
    "scheduled %s failure has a safe operational warning",
    async (phase) => {
      const dest = office("slack", "C1");
      await new OfficeEventStore(dest.eventFiles()).create("due.json", {
        type: "one-shot",
        platform: "slack",
        conversationId: "C1",
        at: "2020-01-01T00:00:00Z",
        text: "due",
      });
      const recover = bindScheduleRecovery(workspace(), readOfficeSchedules);
      const fail = () => {
        throw new Error("synthetic private failure");
      };
      const retire = vi.fn(fail);
      const scheduler = new EventScheduler(
        () => {
          const { records, accessDenied, unsafe } = recover();
          return {
            accessDenied,
            unsafe,
            records: records.map(({ address, record }) => ({
              address,
              record: { ...record, file: { ...record.file, retire } },
            })),
          };
        },
        () => () => async () => (phase === "admission" ? fail() : "accepted"),
      );
      const warning = vi.spyOn(log, "logWarning").mockImplementation(() => {});
      try {
        scheduler.start();
        await vi.waitFor(() =>
          expect(warning.mock.calls).toEqual([
            [
              phase === "admission"
                ? "Scheduled event queue admission unconfirmed"
                : "Scheduled event queue outcome handling failed",
            ],
          ]),
        );
        expect(retire).toHaveBeenCalledTimes(phase === "admission" ? 0 : 1);
        expect(scheduler.scheduledCount()).toBe(0);
        expect(dest.eventFiles().list()).toEqual(["due.json"]);
      } finally {
        scheduler.stop();
        warning.mockRestore();
      }
    },
  );

  test("propagates unrelated disk errors while retiring a rejected stored event", () => {
    const diskError = Object.assign(new Error("fixture disk I/O error"), { code: "EIO" });
    const retire = vi.fn(() => {
      throw diskError;
    });
    const { bot, enqueueEvent } = makeMessagingBot("slack");
    const scheduler = new EventScheduler(
      () => ({
        accessDenied: false,
        unsafe: [],
        records: [
          {
            address: createOfficeAddress("slack", "C1"),
            record: {
              filename: "invalid.json",
              file: {
                content: "{",
                size: 1,
                mtimeMs: 0,
                registeredTime: "2020-01-01T00:00:00Z",
                identity: "fixture",
                current: () => true,
                retire,
              },
            },
          },
        ],
      }),
      observeNotices({ slack: bot }),
    );
    expect(() => scheduler.start()).toThrow(diskError);
    expect(retire).toHaveBeenCalledOnce();
    expect(enqueueEvent).not.toHaveBeenCalled();
  });

  test("asks the platform's adapter whether a conversation without a recorded kind is direct", async () => {
    const { bot, enqueueEvent } = makeMessagingBot("discord");
    bot.conversationKindOf = (conversationId) => (conversationId === "DM123" ? "direct" : "shared");
    const scheduler = new EventScheduler(
      bindScheduleRecovery(workspace(), readOfficeSchedules),
      observeNotices({ discord: bot }),
    );
    scheduler.start();
    await new OfficeEventStore(office("discord", "DM123").eventFiles(), scheduler).create(
      "dm.json",
      {
        type: "immediate",
        platform: "discord",
        conversationId: "DM123",
        text: "Check inbox",
      },
    );
    expect(enqueueEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        address: expect.objectContaining({ conversationId: "DM123" }),
        conversationKind: "direct",
      }),
    );
    scheduler.stop();
  });

  test("keeps the registration when the platform has no configured notice transport", async () => {
    const { bot } = makeMessagingBot("slack");
    const own = office("discord", "CH-42");
    mkdirSync(join(own.stateDir, "events"), { recursive: true });
    writeFileSync(
      join(join(own.stateDir, "events"), "orphan.json"),
      JSON.stringify({
        type: "immediate",
        platform: "discord",
        conversationId: "CH-42",
        text: "x",
      }),
    );
    const scheduler = new EventScheduler(
      bindScheduleRecovery(workspace(), readOfficeSchedules),
      observeNotices({ slack: bot }),
    );
    scheduler.start();
    await vi.waitFor(() => expect(scheduler.scheduledCount()).toBe(0));
    expect(existsSync(join(join(own.stateDir, "events"), "orphan.json"))).toBe(true);
    scheduler.stop();
  });

  test("recovery cannot adopt a replacement installation at the same path", async () => {
    const { bot, enqueueEvent } = makeMessagingBot("slack");
    office("slack", "D1");
    const scheduler = new EventScheduler(
      bindScheduleRecovery(workspace(), readOfficeSchedules),
      observeNotices({ slack: bot }),
    );
    const state = workspace().stateDir;
    renameSync(state, state + "-old");
    const other = office("slack", "D1");
    const path = join(other.stateDir, "events", "now.json");
    await new OfficeEventStore(other.eventFiles()).create("now.json", {
      type: "immediate",
      platform: "slack",
      conversationId: "D1",
      text: "other installation",
    });
    expect(() => scheduler.start()).toThrow(/installation/i);
    expect(enqueueEvent).not.toHaveBeenCalled();
    expect(existsSync(path)).toBe(true);
    scheduler.stop();
  });
  test("fires a one-shot event whose time passed while mikan was not running", async () => {
    const { bot, enqueueEvent } = makeMessagingBot("slack");
    const scheduler = new EventScheduler(
      bindScheduleRecovery(workspace(), readOfficeSchedules),
      observeNotices({ slack: bot }),
    );
    const own = office("slack", "D1");
    mkdirSync(join(own.stateDir, "events"), { recursive: true });
    const path = join(join(own.stateDir, "events"), "past.json");
    writeFileSync(
      path,
      JSON.stringify({
        type: "one-shot",
        platform: "slack",
        conversationId: "D1",
        text: "too late",
        at: new Date(Date.now() - 60_000).toISOString(),
      }),
    );
    scheduler.start();
    await vi.waitFor(() => expect(scheduler.scheduledCount()).toBe(0));
    expect(existsSync(path)).toBe(false);
    expect(enqueueEvent).toHaveBeenCalledWith(
      expect.objectContaining({ text: expect.stringContaining("too late") }),
    );
  });

  test("a one-shot event more than 24.8 days ahead waits for its time", async () => {
    vi.useFakeTimers();
    const { bot, enqueueEvent } = makeMessagingBot("slack");
    const scheduler = new EventScheduler(
      bindScheduleRecovery(workspace(), readOfficeSchedules),
      observeNotices({ slack: bot }),
    );
    scheduler.start();
    const thirtyDays = 30 * 24 * 60 * 60 * 1000;
    await new OfficeEventStore(office("slack", "D1").eventFiles(), scheduler).create(
      "next-month.json",
      {
        type: "one-shot",
        platform: "slack",
        conversationId: "D1",
        text: "next month",
        at: new Date(Date.now() + thirtyDays).toISOString(),
      },
    );

    await vi.advanceTimersByTimeAsync(1_000);
    expect(enqueueEvent).not.toHaveBeenCalled();
    expect(scheduler.scheduledCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(thirtyDays - 2_000);
    expect(enqueueEvent).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(enqueueEvent).toHaveBeenCalledWith(
      expect.objectContaining({ text: expect.stringContaining("next month") }),
    );
    scheduler.stop();
  });

  test.each(["live", "restored"])(
    "a replaced %s registration neither fires nor deletes the replacement",
    async (mode) => {
      vi.useFakeTimers();
      const { bot, enqueueEvent } = makeMessagingBot("slack");
      const scheduler = new EventScheduler(
        bindScheduleRecovery(workspace(), readOfficeSchedules),
        observeNotices({ slack: bot }),
      );
      const own = office("slack", "D1");
      const store = new OfficeEventStore(own.eventFiles(), mode === "live" ? scheduler : undefined);
      const path = join(own.stateDir, "events", "later.json");
      await store.create("later.json", {
        type: "one-shot",
        platform: "slack",
        conversationId: "D1",
        text: "old",
        at: new Date(Date.now() + 1000).toISOString(),
      });
      if (mode === "restored") scheduler.start();
      const replacement = JSON.stringify({
        type: "immediate",
        platform: "slack",
        conversationId: "D1",
        text: "new",
      });
      writeFileSync(path, replacement);
      await vi.advanceTimersByTimeAsync(1100);
      expect(enqueueEvent).not.toHaveBeenCalled();
      expect(readFileSync(path, "utf8")).toBe(replacement);
      scheduler.stop();
    },
  );

  test("stop cancels every pending timer and cron", async () => {
    vi.useFakeTimers();
    const { bot, enqueueEvent } = makeMessagingBot("slack");
    const scheduler = new EventScheduler(
      bindScheduleRecovery(workspace(), readOfficeSchedules),
      observeNotices({ slack: bot }),
    );
    scheduler.start();
    const store = new OfficeEventStore(office("slack", "D1").eventFiles(), scheduler);
    await store.create("later.json", {
      type: "one-shot",
      platform: "slack",
      conversationId: "D1",
      text: "later",
      at: new Date(Date.now() + 60_000).toISOString(),
    });
    await store.create("daily.json", {
      type: "periodic",
      platform: "slack",
      conversationId: "D1",
      text: "standup",
      schedule: "* * * * *",
      timezone: "UTC",
    });
    expect(scheduler.scheduledCount()).toBe(2);
    scheduler.stop();
    await vi.waitFor(() => expect(scheduler.scheduledCount()).toBe(0));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(enqueueEvent).not.toHaveBeenCalled();
  });

  test("deletes a periodic event with an invalid cron schedule", async ({ onTestFinished }) => {
    const warning = vi.spyOn(log, "logWarning").mockImplementation(() => {});
    onTestFinished(() => warning.mockRestore());
    const { bot, enqueueEvent } = makeMessagingBot("slack");
    const scheduler = new EventScheduler(
      bindScheduleRecovery(workspace(), readOfficeSchedules),
      observeNotices({ slack: bot }),
    );
    scheduler.start();
    const store = new OfficeEventStore(office("slack", "C1").eventFiles(), scheduler);
    await store.create("broken.json", {
      type: "periodic",
      platform: "slack",
      conversationId: "C1",
      text: "oops",
      schedule: "not a cron",
      timezone: "UTC",
    });
    await vi.waitFor(() => expect(scheduler.scheduledCount()).toBe(0));
    expect(await store.list()).toEqual([]);
    expect(warning.mock.calls).toEqual([["Rejecting event: invalid cron schedule"]]);
    expect(enqueueEvent).not.toHaveBeenCalled();
    scheduler.stop();
  });

  test("delivers an immediate event as a nonpersonal notice without adopting the payload user", async () => {
    const { bot, enqueueEvent } = makeMessagingBot("slack");
    const scheduler = new EventScheduler(
      bindScheduleRecovery(workspace(), readOfficeSchedules),
      observeNotices({ slack: bot }),
    );
    scheduler.start();
    const store = new OfficeEventStore(office("slack", "C1").eventFiles(), scheduler);
    await store.create("deploy-reminder.json", {
      type: "immediate",
      platform: "slack",
      conversationId: "C1",
      conversationKind: "shared",
      userId: "U123",
      text: "Deploy in 10 minutes",
    });
    expect(enqueueEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        address: { platform: "slack", conversationId: "C1" },
        type: "mention",
        conversationKind: "shared",
        user: "EVENT",
        ts: "event:deploy-reminder",
        text: buildEventPrompt({
          type: "immediate",
          platform: "slack",
          conversationId: "C1",
          conversationKind: "shared",
          text: "Deploy in 10 minutes",
        }),
      }),
    );
    expect(await store.list()).toEqual([]);
    scheduler.stop();
  });

  test("reports queue full and keeps a one-shot until accepted on restart", async () => {
    vi.useFakeTimers();
    const { bot, enqueueEvent } = makeMessagingBot("slack");
    enqueueEvent.mockReturnValue(false);
    const scheduler = new EventScheduler(
      bindScheduleRecovery(workspace(), readOfficeSchedules),
      observeNotices({ slack: bot }),
    );
    scheduler.start();
    const store = new OfficeEventStore(office("slack", "D1").eventFiles(), scheduler);
    await store.create("full.json", {
      type: "one-shot",
      platform: "slack",
      conversationId: "D1",
      text: "dropped",
      at: new Date(Date.now() + 1_000).toISOString(),
    });
    await vi.advanceTimersByTimeAsync(1_500);
    expect(mockReportUserFacingError).toHaveBeenCalledTimes(1);
    expect(mockReportUserFacingError.mock.calls[0]![1].context).toMatchObject({
      failure: "queue_full",
      filename: "full.json",
    });
    expect((await store.list()).map((record) => record.filename)).toEqual(["full.json"]);
    scheduler.stop();
    enqueueEvent.mockReturnValue(true);
    scheduler.start();
    await vi.waitFor(async () => expect(await store.list()).toEqual([]));
    scheduler.stop();
  });

  test("a recovered loop keeps sending events to the creating thread", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-31T03:00:00Z"));
    const { bot, enqueueEvent } = makeMessagingBot("slack");
    const scheduler = new EventScheduler(
      bindScheduleRecovery(workspace(), readOfficeSchedules),
      observeNotices({ slack: bot }),
    );
    const store = new OfficeEventStore(office("slack", "C1").eventFiles());
    await store.create("loop.json", {
      type: "periodic",
      platform: "slack",
      conversationId: "C1",
      thread: "1000.123456",
      text: "check CI",
      schedule: "* * * * *",
      timezone: "UTC",
    });
    scheduler.start();
    await vi.advanceTimersByTimeAsync(121_000);
    scheduler.stop();
    expect(enqueueEvent).toHaveBeenCalledTimes(2);
    for (const [event] of enqueueEvent.mock.calls)
      expect(event).toMatchObject({
        sessionKey: "C1:1000.123456",
        thread_ts: "1000.123456",
        user: "EVENT",
        ts: "event:loop",
      });
  });

  test("keeps periodic events on disk when the queue is full", async () => {
    vi.useFakeTimers();
    const { bot, enqueueEvent } = makeMessagingBot("slack");
    enqueueEvent.mockReturnValue(false);
    const scheduler = new EventScheduler(
      bindScheduleRecovery(workspace(), readOfficeSchedules),
      observeNotices({ slack: bot }),
    );
    scheduler.start();
    const store = new OfficeEventStore(office("slack", "C1").eventFiles(), scheduler);
    await store.create("periodic-full.json", {
      type: "periodic",
      platform: "slack",
      conversationId: "C1",
      text: "recurring",
      schedule: "* * * * *",
      timezone: "UTC",
    });
    await vi.advanceTimersByTimeAsync(61_000);
    expect(mockReportUserFacingError).toHaveBeenCalled();
    expect((await store.list()).map((event) => event.filename)).toEqual(["periodic-full.json"]);
    scheduler.stop();
  });
});

describe("event prompt building", () => {
  test("builds a reminder prompt for one-shot events", () => {
    const prompt = buildEventPrompt({
      type: "one-shot",
      platform: "slack",
      conversationId: "D1",
      conversationKind: "direct",
      text: "drink water",
      at: "2099-01-01T00:00:00Z",
    });
    expect(prompt).toContain("Reminder: drink water");
    expect(prompt).toContain("Do not greet");
  });

  test("builds a recurring-task prompt without a silent-reply marker for periodic events", () => {
    const prompt = buildEventPrompt({
      type: "periodic",
      platform: "slack",
      conversationId: "C1",
      conversationKind: "shared",
      text: "check CI",
      schedule: "0 9 * * *",
      timezone: "UTC",
    });
    expect(prompt).toContain("Task: check CI");
    expect(prompt).not.toContain("[SILENT]");
  });

  test("builds an event prompt for immediate events", () => {
    const prompt = buildEventPrompt({
      type: "immediate",
      platform: "slack",
      conversationId: "C1",
      conversationKind: "shared",
      text: "deploy finished",
    });
    expect(prompt).toContain("Event: deploy finished");
  });
});

test("binding a project cannot quietly consume an existing reminder", async () => {
  const owner = office("slack", "D1");
  await new OfficeEventStore(owner.eventFiles()).create("old.json", {
    type: "immediate",
    platform: "slack",
    conversationId: "D1",
    text: "keep",
  });
  const { bot, enqueueEvent } = makeMessagingBot("slack");
  const scheduler = new EventScheduler(
    bindScheduleRecovery(workspace(), readOfficeSchedules),
    observeNotices({ slack: bot }),
    (a) => a.conversationId === "D1",
  );
  try {
    expect(() => scheduler.start()).toThrow(/reminder/i);
    expect(existsSync(join(owner.stateDir, "events", "old.json"))).toBe(true);
    expect(enqueueEvent).not.toHaveBeenCalled();
  } finally {
    scheduler.stop();
  }
});

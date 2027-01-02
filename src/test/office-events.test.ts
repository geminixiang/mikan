import { bindScheduleRecovery } from "../office/index.js";
import { readOfficeSchedules, scheduleDirectory } from "../office/registered-file.js";
import { officeInstallations } from "../office/installations.js";
import { installSessionStorage } from "../sessions/session-store.js";
import { observeNotices, type NoticeBot } from "./notice-observer.js";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { NativeEvent } from "../adapters/types.js";
import { OfficeEventStore, takeEventRegistration } from "../events/index.js";
import { EventScheduler } from "../events/scheduler.js";
import { createEventTool } from "../harness/tools/event.js";
import { createOfficeAddress } from "../office/index.js";
import type { Office } from "../office/types.js";
import { callableTool } from "./tool-api.js";
import { createWorkspace } from "./workspace-fixture.js";

vi.mock("../observability/index.js", () => ({ reportUserFacingError: vi.fn() }));

let dir: string;
let stateDir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mikan-office-events-"));
  stateDir = join(dir, "state");
  mkdirSync(join(dir, "workspace"), { recursive: true });
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

function workspace() {
  return createWorkspace({ root: join(dir, "workspace"), stateDir });
}

function office(platform: "slack" | "discord", conversationId: string): Office {
  const value = workspace().office(createOfficeAddress(platform, conversationId));
  value.ensure();
  return value;
}

function bot(): { bot: NoticeBot; enqueueEvent: ReturnType<typeof vi.fn> } {
  const enqueueEvent = vi.fn<(event: NativeEvent) => boolean>().mockReturnValue(true);
  return {
    enqueueEvent,
    bot: {
      start: async () => {},
      stop: async () => {},
      postMessage: async () => "1",
      updateMessage: async () => {},
      enqueueEvent,
      conversationKindOf: () => "shared",
      getMessagingInfo: () => ({ name: "slack", formattingGuide: "", channels: [], users: [] }),
    },
  };
}

const future = () => new Date(Date.now() + 3_600_000).toISOString();

describe("OfficeEventStore", () => {
  test("event write receipts do not disclose the host installation path", async () => {
    const store = new OfficeEventStore(office("slack", "C1").eventFiles());
    const payload = {
      type: "immediate" as const,
      platform: "slack",
      conversationId: "C1",
      text: "hello",
    };
    for (const receipt of [
      await store.create("hello.json", payload),
      await store.update("hello.json", payload),
    ]) {
      expect(Object.keys(receipt)).toEqual(["size"]);
      expect(receipt.size).toBeGreaterThan(0);
    }
  });
  test("binding event files after stateDir replacement still reads the original installation", () => {
    const own = office("slack", "C1");
    const records = join(own.stateDir, "events");
    mkdirSync(records, { recursive: true, mode: 0o700 });
    writeFileSync(join(records, "same.json"), "original", { mode: 0o600 });
    renameSync(stateDir, stateDir + ".old");
    mkdirSync(records, { recursive: true, mode: 0o700 });
    writeFileSync(join(records, "same.json"), "replacement", { mode: 0o600 });
    expect(own.eventFiles().read("same.json").content).toBe("original");
  });
  test("a bound schedule store cannot publish into a replacement installation", async () => {
    const own = office("slack", "C1"),
      store = new OfficeEventStore(own.eventFiles());
    const payload = {
      type: "immediate" as const,
      platform: "slack",
      conversationId: "C1",
      text: "first",
    };
    await store.create("first.json", payload);
    renameSync(stateDir, stateDir + ".old");
    mkdirSync(stateDir, { mode: 0o700 });
    await expect(store.create("second.json", payload)).rejects.toThrow();
    expect(existsSync(join(own.stateDir, "events", "second.json"))).toBe(false);
  });
  test.each(["office", "events", "installation"] as const)(
    "a private schedule cannot publish into a replacement %s directory",
    (level) => {
      const ws = workspace();
      const address = createOfficeAddress("slack", "D1");
      const installation = "installation";
      const offices = officeInstallations(ws, installSessionStorage);
      offices.nativeIngress(() => ({
        platform: address.platform,
        conversation: address.conversationId,
        kind: "direct" as const,
        nativeId: "message",
        installation,
      }))({});
      const officeRoot = ws.office(address).stateDir;
      const events = join(officeRoot, "events");
      if (level === "events") mkdirSync(events, { recursive: true, mode: 0o700 });
      const bind = offices.schedulePublications(scheduleDirectory);
      const files = bind(() => ({ office: address, owner: "owner", peer: "owner", installation }))(
        {},
      );
      const root = { office: officeRoot, events, installation: stateDir }[level];
      renameSync(root, root + ".old");
      mkdirSync(root, { mode: 0o700 });
      expect(() => files.publish("work-reminder.json", "private")).toThrow();
      expect(existsSync(join(events, "work-reminder.json"))).toBe(false);
    },
  );
  test("stores events under the office state dir, never in the workspace", async () => {
    const own = office("slack", "C1");
    const store = new OfficeEventStore(own.eventFiles());
    await store.create("reminder.json", {
      type: "one-shot",
      platform: "slack",
      conversationId: "C1",
      text: "ship",
      at: future(),
    });
    expect(existsSync(join(own.stateDir, "events", "reminder.json"))).toBe(true);
    expect(statSync(join(own.stateDir, "events")).mode & 0o777).toBe(0o700);
    expect(existsSync(join(dir, "workspace", "events"))).toBe(false);
    expect((await store.list()).map((event) => event.filename)).toEqual(["reminder.json"]);
  });

  test("legacy notice files remain readable and stay file-backed across an explicit update", async () => {
    const own = office("slack", "C1");
    const eventsDir = join(own.stateDir, "events");
    mkdirSync(eventsDir, { recursive: true, mode: 0o700 });
    const payload = {
      type: "immediate" as const,
      platform: "slack",
      conversationId: "C1",
      text: "legacy",
    };
    const store = new OfficeEventStore(own.eventFiles());
    for (const name of ["keep.json", "edit.json"])
      writeFileSync(join(eventsDir, name), JSON.stringify(payload));
    expect((await store.read("edit.json")).payload.text).toBe("legacy");
    await expect(store.create("edit.json", payload)).rejects.toThrow(/already exists/);
    await store.update("edit.json", { ...payload, thread: "1000.1", text: "registered" });
    expect((await store.read("edit.json")).payload.thread).toBeUndefined();
    expect(existsSync(join(eventsDir, "edit.json"))).toBe(true);
    expect((await store.list()).map((r) => r.payload?.text)).toEqual(["registered", "legacy"]);
    await store.delete("keep.json");
    expect(existsSync(join(eventsDir, "keep.json"))).toBe(false);
    expect((await store.read("edit.json")).payload.text).toBe("registered");
  });

  test("a Discord reply stays a reply on disk and in live scheduling even when edited from a thread", async () => {
    const scheduleRecord = vi.fn();
    const store = new OfficeEventStore(office("discord", "123").eventFiles(), {
      scheduleRecord,
      cancelRecord() {},
    });
    const payload = {
      type: "one-shot" as const,
      at: future(),
      platform: "discord",
      conversationId: "123",
      text: "first",
    };
    await store.create("reply.json", { ...payload, parentMessageId: "456" });
    await store.update("reply.json", { ...payload, thread: "456", text: "second" });
    const expected = { ...payload, parentMessageId: "456", text: "second" };
    expect((await store.read("reply.json")).payload).toEqual(expected);
    expect(scheduleRecord.mock.lastCall?.[0].payload).toEqual(expected);
  });

  test("unsafe destinations neither publish nor get overwritten as top-level events", async () => {
    const own = office("slack", "C1");
    const files = own.eventFiles();
    const store = new OfficeEventStore(files);
    const payload = { ...periodic("C1"), thread: "event-run-123-old" };
    await expect(store.create("bad.json", payload)).rejects.toThrow();
    const content = JSON.stringify(payload);
    files.publish("bad.json", content);
    await expect(store.update("bad.json", periodic("C1"))).rejects.toThrow();
    expect(files.read("bad.json").content).toBe(content);
  });

  test.each([{ platform: "discord" }, { conversationId: "C2" }])(
    "an update cannot adopt a thread from a misplaced record: %j",
    async (foreign) => {
      const files = office("slack", "C1").eventFiles();
      const store = new OfficeEventStore(files);
      const content = JSON.stringify({ ...periodic("C1"), thread: "1000.1", ...foreign });
      files.publish("foreign.json", content);
      await expect(store.update("foreign.json", periodic("C1"))).rejects.toThrow(/current office/);
      expect(files.read("foreign.json").content).toBe(content);
    },
  );

  test("a legacy record without a platform keeps the office's main session on update", async () => {
    const files = office("slack", "C1").eventFiles();
    const store = new OfficeEventStore(files);
    files.publish(
      "legacy.json",
      JSON.stringify({ type: "immediate", conversationId: "C1", text: "old" }),
    );
    await store.update("legacy.json", { ...periodic("C1"), thread: "1000.1" });
    expect((await store.read("legacy.json")).payload).toEqual(periodic("C1"));
  });

  test("the event tool cannot replace a Run schedule record", async () => {
    const own = office("slack", "C1"),
      store = new OfficeEventStore(own.eventFiles());
    const payload = {
      type: "immediate" as const,
      platform: "slack",
      conversationId: "C1",
      text: "registered by Run",
    };
    await store.create("work-0001.json", payload);
    await expect(
      store.update("work-0001.json", { ...payload, text: "replaced by the model" }),
    ).rejects.toThrow();
    expect((await store.read("work-0001.json")).payload.text).toBe("registered by Run");
  });

  test("create refuses to overwrite an existing filename", async () => {
    const store = new OfficeEventStore(office("slack", "C1").eventFiles());
    const payload = {
      type: "immediate" as const,
      platform: "slack",
      conversationId: "C1",
      text: "x",
    };
    const attempts = await Promise.allSettled([
      store.create("dup.json", payload),
      store.create("dup.json", payload),
    ]);
    expect(attempts.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    await expect(store.create("dup.json", payload)).rejects.toThrow(/already exists/);
  });

  test("a failed cancellation leaves the event record intact so deletion can be retried", async () => {
    const store = new OfficeEventStore(office("slack", "C1").eventFiles(), {
      scheduleRecord() {},
      cancelRecord() {
        throw new Error("cancel failed");
      },
    });
    await store.create("retry.json", {
      type: "immediate",
      platform: "slack",
      conversationId: "C1",
      text: "retry",
    });
    await expect(store.delete("retry.json")).rejects.toThrow("cancel failed");
    expect((await store.read("retry.json")).payload.text).toBe("retry");
  });

  test("a stale completion cannot delete a replacement registered under the same alias", async () => {
    let retire: (() => void) | undefined;
    const store = new OfficeEventStore(office("slack", "C1").eventFiles(), {
      scheduleRecord(record) {
        const issued = takeEventRegistration(record);
        retire ??= issued?.file.retire;
      },
      cancelRecord() {},
    });
    const payload = {
      type: "immediate" as const,
      platform: "slack",
      conversationId: "C1",
      text: "first",
    };
    await store.create("same.json", payload);
    await store.update("same.json", { ...payload, text: "second" });
    expect(retire).toBeDefined();
    retire!();
    expect((await store.read("same.json")).payload.text).toBe("second");
  });
  test("one office cannot see or touch another office's events", async () => {
    const a = new OfficeEventStore(office("slack", "C1").eventFiles());
    const b = new OfficeEventStore(office("slack", "C2").eventFiles());
    await a.create("a.json", {
      type: "immediate",
      platform: "slack",
      conversationId: "C1",
      text: "a",
    });
    expect(await b.list()).toEqual([]);
    await expect(b.read("a.json")).rejects.toThrow(/not found/);
    await expect(b.delete("a.json")).rejects.toThrow(/not found/);
    await expect(
      b.update("a.json", { type: "immediate", platform: "slack", conversationId: "C2", text: "b" }),
    ).rejects.toThrow(/not found/);
    expect((await a.list()).map((event) => event.filename)).toEqual(["a.json"]);
  });

  test("rejects payloads addressed to another office", async () => {
    const store = new OfficeEventStore(office("slack", "C1").eventFiles());
    await expect(
      store.create("x.json", {
        type: "immediate",
        platform: "slack",
        conversationId: "C2",
        text: "x",
      }),
    ).rejects.toThrow(/current office/);
    await expect(
      store.create("y.json", {
        type: "immediate",
        platform: "discord",
        conversationId: "C1",
        text: "y",
      }),
    ).rejects.toThrow(/current office/);
  });
});

const periodic = (conversationId: string) => ({
  type: "periodic" as const,
  platform: "slack",
  conversationId,
  text: "standup",
  schedule: "0 9 * * *",
  timezone: "Asia/Taipei",
});

describe("EventScheduler", () => {
  test("loads events of every registered office at start and delivers them", async () => {
    vi.useFakeTimers();
    const { bot: slack, enqueueEvent } = bot();
    const c1 = office("slack", "C1");
    const c2 = office("slack", "C2");
    const at = new Date(Date.now() + 60_000).toISOString();
    await new OfficeEventStore(c1.eventFiles()).create("r.json", {
      type: "one-shot",
      platform: "slack",
      conversationId: "C1",
      conversationKind: "shared",
      text: "one",
      at,
    });
    await new OfficeEventStore(c2.eventFiles()).create("r.json", {
      type: "one-shot",
      platform: "slack",
      conversationId: "C2",
      conversationKind: "shared",
      text: "two",
      at,
    });

    const scheduler = new EventScheduler(
      bindScheduleRecovery(workspace(), readOfficeSchedules),
      observeNotices({ slack }),
    );
    scheduler.start();
    expect(scheduler.scheduledCount()).toBe(2);
    await vi.advanceTimersByTimeAsync(61_000);

    expect(enqueueEvent).toHaveBeenCalledTimes(2);
    const targets = enqueueEvent.mock.calls
      .map(([event]) => (event as NativeEvent).address.conversationId)
      .toSorted();
    expect(targets).toEqual(["C1", "C2"]);
    expect(readdirSync(join(c1.stateDir, "events"))).toEqual([]);
    scheduler.stop();
  });

  test("store mutations schedule, reschedule, and cancel without a filesystem watcher", async () => {
    vi.useFakeTimers();
    const { bot: slack, enqueueEvent } = bot();
    const scheduler = new EventScheduler(
      bindScheduleRecovery(workspace(), readOfficeSchedules),
      observeNotices({ slack }),
    );
    scheduler.start();
    const own = office("slack", "C1");
    const store = new OfficeEventStore(own.eventFiles(), scheduler);

    await store.create("r.json", {
      type: "one-shot",
      platform: "slack",
      conversationId: "C1",
      text: "first",
      at: new Date(Date.now() + 60_000).toISOString(),
    });
    expect(scheduler.scheduledCount()).toBe(1);

    await store.update("r.json", {
      type: "one-shot",
      platform: "slack",
      conversationId: "C1",
      text: "later",
      at: new Date(Date.now() + 120_000).toISOString(),
    });
    await vi.advanceTimersByTimeAsync(61_000);
    expect(enqueueEvent).not.toHaveBeenCalled();

    await expect(store.delete("r.json")).resolves.toBeUndefined();
    expect(scheduler.scheduledCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(enqueueEvent).not.toHaveBeenCalled();
    scheduler.stop();
  });

  test("lists periodic events per office only", async () => {
    const { bot: slack } = bot();
    const scheduler = new EventScheduler(
      bindScheduleRecovery(workspace(), readOfficeSchedules),
      observeNotices({ slack }),
    );
    scheduler.start();
    const c1 = office("slack", "C1");
    const c2 = office("slack", "C2");
    await new OfficeEventStore(c1.eventFiles(), scheduler).create("s.json", periodic("C1"));
    await new OfficeEventStore(c2.eventFiles(), scheduler).create("s.json", periodic("C2"));

    expect(scheduler.periodicEvents(c1.address)).toEqual([
      {
        platform: "slack",
        conversationId: "C1",
        text: "standup",
        schedule: "0 9 * * *",
        nextRun: expect.any(String),
      },
    ]);
    expect(scheduler.periodicEvents(c1.address)[0]?.nextRun).toBeTruthy();
    scheduler.stop();
  });
});

describe("event tool over OfficeEventStore", () => {
  test("agent CRUD is confined to the current office", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1700000000000);
    const own = office("slack", "C1");
    const other = office("slack", "C2");
    await new OfficeEventStore(other.eventFiles()).create("theirs.json", {
      type: "immediate",
      platform: "slack",
      conversationId: "C2",
      text: "theirs",
    });
    const { tool, setEventContext } = createEventTool(new OfficeEventStore(own.eventFiles()));
    setEventContext({
      platform: "slack",
      conversationId: "C1",
      conversationKind: "shared",
      userId: "U1",
    });

    await callableTool(tool).execute("c", {
      type: "immediate",
      text: "mine",
      filenamePrefix: "mine",
    });
    const [listContent] = (await callableTool(tool).execute("l", { action: "list" })).content;
    if (listContent?.type !== "text") throw new Error("event list returned no text content");
    const listed = JSON.parse(listContent.text);
    expect(listed.events.map((event: { filename: string }) => event.filename)).toEqual([
      "mine-1700000000000.json",
    ]);
    await expect(
      callableTool(tool).execute("r", { action: "read", filename: "theirs.json" }),
    ).rejects.toThrow(/not found/);
    await expect(
      callableTool(tool).execute("d", { action: "delete", filename: "theirs.json" }),
    ).rejects.toThrow(/not found/);
    expect(existsSync(join(other.stateDir, "events", "theirs.json"))).toBe(true);
  });
});

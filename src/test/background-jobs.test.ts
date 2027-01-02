import { observeNotices, type NoticeBot } from "./notice-observer.js";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { BackgroundJobs, isJobRunId } from "../events/jobs.js";
import { writeLegacyJob } from "./fixtures/legacy-job-journal.js";
import { bindJobRecovery, createOfficeAddress } from "../office/index.js";
import type { Office } from "../office/types.js";
import type { NativeEvent } from "../adapters/types.js";
import { createWorkspace } from "./workspace-fixture.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mikan-background-jobs-"));
  mkdirSync(join(dir, "workspace"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function office(conversationId = "D1"): Office {
  const value = createWorkspace({
    root: join(dir, "workspace"),
    stateDir: join(dir, "state"),
  }).office(createOfficeAddress("slack", conversationId));
  value.ensure();
  return value;
}

function world(project?: (address: Office["address"]) => boolean) {
  const enqueueEvent = vi.fn<(event: NativeEvent) => boolean>().mockReturnValue(true);
  const bot: NoticeBot = {
    start: async () => {},
    stop: async () => {},
    postMessage: async () => "1",
    updateMessage: async () => {},
    enqueueEvent,
    conversationKindOf: () => "shared",
    getMessagingInfo: () => ({ name: "slack", formattingGuide: "", channels: [], users: [] }),
  };
  const jobs = new BackgroundJobs(
    bindJobRecovery(
      createWorkspace({ root: join(dir, "workspace"), stateDir: join(dir, "state") }),
    ),
    observeNotices({ slack: bot }),
    project,
  );
  return { jobs, enqueueEvent };
}

const records = (own: Office) =>
  JSON.parse(readFileSync(join(own.stateDir, "jobs.json"), "utf8")).jobs as Array<
    Record<string, unknown>
  >;

describe("job notice IDs", () => {
  test("are told apart from message and scheduled-event IDs", () => {
    expect(isJobRunId("job:ab12")).toBe(true);
    expect(isJobRunId("event:reminder")).toBe(false);
    expect(isJobRunId("1700000000.000100")).toBe(false);
  });
});

describe("BackgroundJobs", () => {
  test("the recovery reader returns only the registered journal and revokes it on replacement", () => {
    const own = office();
    writeLegacyJob(own, "first");
    const recover = bindJobRecovery(own.workspace);
    const journals = recover();
    expect(journals).toHaveLength(1);
    const [journal] = journals;
    expect(journal!.address.conversationId).toBe(own.address.conversationId);
    expect(JSON.parse(journal!.content).jobs.map((job: { id: string }) => job.id)).toEqual([
      "first",
    ]);
    expect(journal!.current()).toBe(true);
    writeLegacyJob(own, "second");
    expect(journal!.current()).toBe(false);
    expect(recover()[0]!.current()).toBe(true);
  });
  test("a captured journal loses authority when its office registration disappears", () => {
    const own = office();
    writeLegacyJob(own, "first");
    const [journal] = bindJobRecovery(own.workspace)();
    office("D2");
    expect(journal!.current()).toBe(true);
    const registry = join(own.workspace.stateDir, "office-registry.json");
    renameSync(registry, `${registry}.retired`);
    expect(journal!.current()).toBe(false);
    expect(() => journal!.replace("{}")).toThrow();
    expect(records(own)[0]?.id).toBe("first");
  });
  test("recovery bound before an installation replacement cannot retain the replacement's jobs", () => {
    const original = office();
    const recovery = world();
    renameSync(original.workspace.stateDir, join(dir, "previous-installation"));
    const replacement = office();
    writeLegacyJob(replacement, "replacement");
    expect(() => recovery.jobs.restore()).toThrow(/installation changed/i);
    expect(recovery.enqueueEvent).not.toHaveBeenCalled();
  });
  test("a legacy ended field and guest process files cannot establish an engine exit", async () => {
    const own = office();
    writeLegacyJob(own, "legacy", { at: 1010, exitCode: 37 });
    const guest = join(own.dir, ".jobs", "legacy");
    mkdirSync(guest, { recursive: true });
    for (const file of ["exit", "pid", "stop"]) writeFileSync(join(guest, file), "42");
    const { jobs, enqueueEvent } = world();
    jobs.restore();
    jobs.restore();
    enqueueEvent.mockReturnValueOnce(false);
    await jobs.poll();
    expect(records(own)[0]?.delivered).toBe(false);
    await Promise.all([jobs.poll(), jobs.poll()]);
    expect(enqueueEvent).toHaveBeenCalledTimes(2);
    expect(enqueueEvent.mock.calls[0]![0]).toMatchObject({
      ts: "job:legacy",
      sessionKey: "D1",
      text: expect.stringMatching(/outcome unknown/i),
    });
    expect(enqueueEvent.mock.calls[0]![0].text).not.toMatch(/37|42/);
    expect(records(own)[0]?.delivered).toBe(true);
    const next = world();
    next.jobs.restore();
    await next.jobs.poll();
    expect(next.enqueueEvent).not.toHaveBeenCalled();
  });
  test("a journal replaced between restore and poll cannot deliver or acknowledge its replacement", async () => {
    const own = office();
    writeLegacyJob(own, "first");
    const { jobs, enqueueEvent } = world();
    jobs.restore();
    writeLegacyJob(own, "second");
    await jobs.poll();
    expect(enqueueEvent).not.toHaveBeenCalled();
    expect(records(own)[0]).toMatchObject({ id: "second", delivered: false });
  });
  test("a malformed journal does not stop another registered office from recovering", async () => {
    const bad = office("D2");
    writeLegacyJob(bad, "../invalid");
    writeLegacyJob(office(), "valid");
    const { jobs, enqueueEvent } = world();
    jobs.restore();
    await jobs.poll();
    expect(enqueueEvent).toHaveBeenCalledTimes(1);
    expect(enqueueEvent.mock.calls[0]![0].ts).toBe("job:valid");
  });
  test("a linked host journal never becomes a recovery source", () => {
    const first = office(),
      second = office("D2");
    const path = writeLegacyJob(first, "first");
    const swapped = writeLegacyJob(second, "second");
    rmSync(swapped);
    symlinkSync(path, swapped);
    expect(() => world().jobs.restore()).toThrow();
    expect(records(first)[0]?.delivered).toBe(false);
  });
});

test("changing to a project refuses, not silently loses, outstanding managed job reports", () => {
  const own = office();
  writeLegacyJob(own, "first");
  const { jobs, enqueueEvent } = world((a) => a.conversationId === "D1");
  expect(() => jobs.restore()).toThrow(/job/i);
  expect(records(own)[0]?.delivered).toBe(false);
  expect(enqueueEvent).not.toHaveBeenCalled();
});

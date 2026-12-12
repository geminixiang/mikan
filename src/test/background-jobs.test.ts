import { observeNotices, type NoticeBot } from "./notice-observer.js";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { BackgroundJobs, isJobRunId, jobRunId, type JobContainers } from "../events/jobs.js";
import type { BackgroundJobStart } from "../events/types.js";
import { bindJobRecovery, createOfficeAddress } from "../office/index.js";
import type { Office } from "../office/types.js";
import type { NativeEvent } from "../adapters/types.js";
import { createWorkspace } from "./workspace-fixture.js";

let dir: string;
let now: number;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mikan-background-jobs-"));
  mkdirSync(join(dir, "workspace"));
  now = 1_000_000;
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

function world(options: { limitMs?: number } = {}) {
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
  const released: string[] = [];
  const containers = {
    retain: vi.fn((key: string) => () => void released.push(key)),
    exec: vi.fn(async () => ({ stdout: "" })),
  } satisfies JobContainers;
  const jobs = new BackgroundJobs(
    bindJobRecovery(
      createWorkspace({ root: join(dir, "workspace"), stateDir: join(dir, "state") }),
    ),
    observeNotices({ slack: bot }),
    { containers, limitMs: options.limitMs, now: () => now },
  );
  return { jobs, enqueueEvent, containers, released };
}

function start(own: Office, id: string, overrides: Partial<BackgroundJobStart> = {}) {
  return {
    id,
    command: "npm test",
    label: "tests",
    sessionKey: own.address.conversationId,
    threadTs: undefined,
    userId: "U1",
    conversationKind: "direct" as const,
    guestDir: `/workspace/${own.key}/.jobs/${id}`,
    ...overrides,
  };
}

function jobDir(own: Office, id: string): string {
  const path = join(own.dir, ".jobs", id);
  mkdirSync(path, { recursive: true });
  return path;
}

function finish(own: Office, id: string, exitCode: number, log = "", endedAt = now): void {
  const path = jobDir(own, id);
  writeFileSync(join(path, "log"), log);
  writeFileSync(join(path, "exit"), `${exitCode}\n`);
  utimesSync(join(path, "exit"), endedAt / 1000, endedAt / 1000);
}

const records = (own: Office) =>
  JSON.parse(readFileSync(join(own.stateDir, "jobs.json"), "utf8")).jobs as Array<
    Record<string, unknown>
  >;

describe("job notice IDs", () => {
  test("are told apart from message and scheduled-event IDs", () => {
    expect(jobRunId("ab12")).toBe("job:ab12");
    expect(isJobRunId("job:ab12")).toBe(true);
    expect(isJobRunId("event:reminder")).toBe(false);
    expect(isJobRunId("1700000000.000100")).toBe(false);
  });
});

describe("BackgroundJobs", () => {
  test("the recovery reader returns only the registered journal and revokes it on replacement", () => {
    const own = office();
    const { jobs } = world();
    jobs.register(own, start(own, "first"));
    const recover = bindJobRecovery(own.workspace);
    const journals = recover();
    expect(journals).toHaveLength(1);
    const [journal] = journals;
    expect(journal!.address.conversationId).toBe(own.address.conversationId);
    expect(JSON.parse(journal!.content).jobs.map((job: { id: string }) => job.id)).toEqual([
      "first",
    ]);
    expect(journal!.current()).toBe(true);
    jobs.register(own, start(own, "second"));
    expect(journal!.current()).toBe(false);
    expect(recover()[0]!.current()).toBe(true);
  });
  test("a captured journal loses authority when its office registration disappears", () => {
    const own = office();
    world().jobs.register(own, start(own, "first"));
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
    world().jobs.register(replacement, start(replacement, "replacement"));
    expect(() => recovery.jobs.restore()).toThrow(/installation changed/i);
    expect(recovery.containers.retain).not.toHaveBeenCalled();
  });
  test("keeps its record in the office's state directory, private, and retains the container", () => {
    const own = office();
    const { jobs, containers } = world();
    jobs.register(own, start(own, "a1"));

    const path = join(own.stateDir, "jobs.json");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(records(own)).toEqual([
      expect.objectContaining({ id: "a1", sessionKey: "D1", startedAt: now, delivered: false }),
    ]);
    expect(containers.retain).toHaveBeenCalledExactlyOnceWith(own.key);
  });

  test("a registration repeated with the same ID changes nothing", () => {
    const own = office();
    const { jobs, containers } = world();
    jobs.register(own, start(own, "a1"));
    now += 5000;
    jobs.register(own, start(own, "a1", { command: "other" }));

    expect(records(own)).toEqual([expect.objectContaining({ command: "npm test" })]);
    expect(containers.retain).toHaveBeenCalledTimes(1);
  });

  test("delivers one notice into the owning session when the exit file appears", async () => {
    const own = office("C1");
    const { jobs, enqueueEvent, released } = world();
    jobs.register(
      own,
      start(own, "a1", {
        sessionKey: "C1:100.1",
        threadTs: "100.1",
        conversationKind: "shared",
      }),
    );

    await jobs.poll();
    expect(enqueueEvent).not.toHaveBeenCalled();
    expect(released).toEqual([]);

    finish(own, "a1", 3, "line one\nline two\n", now + 65_000);
    now += 66_000;
    await jobs.poll();
    await jobs.poll();

    expect(enqueueEvent).toHaveBeenCalledTimes(1);
    expect(enqueueEvent.mock.calls[0]![0]).toEqual({
      type: "mention",
      address: own.address,
      conversationKind: "shared",
      user: "JOB",
      ts: "job:a1",
      thread_ts: "100.1",
      sessionKey: "C1:100.1",
      text: [
        "[job a1 exited 3 after 1m 5s] npm test",
        `Its output is in /workspace/${own.key}/.jobs/a1/log; read it with bash.`,
      ].join("\n"),
    });
    expect(records(own)).toEqual([
      expect.objectContaining({ delivered: true, ended: { at: 1_065_000, exitCode: 3 } }),
    ]);
    expect(released).toEqual([own.key]);
  });

  test("a notice the platform does not accept is offered again on the next poll", async () => {
    const own = office();
    const { jobs, enqueueEvent } = world();
    jobs.register(own, start(own, "a1"));
    finish(own, "a1", 0, "ok\n");
    enqueueEvent.mockReturnValueOnce(false);

    await jobs.poll();
    expect(records(own)[0]).toMatchObject({ delivered: false });
    await jobs.poll();
    await jobs.poll();

    expect(enqueueEvent).toHaveBeenCalledTimes(2);
    expect(records(own)[0]).toMatchObject({ delivered: true });
  });

  test("at the limit it kills the job's process group, reports it once, and ignores a late exit file", async () => {
    const own = office();
    const { jobs, enqueueEvent, containers, released } = world({ limitMs: 60_000 });
    jobs.register(own, start(own, "a1"));
    jobDir(own, "a1");

    now += 59_000;
    await jobs.poll();
    expect(containers.exec).not.toHaveBeenCalled();

    now += 1000;
    await jobs.poll();
    expect(containers.exec).toHaveBeenCalledExactlyOnceWith(own.key, [
      "sh",
      "-c",
      'kill -- -"$(cat "$1")"',
      "kill",
      `/workspace/${own.key}/.jobs/a1/pid`,
    ]);
    finish(own, "a1", 143);
    await jobs.poll();

    expect(enqueueEvent).toHaveBeenCalledTimes(1);
    expect(enqueueEvent.mock.calls[0]![0].text).toMatch(
      /^\[job a1 ended without an exit code after 1m 0s: it reached the 1m 0s limit and was killed, or its sandbox stopped\] npm test\nIts output is in \S+\/\.jobs\/a1\/log; read it with bash\.$/,
    );
    expect(released).toEqual([own.key]);
  });

  test("a stop file written from any container stops the job in the conversation's container once", async () => {
    const own = office();
    const { jobs, enqueueEvent, containers } = world();
    jobs.register(own, start(own, "a1"));
    writeFileSync(join(jobDir(own, "a1"), "stop"), "");

    await jobs.poll();
    await jobs.poll();
    expect(containers.exec).toHaveBeenCalledExactlyOnceWith(own.key, [
      "sh",
      "-c",
      'kill -- -"$(cat "$1")"',
      "kill",
      `/workspace/${own.key}/.jobs/a1/pid`,
    ]);
    expect(enqueueEvent).not.toHaveBeenCalled();

    finish(own, "a1", 143);
    await jobs.poll();
    expect(enqueueEvent.mock.calls[0]![0].text).toMatch(/^\[job a1 exited 143 /);
  });

  test("a stop that fails to signal is retried until it succeeds, then not repeated", async () => {
    const own = office();
    const { jobs, enqueueEvent, containers } = world();
    containers.exec.mockRejectedValueOnce(new Error("no pid yet"));
    jobs.register(own, start(own, "a1"));
    writeFileSync(join(jobDir(own, "a1"), "stop"), "");

    await jobs.poll();
    await vi.waitFor(async () => {
      await jobs.poll();
      expect(containers.exec).toHaveBeenCalledTimes(2);
    });
    await jobs.poll();
    expect(containers.exec).toHaveBeenCalledTimes(2);

    finish(own, "a1", 143);
    await jobs.poll();
    expect(enqueueEvent).toHaveBeenCalledTimes(1);
  });

  test("a job that exits before a failed stop is retried is reported without another signal", async () => {
    const own = office();
    const { jobs, enqueueEvent, containers } = world();
    containers.exec.mockRejectedValueOnce(new Error("engine busy"));
    jobs.register(own, start(own, "a1"));
    writeFileSync(join(jobDir(own, "a1"), "stop"), "");

    await jobs.poll();
    expect(containers.exec).toHaveBeenCalledTimes(1);
    finish(own, "a1", 0);
    await jobs.poll();

    expect(containers.exec).toHaveBeenCalledTimes(1);
    expect(enqueueEvent.mock.calls[0]![0].text).toMatch(/^\[job a1 exited 0 /);
  });

  test("a job is still reported when its container cannot be reached at the limit", async () => {
    const own = office();
    const { jobs, enqueueEvent, containers } = world({ limitMs: 1000 });
    containers.exec.mockRejectedValueOnce(new Error("container is not running"));
    jobs.register(own, start(own, "a1"));
    now += 1000;

    await jobs.poll();

    expect(enqueueEvent).toHaveBeenCalledTimes(1);
  });

  test("the production limit is two hours", async () => {
    const own = office();
    const { jobs, enqueueEvent } = world();
    jobs.register(own, start(own, "a1"));
    now += 2 * 60 * 60 * 1000 - 1;
    await jobs.poll();
    expect(enqueueEvent).not.toHaveBeenCalled();
    now += 1;
    await jobs.poll();
    expect(enqueueEvent.mock.calls[0]![0].text).toContain("the 2h 0m limit");
  });

  describe("after a restart", () => {
    test("a guest exit file cannot establish completion after the engine result is lost", async () => {
      const own = office();
      world().jobs.register(own, start(own, "run1"));
      finish(own, "run1", 37);

      const after = world();
      after.jobs.restore();
      await after.jobs.poll();
      expect(after.enqueueEvent).toHaveBeenCalledTimes(1);
      const [notice] = after.enqueueEvent.mock.calls[0]!;
      expect(notice).toMatchObject({ ts: "job:run1", sessionKey: "D1" });
      expect(notice.text).toMatch(/outcome unknown/i);
      expect(notice.text).not.toContain("37");
      expect(after.containers.exec).not.toHaveBeenCalled();

      finish(own, "run1", 0);
      const next = world();
      next.jobs.restore();
      await next.jobs.poll();
      expect(next.enqueueEvent).not.toHaveBeenCalled();
    });

    test("unreadable records are skipped without stopping the others", async () => {
      const own = office();
      const broken = office("D2");
      const before = world();
      before.jobs.register(own, start(own, "a1"));
      mkdirSync(broken.stateDir, { recursive: true });
      writeFileSync(join(broken.stateDir, "jobs.json"), '{"jobs":[{"id":"../x"}]}');
      finish(own, "a1", 0);

      const after = world();
      after.jobs.restore();
      await after.jobs.poll();

      expect(after.enqueueEvent).toHaveBeenCalledTimes(1);
    });
  });

  test("a started job that never ran is forgotten", async () => {
    const own = office();
    const { jobs, enqueueEvent, released } = world({ limitMs: 1000 });
    jobs.register(own, start(own, "a1"));
    jobs.forget(own, "a1");
    now += 5000;
    await jobs.poll();

    expect(records(own)).toEqual([]);
    expect(released).toEqual([own.key]);
    expect(enqueueEvent).not.toHaveBeenCalled();
  });

  test("delivered records are dropped after a week", async () => {
    const own = office();
    const { jobs } = world();
    jobs.register(own, start(own, "old1"));
    finish(own, "old1", 0);
    await jobs.poll();
    now += 7 * 24 * 60 * 60 * 1000 + 1;
    jobs.register(own, start(own, "new1"));

    expect(records(own).map((job) => job.id)).toEqual(["new1"]);
  });

  describe("files the sandbox can replace", () => {
    test("an exit file that is a symbolic link is not read", async () => {
      const own = office();
      const outside = join(dir, "host-file");
      writeFileSync(outside, "0\n");
      const { jobs, enqueueEvent } = world();
      jobs.register(own, start(own, "a1"));
      symlinkSync(outside, join(jobDir(own, "a1"), "exit"));

      await jobs.poll();

      expect(enqueueEvent).not.toHaveBeenCalled();
    });

    test("the log is never read: the notice only names it", async () => {
      const own = office();
      const { jobs, enqueueEvent } = world();
      jobs.register(own, start(own, "a1"));
      finish(own, "a1", 0, "PRINTED BY THE JOB\n");

      await jobs.poll();

      expect(enqueueEvent.mock.calls[0]![0].text).not.toContain("PRINTED BY THE JOB");
    });

    test("a job directory or jobs directory that is a symbolic link is not entered", async () => {
      const own = office();
      const outside = join(dir, "outside");
      mkdirSync(outside);
      writeFileSync(join(outside, "exit"), "0\n");
      writeFileSync(join(outside, "log"), "HOST SECRET\n");
      const { jobs, enqueueEvent } = world();
      jobs.register(own, start(own, "a1"));
      mkdirSync(join(own.dir, ".jobs"));
      symlinkSync(outside, join(own.dir, ".jobs", "a1"));
      await jobs.poll();
      expect(enqueueEvent).not.toHaveBeenCalled();

      const second = office("D2");
      jobs.register(second, start(second, "b2", { sessionKey: "D2" }));
      mkdirSync(join(outside, "b2"));
      writeFileSync(join(outside, "b2", "exit"), "0\n");
      symlinkSync(outside, join(second.dir, ".jobs"));
      await jobs.poll();
      expect(enqueueEvent).not.toHaveBeenCalled();
    });

    test("an exit file that is not a small number, or not a regular file, is not an exit", async () => {
      const own = office();
      const { jobs, enqueueEvent } = world();
      for (const [id, content] of [
        ["a1", "0; rm -rf /\n"],
        ["b2", "256\n"],
        ["c3", "-1\n"],
        ["d4", `${"9".repeat(4096)}\n`],
      ] as const) {
        jobs.register(own, start(own, id));
        writeFileSync(join(jobDir(own, id), "exit"), content);
      }
      jobs.register(own, start(own, "e5"));
      mkdirSync(join(jobDir(own, "e5"), "exit"));

      await jobs.poll();

      expect(enqueueEvent).not.toHaveBeenCalled();
    });
  });
});

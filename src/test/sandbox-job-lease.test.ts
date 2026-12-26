import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, test, vi, onTestFinished } from "vitest";
import { jobLease } from "../sandbox/job-lease.js";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "mikan-job-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, ".jobs", "fixture");
  mkdirSync(dir, { recursive: true });
  const owner = {},
    other = {};
  let active = owner;
  let finish!: (s: { stdout: string }) => void;
  const wait = new Promise<{ stdout: string }>((resolve) => {
    finish = resolve;
  });
  const id = "a".repeat(64);
  const engine = vi.fn(async (args: readonly string[]) => {
    switch (args[0]) {
      case "create":
        return { stdout: id + "\n" };
      case "start":
      case "kill":
      case "rm":
        return { stdout: id };
      case "wait":
        return wait;
      default:
        throw new Error("Unexpected engine call");
    }
  });
  const complete = vi.fn(async (_outcome: { status: string; exitCode?: number }) => {});
  const currentWork = vi.fn(async () => active);
  const opened = jobLease({
    engine,
    createFromProjection: (command) =>
      engine(["create", "--network", "none", "fixture", "sh", "-c", command]),
    work: owner,
    currentWork,
    register: () => ({ complete }),
  });
  return {
    dir,
    currentWork,
    owner,
    id,
    engine,
    complete,
    opened,
    finish,
    foreign: () => {
      active = other;
    },
    restore: () => {
      active = owner;
    },
  };
}
test("guest exit and recycled PID cannot complete or retarget a host launch", async () => {
  const f = fixture();
  const handle = await f.opened.lease.startJob("check inventory");
  writeFileSync(join(f.dir, "exit"), "0");
  writeFileSync(join(f.dir, "pid"), "100");
  await Promise.resolve();
  expect(f.complete).not.toHaveBeenCalled();
  f.foreign();
  await expect(handle.signal("stop")).rejects.toThrow();
  expect(f.engine.mock.calls.filter(([a]) => a[0] === "kill")).toEqual([]);
  f.restore();
  writeFileSync(join(f.dir, "pid"), "200");
  await handle.signal("stop");
  expect(f.engine.mock.calls.filter(([a]) => a[0] === "kill")).toEqual([[["kill", f.id]]]);
  f.finish({ stdout: "137\n" });
  await vi.waitFor(() => expect(f.complete).toHaveBeenCalledOnce());
  expect(f.complete).toHaveBeenCalledWith({ status: "exited", exitCode: 137 });
  await expect(handle.signal("stop")).rejects.toThrow();
});
test("old launch retirement reports unknown and ignores a late engine completion", async () => {
  const f = fixture();
  const handle = await f.opened.lease.startJob("check inventory");
  await f.opened.close();
  f.finish({ stdout: "0\n" });
  await Promise.resolve();
  expect(f.complete.mock.calls).toEqual([[{ status: "unknown" }]]);
  await expect(handle.signal("stop")).rejects.toThrow();
});

function gate() {
  let open!: () => void;
  const ready = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { ready, open };
}
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

test.each(["create", "start"])("close fences pending %s before removal", async (phase) => {
  const f = fixture();
  const entered = gate(),
    release = gate();
  let running = false;
  f.engine.mockImplementation(async ([op]) => {
    if (op === phase) {
      entered.open();
      await release.ready;
    }
    if (op === "start") running = true;
    if (op === "rm") running = false;
    return { stdout: f.id };
  });
  const launch = expect(f.opened.lease.startJob("fixture")).rejects.toThrow();
  await entered.ready;
  let closed = false;
  const closing = Promise.all([f.opened.close(), f.opened.close()]).then(() => {
    closed = true;
  });
  await flush();
  const early = closed;
  release.open();
  await Promise.all([launch, closing]);
  expect({ early, running }).toEqual({ early: false, running: false });
  expect(f.engine.mock.calls.map(([[op]]) => op)).toEqual(
    phase === "create" ? ["create", "rm"] : ["create", "start", "rm"],
  );
  expect(f.complete.mock.calls).toEqual([[{ status: "unknown" }]]);
});

test("finished retires stop but close must surface failed removal and permit retry", async () => {
  const f = fixture();
  let live = true;
  const fail = gate();
  f.engine.mockImplementation(async ([op]) => {
    if (op === "wait") throw Error("Lost wait");
    if (op === "rm") {
      await fail.ready;
      throw Error("Removal refused");
    }
    return { stdout: f.id };
  });
  const job = await f.opened.lease.startJob("fixture");
  await job.finished;
  await expect(job.signal("stop")).rejects.toThrow();
  const first = f.opened.close();
  const second = f.opened.close();
  fail.open();
  const results = await Promise.allSettled([first, second]);
  expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"]);
  expect(f.engine.mock.calls.filter(([[op]]) => op === "rm")).toHaveLength(1);
  f.engine.mockImplementation(async ([op]) => {
    if (op === "rm") live = false;
    return { stdout: f.id };
  });
  await f.opened.close();
  expect(live).toBe(false);
  expect(f.complete.mock.calls).toEqual([[{ status: "unknown" }]]);
});

test("completion can await close without waiting on itself or the engine waiter", async () => {
  const f = fixture();
  const removed = gate();
  let confirmed = false;
  const job = await f.opened.lease.startJob("fixture");
  f.engine.mockImplementation(async ([op]) => {
    if (op === "rm") {
      await removed.ready;
      confirmed = true;
    }
    return { stdout: f.id };
  });
  let observed = false;
  f.complete.mockImplementation(async () => {
    await f.opened.close();
    observed = confirmed;
  });
  const closing = f.opened.close();
  await job.finished;
  await flush();
  removed.open();
  await closing;
  expect(observed).toBe(true);
  expect(f.complete).toHaveBeenCalledOnce();
});

test("a failed automatic cleanup remains tracked after wait fails", async () => {
  const f = fixture();
  f.engine.mockImplementation(async ([op]) => {
    if (op === "wait" || op === "rm") throw Error("Engine unavailable");
    return { stdout: f.id };
  });
  const job = await f.opened.lease.startJob("fixture");
  await job.finished;
  await flush();
  await expect(f.opened.close()).rejects.toThrow("Engine unavailable");
  f.engine.mockResolvedValue({ stdout: f.id });
  await f.opened.close();
  expect(f.engine.mock.calls.filter(([[op]]) => op === "rm")).toHaveLength(3);
  expect(f.complete.mock.calls).toEqual([[{ status: "unknown" }]]);
});

test("a retired launch cannot reject while its known container is still being removed", async () => {
  const f = fixture();
  const started = gate(),
    resume = gate(),
    deleting = gate(),
    removed = gate();
  f.engine.mockImplementation(async ([op]) => {
    if (op === "start") {
      started.open();
      await resume.ready;
    }
    if (op === "rm") {
      deleting.open();
      await removed.ready;
    }
    return { stdout: f.id };
  });
  let returned = false;
  const pending = expect(
    f.opened.lease.startJob("fixture").finally(() => {
      returned = true;
    }),
  ).rejects.toThrow();
  await started.ready;
  const closing = f.opened.close();
  resume.open();
  await deleting.ready;
  await flush();
  const early = returned;
  removed.open();
  await Promise.all([closing, pending]);
  expect(early).toBe(false);
});

test("closing after create does not wait for a second authorization or allow a late start", async () => {
  const f = fixture(),
    entered = gate(),
    release = gate();
  f.currentWork.mockResolvedValueOnce(f.owner).mockImplementationOnce(async () => {
    entered.open();
    await release.ready;
    return f.owner;
  });
  const pending = expect(f.opened.lease.startJob("fixture")).rejects.toThrow();
  await entered.ready;
  await f.opened.close();
  release.open();
  await pending;
  expect(f.engine.mock.calls.map(([[op]]) => op)).toEqual(["create", "rm"]);
});

test("cleanup retries a failed removal after a rejected start without reporting twice", async () => {
  const f = fixture();
  f.engine
    .mockResolvedValueOnce({ stdout: f.id })
    .mockRejectedValueOnce(Error("lost start"))
    .mockRejectedValueOnce(Error("failed removal"))
    .mockResolvedValueOnce({ stdout: f.id });
  await expect(f.opened.lease.startJob("fixture")).rejects.toThrow("failed removal");
  await f.opened.close();
  expect(f.complete.mock.calls).toEqual([[{ status: "unknown" }]]);
  expect(f.engine.mock.calls.map(([[op]]) => op)).toEqual(["create", "start", "rm", "rm"]);
});

test("an outstanding stop cannot delay cleanup or start a replacement", async () => {
  const f = fixture();
  const job = await f.opened.lease.startJob("fixture");
  const entered = gate(),
    release = gate();
  f.engine.mockImplementation(async ([op]) => {
    if (op === "kill") {
      entered.open();
      await release.ready;
    }
    return { stdout: f.id };
  });
  const stop = job.signal("stop");
  await entered.ready;
  await f.opened.close();
  release.open();
  await stop;
  expect(f.engine.mock.calls.slice(-2).map(([args]) => args)).toEqual([
    ["kill", f.id],
    ["rm", "-f", f.id],
  ]);
  await expect(job.signal("stop")).rejects.toThrow();
});

test("a rejected completion still removes the container before close rejects", async () => {
  const f = fixture();
  await f.opened.lease.startJob("fixture");
  f.complete.mockRejectedValueOnce(Error("journal failure"));
  await expect(f.opened.close()).rejects.toThrow("journal failure");
  await f.opened.close();
  expect(f.engine).toHaveBeenLastCalledWith(["rm", "-f", f.id]);
  expect(f.complete).toHaveBeenCalledOnce();
});

test("a failed create during retirement does not remove an unknown container", async () => {
  const f = fixture(),
    entered = gate(),
    release = gate();
  f.engine.mockImplementationOnce(async () => {
    entered.open();
    await release.ready;
    throw Error("lost create");
  });
  const launch = expect(f.opened.lease.startJob("fixture")).rejects.toThrow("lost create");
  await entered.ready;
  const closing = f.opened.close();
  release.open();
  await Promise.all([launch, closing]);
  expect(f.engine).toHaveBeenCalledOnce();
  expect(f.complete.mock.calls).toEqual([[{ status: "unknown" }]]);
});

test("natural exit can close the lease reentrantly without changing the exit outcome", async () => {
  const f = fixture(),
    reported = gate();
  f.complete.mockImplementation(async () => {
    await f.opened.close();
    reported.open();
  });
  const handle = await f.opened.lease.startJob("fixture");
  f.finish({ stdout: "4" });
  await Promise.all([reported.ready, handle.finished]);
  expect(f.engine).toHaveBeenLastCalledWith(["rm", "-f", f.id]);
  expect(f.complete.mock.calls).toEqual([[{ status: "exited", exitCode: 4 }]]);
});

test("close drains every known container even when one removal fails", async () => {
  const f = fixture(),
    held = gate(),
    resume = gate();
  const other = "b".repeat(64);
  let created = 0;
  f.engine.mockImplementation(async ([op, ...args]) => {
    if (op === "create") return { stdout: created++ ? other : f.id };
    if (op === "wait") return new Promise<{ stdout: string }>(() => {});
    if (op === "rm") {
      if (args.at(-1) === f.id) throw Error("first removal failed");
      held.open();
      await resume.ready;
    }
    return { stdout: "" };
  });
  await f.opened.lease.startJob("one");
  await f.opened.lease.startJob("two");
  let returned = false;
  const closing = expect(
    f.opened.close().finally(() => {
      returned = true;
    }),
  ).rejects.toThrow("first removal failed");
  await held.ready;
  await flush();
  const early = returned;
  resume.open();
  await closing;
  expect(early).toBe(false);
  f.engine.mockResolvedValue({ stdout: f.id });
  await f.opened.close();
  expect(f.engine.mock.calls.filter(([[op]]) => op === "rm").map(([args]) => args.at(-1))).toEqual([
    f.id,
    other,
    f.id,
  ]);
  expect(f.complete).toHaveBeenCalledTimes(2);
});

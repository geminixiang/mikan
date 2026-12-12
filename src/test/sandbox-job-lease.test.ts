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
  const opened = jobLease({
    engine,
    createFromProjection: (command) =>
      engine(["create", "--network", "none", "fixture", "sh", "-c", command]),
    work: owner,
    currentWork: async () => active,
    register: () => ({ complete }),
  });
  return {
    dir,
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

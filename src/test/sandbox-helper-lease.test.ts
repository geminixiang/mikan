import { EventEmitter } from "node:events";
import { copyFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { promisify } from "node:util";
import { expect, test, vi } from "vitest";
import { helperMount, instanceTransport } from "../sandbox/helper.js";

const { run, spawn } = vi.hoisted(() => ({ run: vi.fn(), spawn: vi.fn() }));
vi.mock("node:child_process", async (load) => ({
  ...(await load<typeof import("node:child_process")>()),
  execFile: Object.assign(vi.fn(), { [promisify.custom]: run }),
  spawn,
}));

test("releasing a lease stops a helper still waiting for its greeting", async () => {
  const id = "a".repeat(64);
  const meta = {
    Id: id,
    Image: "fixture",
    HostConfig: { Privileged: false, CapDrop: ["ALL"] },
    Mounts: [
      { Type: "bind", Source: helperMount.source, Destination: helperMount.target, RW: false },
    ],
  };
  run
    .mockResolvedValueOnce({ stdout: JSON.stringify(meta) })
    .mockResolvedValueOnce({ stdout: "amd64" })
    .mockImplementationOnce((_engine, args) =>
      copyFile(join(helperMount.source, "pi-env-linux-x64/pi-env"), args[2]),
    );
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(),
  });
  spawn.mockReturnValueOnce(child);
  const lease = new AbortController();
  const events = { log: vi.fn(), data: vi.fn(), end: vi.fn() };
  const opening = instanceTransport(() => "fixture", id, lease.signal)("0".repeat(32), events);
  const rejected = expect(opening).rejects.toThrow("Sandbox helper connection closed");
  await vi.waitFor(() => expect(child.stdin.readableLength).toBeGreaterThan(0));
  lease.abort();
  try {
    expect(child.kill).toHaveBeenCalledOnce();
  } finally {
    child.emit("close");
    await rejected;
  }
  expect(events.end).toHaveBeenCalledOnce();
});

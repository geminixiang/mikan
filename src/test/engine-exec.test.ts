import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { execEngine } from "../sandbox/engine-exec.js";

describe("execEngine", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "mikan-engine-exec-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const engine = (body: string) => {
    const path = join(dir, "engine");
    writeFileSync(path, `#!${process.execPath}\n${body}\n`);
    chmodSync(path, 0o755);
    return path;
  };
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  test("returns the output of a command that finishes", async () => {
    const path = engine(`process.stdout.write(process.argv.slice(2).join(" "));`);
    await expect(execEngine(path, ["ps", "-a"], { timeoutMs: 5000 })).resolves.toMatchObject({
      stdout: "ps -a",
    });
  });

  test("a command that ignores SIGTERM is killed, and the call fails only once it has exited", async () => {
    const pidFile = join(dir, "pid");
    const path = engine(
      `process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);` +
        `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
    );

    await expect(execEngine(path, ["ps"], { timeoutMs: 2000, graceMs: 200 })).rejects.toThrow(
      /ps timed out after 2000 ms/,
    );
    expect(existsSync(pidFile)).toBe(true);
    const pid = Number(readFileSync(pidFile, "utf8"));
    await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 1000 });
  });
});

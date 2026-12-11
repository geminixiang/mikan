import { execFile } from "node:child_process";

const KILL_GRACE_MS = 2000;

interface EngineExecOptions {
  timeoutMs?: number;
  graceMs?: number;
}

export function execEngine(
  file: string,
  args: string[],
  { timeoutMs, graceMs = KILL_GRACE_MS }: EngineExecOptions = {},
): Promise<{ stdout: string }> {
  return new Promise((resolve, reject) => {
    const timers: NodeJS.Timeout[] = [];
    let timedOut: Error | undefined;
    let settled = false;
    const settle = (error: Error | undefined, stdout = "") => {
      if (settled) return;
      settled = true;
      for (const timer of timers) clearTimeout(timer);
      if (error) reject(error);
      else resolve({ stdout });
    };
    const child = execFile(file, args, (error, stdout) =>
      settle(timedOut ?? error ?? undefined, stdout),
    );
    child.once("exit", () => {
      if (timedOut) settle(timedOut);
    });
    if (!timeoutMs) return;
    timers.push(
      setTimeout(() => {
        timedOut = new Error(`${file} ${args[0]} timed out after ${timeoutMs} ms`);
        child.kill("SIGTERM");
        timers.push(
          setTimeout(() => {
            child.kill("SIGKILL");
            timers.push(
              setTimeout(
                () => settle(new Error(`${file} ${args[0]} did not exit after SIGKILL`)),
                graceMs,
              ),
            );
          }, graceMs),
        );
      }, timeoutMs),
    );
  });
}

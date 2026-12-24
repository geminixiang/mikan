import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export async function execSimple(cmd: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await execFileAsync(cmd, args);
    return stdout;
  } catch (err) {
    if (err instanceof Error && "code" in err && typeof err.code === "number") {
      const stderr = "stderr" in err && typeof err.stderr === "string" ? err.stderr : "";
      throw new Error(`${cmd}: ${stderr || `Exit code ${err.code}`}`, { cause: err });
    }
    throw err;
  }
}

export class SandboxError extends Error {
  readonly details: string[];

  constructor(message: string, details?: string[]) {
    super(message);
    this.name = "SandboxError";
    this.details = details ?? [];
  }

  formatForCli(): string[] {
    return [this.message, ...this.details];
  }
}

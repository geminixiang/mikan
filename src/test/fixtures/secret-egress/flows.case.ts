import { mkdtempSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
import { logInfo } from "../../../log.js";
import { desktopFlow } from "./desktop.js";
import type { Seed } from "./oracle.js";
test("exercise private boundaries", async () => {
  const marker = process.env.CANARY_CONTROL!;
  const seeds: Seed[] = [];
  let failure: string | undefined;
  const root = mkdtempSync(join(tmpdir(), "state-"));
  try {
    logInfo(marker);
    process.emitWarning(marker);
    await desktopFlow(root, seeds);
  } catch {
    failure = "missing witness: desktop flow";
  } finally {
    writeSync(3, JSON.stringify({ seeds, failure }));
    rmSync(root, { force: true, recursive: true });
  }
});

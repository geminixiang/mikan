import { lstatSync, rmSync } from "node:fs";
import { join } from "node:path";
import { pinDirectoryNoFollow } from "../file-guards.js";

export const RUN_CREDENTIALS_DIR = "run-credentials";

export function scrubRunCredentials(stateDir: string): void {
  const root = join(stateDir, RUN_CREDENTIALS_DIR);
  if (!lstatSync(root, { throwIfNoEntry: false })) return;
  using pins = new DisposableStack();
  const credentials = pinDirectoryNoFollow(root);
  pins.defer(credentials.close);
  for (const container of credentials.entries()) {
    if (!container.isDirectory()) continue;
    using containerPins = new DisposableStack();
    const runs = pinDirectoryNoFollow(credentials.pathOf(container.name));
    containerPins.defer(runs.close);
    for (const entry of runs.entries()) {
      rmSync(runs.pathOf(entry.name), { recursive: true, force: true });
    }
  }
}

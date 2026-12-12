import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

const RUN_CREDENTIALS_DIR = "run-credentials";

export function scrubRunCredentials(stateDir: string): void {
  const root = join(stateDir, RUN_CREDENTIALS_DIR);
  if (!existsSync(root)) return;
  for (const container of readdirSync(root, { withFileTypes: true })) {
    if (!container.isDirectory()) continue;
    for (const entry of readdirSync(join(root, container.name))) {
      rmSync(join(root, container.name, entry), { recursive: true, force: true });
    }
  }
}

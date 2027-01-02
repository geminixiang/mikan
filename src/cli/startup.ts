import { loadMikanEnv } from "../env-manifest.js";
import { SandboxError } from "../sandbox/utils.js";
import { MissingGlobalSettingsError } from "../settings/index.js";
import { resolveBoot } from "./boot.js";

export function handleStartupError(error: unknown): never {
  if (error instanceof SandboxError) {
    for (const line of error.formatForCli()) {
      console.error(line);
    }
    process.exit(1);
  }
  if (error instanceof MissingGlobalSettingsError) {
    console.error(`Missing global settings: ${error.settingsPath}`);
    console.error("");
    console.error("Run onboarding to create it:");
    console.error(`  mikan onboard`);
    console.error("");
    console.error("Then review the generated settings.json and start mikan again.");
    process.exit(1);
  }
  console.error(error instanceof Error ? `Error: ${error.message}` : String(error));
  process.exit(1);
}

export function startup<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    handleStartupError(error);
  }
}

export const plan = startup(() => {
  const resolved = resolveBoot();
  if (resolved.mode === "run" && resolved.envFile) loadMikanEnv(resolved.envFile);
  return resolved;
});

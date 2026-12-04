import { resolve } from "node:path";
import { repairOfficeLogs } from "../dist/migrations/office-log-repair.js";

const [state, workspace] = process.argv.slice(2);
if (!state || !workspace)
  throw new Error(
    "Usage: node scripts/preview-office-logs.mjs <copied-state-dir> <copied-workspace>",
  );
await repairOfficeLogs({
  stateDir: resolve(state),
  workspaceRoot: resolve(workspace),
  dryRun: true,
  report: console.log,
});

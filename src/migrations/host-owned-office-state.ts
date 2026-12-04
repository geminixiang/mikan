import { lstatSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createWorkspace, listRegisteredOffices } from "../office/index.js";
import { setSlackConversationAutoReply } from "../settings/index.js";
import type { Migration, MigrationContext } from "./types.js";

const MARKERS = [
  { filename: "auto-reply.jev", mode: "jev" },
  { filename: "auto-reply", mode: "on" },
] as const;

function regularMarkers(officeDir: string, report: (line: string) => void) {
  return MARKERS.flatMap((marker) => {
    const path = join(officeDir, marker.filename);
    const stats = lstatSync(path, { throwIfNoEntry: false });
    if (!stats) return [];
    if (!stats.isFile()) {
      report(`  skip ${path}: not a regular file, so it does not turn auto-reply on`);
      return [];
    }
    return [{ path, mode: marker.mode }];
  });
}

export const hostOwnedOfficeStateMigration: Migration = Object.freeze({
  id: "0015-host-owned-office-state",
  summary: "move each Slack conversation's auto-reply mode from marker files into its settings",
  async run(context: MigrationContext): Promise<void> {
    const workspace = createWorkspace({ root: context.workspaceRoot, stateDir: context.stateDir });
    for (const record of listRegisteredOffices(context.stateDir)) {
      if (record.platform !== "slack") continue;
      const office = workspace.office(record);
      const markers = regularMarkers(office.dir, context.report);
      const mode = markers[0]?.mode;
      if (!mode) continue;
      context.report(`  auto-reply ${mode}: ${markers[0]?.path} -> settings of ${office.key}`);
      if (context.dryRun) continue;
      setSlackConversationAutoReply(office, mode);
      for (const marker of markers) rmSync(marker.path);
    }
  },
});

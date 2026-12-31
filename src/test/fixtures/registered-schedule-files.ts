import type { JournalWork } from "../../runtime/types.js";
import type { ScheduleTiming } from "../../events/types.js";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { personalScheduleFiles } from "../../events/index.js";
import { readOfficeSchedules, scheduleDirectory } from "../../office/registered-file.js";
import { officeInstallations } from "../../office/installations.js";
import { installSessionStorage } from "../../sessions/session-store.js";
import { bindScheduleRecovery } from "../../office/index.js";
import { createWorkspace } from "../workspace-fixture.js";
export function registeredScheduleFiles(
  stateDir: string,
  installation = "install-a",
  offices = ["dm-a"],
  read = readOfficeSchedules,
) {
  const root = join(stateDir, "workspace");
  mkdirSync(root, { recursive: true });
  const workspace = createWorkspace({ root, stateDir });
  const snapshots = officeInstallations(workspace, installSessionStorage);
  for (const conversation of offices)
    snapshots.nativeIngress(() => ({
      platform: "slack",
      conversation,
      kind: "direct" as const,
      nativeId: "fixture",
      installation,
    }))({});
  return personalScheduleFiles({
    recover: bindScheduleRecovery(workspace, read),
    bind: snapshots.schedulePublications(scheduleDirectory),
  });
}

export function scheduleFor(work: JournalWork, timing: ScheduleTiming) {
  return work.writeSchedule({
    platform: work.anchor.platform,
    conversationId: work.anchor.privateOfficeId,
    conversationKind: "direct",
    text: timing.text,
    ...("at" in timing
      ? { type: "one-shot", at: timing.at }
      : { type: "periodic", schedule: timing.cron, timezone: timing.timezone }),
  });
}

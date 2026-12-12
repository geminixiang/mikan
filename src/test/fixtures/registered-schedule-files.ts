import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { personalScheduleFiles, officeEventsDir } from "../../events/index.js";
import { readOfficeSchedules } from "../../events/registered-file.js";
import { assertPlatformName, bindScheduleRecovery } from "../../office/index.js";
import { createWorkspace } from "../workspace-fixture.js";
export function registeredScheduleFiles(stateDir: string) {
  const root = join(stateDir, "workspace");
  mkdirSync(root, { recursive: true });
  const workspace = createWorkspace({ root, stateDir });
  return personalScheduleFiles({
    stateDir,
    recover: bindScheduleRecovery(workspace, readOfficeSchedules),
    directory(platform, conversationId) {
      const office = workspace.office({ platform: assertPlatformName(platform), conversationId });
      office.ensure();
      return officeEventsDir(office);
    },
  });
}

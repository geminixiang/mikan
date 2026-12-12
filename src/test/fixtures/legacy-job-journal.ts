import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Office } from "../../office/types.js";

export function writeLegacyJob(
  office: Office,
  id: string,
  ended?: { at: number; exitCode: number },
) {
  mkdirSync(office.stateDir, { recursive: true, mode: 0o700 });
  const path = join(office.stateDir, "jobs.json");
  writeFileSync(
    path,
    JSON.stringify({
      jobs: [
        {
          id,
          command: "npm test",
          label: "tests",
          sessionKey: office.address.conversationId,
          userId: "U1",
          conversationKind: "shared",
          guestDir: `/workspace/.jobs/${id}`,
          startedAt: 1000,
          ended,
          delivered: false,
        },
      ],
    }),
    { mode: 0o600 },
  );
  return path;
}

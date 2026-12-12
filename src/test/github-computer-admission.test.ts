import { expect, test } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorkspace } from "./workspace-fixture.js";
import { withAdmittedProjection } from "./fixtures/admitted-projection.js";
import { verifiedComputerAdmission } from "../runtime/live-receipts.js";
test("only an actively admitted own-DM projection binds a computer; recheck uses the original native peer", async ({
  onTestFinished,
}) => {
  const root = mkdtempSync(join(tmpdir(), "mikan-computer-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const workspace = createWorkspace({ root: join(root, "work"), stateDir: join(root, "state") });
  const address = { platform: "slack" as const, conversationId: "Dfixture" };
  const result = await withAdmittedProjection(
    workspace,
    address,
    async (handle, journal) => {
      const admission = verifiedComputerAdmission(journal, handle);
      expect(admission?.person.user).toBe("peer");
      expect(admission?.office).toBe(address.conversationId);
      expect(await admission?.verify()).toBe(true);
      return { handle, admission, journal };
    },
  );
  expect(verifiedComputerAdmission(result.journal,result.handle)).toBeUndefined();
  expect(await result.admission?.verify()).toBe(true);
});

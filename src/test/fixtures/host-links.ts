import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openHostLinkTokens } from "../../infrastructure/host-link-tokens.js";
const dir = mkdtempSync(join(tmpdir(), "test-host-links-"));
const registry = openHostLinkTokens(dir);
export const issueTestLink = registry.issue;
process.once("exit", () => {
  registry.close();
  rmSync(dir, { recursive: true, force: true });
});

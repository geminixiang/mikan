import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

const tagged = process.env.MIKAN_TEST_OC_V111_CHECKOUT;
test
  .skipIf(!tagged)
  .each([
    "pending",
    "pending-after-restart",
    "forgotten",
    "past-retention",
    "forgotten-past-retention",
    "replaced-past-retention",
    "past-retention-then-forget",
    "past-retention-then-replace",
  ])("real v1.11 consent restart: %s", (scenario) => {
  const probe = new URL("./fixtures/open-connector/consent-restart.mjs", import.meta.url);
  execFileSync(process.execPath, [fileURLToPath(probe), tagged!, scenario], { encoding: "utf8" });
});

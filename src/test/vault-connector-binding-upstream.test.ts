import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

const checkout = process.env.MIKAN_TEST_OPENCONNECTOR_CHECKOUT;
const probe = new URL("./fixtures/open-connector/verify-upstream.mjs", import.meta.url);

test.skipIf(!checkout)(
  "the legacy issuer with unscoped stored accounts stays offline without mutation",
  () => {
    execFileSync(process.execPath, [fileURLToPath(probe), checkout!], { encoding: "utf8" });
  },
);

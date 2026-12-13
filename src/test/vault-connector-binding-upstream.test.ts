import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

const tagged = process.env.MIKAN_TEST_OC_V111_CHECKOUT;
test.skipIf(!tagged)(
  "real v1.11 callback stored during downtime is bound to the original owner or retired after forget",
  () => {
    const probe = new URL("./fixtures/open-connector/consent-restart.mjs", import.meta.url);
    execFileSync(process.execPath, [fileURLToPath(probe), tagged!], { encoding: "utf8" });
  },
);
test.skipIf(!tagged)(
  "public scope permits the reviewed read and denies unrelated and post-mint actions",
  () => {
    const script = new URL("./fixtures/open-connector/verify-public-policy.mjs", import.meta.url);
    execFileSync(process.execPath, [fileURLToPath(script), tagged!], { encoding: "utf8" });
  },
);
const checkout = process.env.MIKAN_TEST_OPENCONNECTOR_CHECKOUT;
const probe = new URL("./fixtures/open-connector/verify-upstream.mjs", import.meta.url);

test.skipIf(!checkout)(
  "the legacy issuer with unscoped stored accounts stays offline without mutation",
  () => {
    execFileSync(process.execPath, [fileURLToPath(probe), checkout!], { encoding: "utf8" });
  },
);

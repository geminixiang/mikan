import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

const clone = process.env.MIKAN_TEST_OC_CATALOG_CLONE;
test.skipIf(!clone)(
  "pinned provider contracts, two upstream actors per family and bounded job protocol",
  () => {
    const script = new URL("./fixtures/open-connector/catalog-tag.mjs", import.meta.url);
    execFileSync("bun", [fileURLToPath(script), clone!], { timeout: 30_000 });
  },
  35_000,
);

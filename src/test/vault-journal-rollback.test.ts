import { randomUUID } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { prepareOpenConnector } from "../vault/connector-binding/transport.js";
import {
  adminToken,
  endpoint,
  fixtureJournalFiles,
  openConnectorFixture,
} from "./fixtures/open-connector/dispatch.js";

test("recover copied historical journals without retiring an unrelated live mint; restored backup can reopen", async ({
  onTestFinished,
}) => {
  const root = mkdtempSync(join(tmpdir(), "mint-rollback-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const backup = join(root, "backup");
  mkdirSync(backup, { mode: 0o700 });
  const original = fixtureJournalFiles(backup);
  const oc = openConnectorFixture();
  const foreign = oc.mint({ name: "other-runtime" });
  const issuerIdentity = "acme";
  for (const [prefix, file] of [
    ["dm", "open-connector-mint-intents.json"],
    ["public", "public-mint-intents.json"],
  ] as const) {
    const name = `mikan-${prefix}:${randomUUID()}`;
    const mint = oc.mint({ name });
    original.writeAtomic(
      file,
      Buffer.from(
        JSON.stringify({
          version: 2,
          issuerIdentity,
          endpoint,
          intents: { [name]: mint.record.id },
        }),
      ),
    );
  }
  for (const stage of ["upgrade", "rollback"]) {
    const dir = join(root, stage);
    mkdirSync(dir, { mode: 0o700 });
    cpSync(backup, dir, { recursive: true });
    const files = fixtureJournalFiles(dir);
    await prepareOpenConnector({
      issuerIdentity,
      endpoint,
      adminToken,
      fetch: oc.fetch,
      journalFiles: files,
      publicJournalFiles: files,
    });
    const live = await (
      await oc.fetch(new URL("/api/runtime-tokens", endpoint), {
        headers: { Authorization: `Bearer ${adminToken}` },
      })
    ).json();
    expect(live).toEqual([expect.objectContaining({ id: foreign.record.id })]);
    for (const file of ["open-connector-mint-intents.json", "public-mint-intents.json"]) {
      expect(JSON.parse(readFileSync(join(dir, file), "utf8")).intents).toEqual({});
      expect(
        Object.keys(JSON.parse(readFileSync(join(backup, file), "utf8")).intents),
      ).toHaveLength(1);
    }
  }
});

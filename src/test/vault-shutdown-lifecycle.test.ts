import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { mintJournal } from "../vault/connector-binding/journal.js";
import { createPersonalVault } from "../vault/personal-vault.js";
import { issueTestLink } from "./fixtures/host-links.js";
import {
  adminToken,
  endpoint,
  fixtureJournalFiles,
  openConnectorFixture,
} from "./fixtures/open-connector/dispatch.js";
import { privateReceiptFixture } from "./fixtures/vault-private-receipt.js";

async function fixture(outcome = "resolves") {
  const stateDir = mkdtempSync(join(tmpdir(), "mikan-vault-"));
  onTestFinished(() => rmSync(stateDir, { recursive: true, force: true }));
  const dm = await privateReceiptFixture(stateDir);
  const { enrollment } = dm;
  const root = join(stateDir, "personal-vault");
  mkdirSync(root, { mode: 0o700 });
  const files = fixtureJournalFiles(root);
  if (outcome === "resolves")
    mintJournal(files, endpoint, endpoint).record(`mikan-dm:${randomUUID()}`, "retired");
  const events: string[] = [];
  const vault = createPersonalVault({
    stateDir,
    endpoint,
    adminToken,
    pageOrigin: "https://mikan.example.com",
    unavailable: enrollment.unavailable,
    fetch: openConnectorFixture().fetch,
  });
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const start = (signal?: AbortSignal) =>
    vault.start(
      {
        installReceipt: enrollment.installReceipt,
        readReceipt: enrollment.readReceipt,
        issueLinkToken: issueTestLink,
        connectNotices: () => ({
          hasRoute: () => false,
          async retry() {
            if (outcome === "rejects") throw Error("notice recovery failed");
          },
          close() {
            events.push("notices closed");
          },
        }),
      },
      signal,
    );
  return { vault, start, dm, events, files };
}

test.each(["resolves", "rejects"])(
  "shutdown drains a pending vault mount that %s without reactivating it",
  async (outcome) => {
    const { vault, start, dm, events, files } = await fixture(outcome);
    const mounting = start();
    const stop = vault.close().then(() => events.push("shutdown complete"));
    await Promise.all([mounting, stop]);
    expect(mintJournal(files, endpoint, endpoint).entries()).toEqual([]);
    expect(events).toEqual(["notices closed", "shutdown complete"]);
    expect(await dm.loginSlash("one", "openai")).toContain("check OpenConnector");
    expect(vault.available()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  },
);

test.each(["mounting", "active"])(
  "stopping intake seals enrollment while the %s vault waits for the drain",
  async (phase) => {
    const { vault, start, dm, events } = await fixture();
    const intake = new AbortController();
    const mounting = start(intake.signal);
    if (phase === "active") await mounting;
    const current = vault.current;
    try {
      intake.abort();
      await mounting;
      expect(vi.getTimerCount()).toBe(0);
      expect(await dm.loginSlash("one", "openai")).toContain("check OpenConnector");
      const page = await vault.enrollmentPage(
        new Request("https://mikan.example.com/enroll/missing"),
      );
      expect(page.body).toBeNull();
      if (phase === "active") expect(vault.require()).toBe(current);
      else expect(vault.current).toBeUndefined();
      expect(events).toEqual([]);
    } finally {
      await vault.close();
    }
    expect(events).toEqual(["notices closed"]);
  },
);

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, onTestFinished } from "vitest";
import { createIdentity } from "../identity/index.js";
import { connectNativeReceipts } from "../adapters/native-receipts.js";
import { personalReceiptRouter } from "../runtime/personal-receipt-router.js";
import { connectOfficeRecords } from "../office/scope.js";
import { startTurnJournal } from "../runtime/turn-journal.js";
test("one native listener takes /login and forget out of ordinary work and replies only on the bound occurrence", async () => {
  const dir = mkdtempSync(join(tmpdir(), "receipt-router-"));
  const journal = startTurnJournal(join(dir, "journal"), connectOfficeRecords);
  onTestFinished(() => {
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const commands: string[] = [],
    sent: string[] = [],
    commits: (() => Promise<void>)[] = [];
  const submit = await connectNativeReceipts(
    async (source) => {
      const identity = createIdentity({
        evidence: source.evidence,
        hostRecords: journal.facts,
        clock: Date.now,
      });
      const router = personalReceiptRouter({
        ...identity,
        source,
        journal,
        queue(c) {
          commits.push(c);
        },
        consume: async (input) => input.text,
      });
      router.installReceipt(async (h) => {
        const r = router.readReceipt(h);
        if (!r) return;
        commands.push(r.command + ":" + r.family);
        return "bound reply";
      });
      await router.start();
    },
    { platform: "slack", installation: "acme", locate: async () => undefined },
  );
  for (const [i, text] of [
    "/login anthropic",
    "/login forget sentry",
    "/login forget sentry extra",
    "ordinary",
  ].entries()) {
    await submit(
      {
        installation: "acme",
        user: "one",
        office: { platform: "slack", conversationId: "dm-one" },
        kind: "direct",
        origin: "own_message",
        peer: "one",
        occurrence: String(i + 1),
      },
      {
        text,
        thread: null,
        materialize: async () => [],
        reply: async (msg) => {
          sent.push(i + ":" + msg);
        },
      },
    );
  }
  expect(commands).toEqual(["enroll:anthropic", "forget:sentry"]);
  expect(commits).toHaveLength(1);
  await commits[0]!();
  expect(sent).toContain("0:bound reply");
  expect(sent).toContain("1:bound reply");
  expect(sent).toContain("3:ordinary");
});

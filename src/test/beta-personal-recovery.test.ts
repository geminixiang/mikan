import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, expect, vi, onTestFinished } from "vitest";
import { connectOfficeRecords } from "../office/scope.js";
import { startTurnJournal } from "../runtime/turn-journal.js";
import { createIdentity } from "../identity/index.js";
import { identityFixture } from "./identity-fixture.js";
import { mountLiveReceipts } from "../runtime/live-receipts.js";

test.each(["claimed", "unknown", "acknowledged", "prepared", "refused"] as const)(
  "beta.5 personal receipt %s: recover only when no external outcome needs verification",
  async (state) => {
    const root = mkdtempSync(join(tmpdir(), "mikan-beta-receipt-"));
    const path = join(root, "journal.sqlite");
    let journal = startTurnJournal(path, connectOfficeRecords);
    onTestFinished(() => {
      journal.close();
      rmSync(root, { recursive: true, force: true });
    });
    const fixture = identityFixture();
    const actor = fixture.interaction({ occurrence: "event" });
    const encodedCause = fixture.identity
      .persistenceFor(fixture.identity.attestDM(actor))
      .encodeCause();
    const w = journal.start(
      {
        platform: "slack",
        privateOfficeId: "D1",
        installation: "T1",
        privatePeerId: "U1",
        ownerUserId: "U1",
        replyThreadId: null,
        occurrenceId: "event",
        encodedCause,
      },
      { text: "synthetic", attachments: state === "unknown" ? [{ name: "a.txt" }] : [] },
    )!;
    const id = w.anchor.workId;
    journal.close();
    const db = new DatabaseSync(path);
    try {
      db.exec(`CREATE TABLE personal_failures(work TEXT PRIMARY KEY,reason TEXT NOT NULL);
 CREATE TABLE personal_effects(work TEXT NOT NULL,task INTEGER NOT NULL,action TEXT NOT NULL,generation TEXT NOT NULL,input TEXT NOT NULL,receipt TEXT UNIQUE NOT NULL,state TEXT NOT NULL,PRIMARY KEY(work,task));`);
      db.prepare("INSERT INTO personal_effects VALUES(?,1,?,?,?,?,?)").run(
        id,
        "old-action",
        "v1",
        "private-input",
        "r1",
        state === "unknown" ? "refused" : state,
      );
      if (state === "unknown")
        db.prepare("INSERT INTO personal_failures VALUES(?,'unknown')").run(id);
    } finally {
      db.close();
    }
    journal = startTurnJournal(path, connectOfficeRecords);
    const identity = createIdentity({
      evidence: fixture.evidence,
      hostRecords: journal.facts,
      clock: Date.now,
    });
    const deliveries: string[] = [];
    const queued: (() => Promise<void>)[] = [];
    const consume = vi.fn(async () => "continued");
    await mountLiveReceipts({
      ...identity,
      journal,
      queue(fn) {
        queued.push(fn);
      },
      consume,
      source: {
        install() {},
        delivery: () => undefined,
        evidence: fixture.evidence,
        recovery: {
          platform: "slack",
          installation: "T1",
          locate: async (office) => ({
            peer: "U1",
            reply: async (
              text: string,
              confirm?: (ref: { channel: string; message: string }) => void,
            ) => {
              deliveries.push(text);
              confirm?.({ channel: office, message: "notice" });
            },
          }),
        },
      },
    });
    expect(queued).toHaveLength(1);
    await queued[0]!();
    const uncertain = state === "claimed" || state === "unknown";
    expect(consume).toHaveBeenCalledTimes(uncertain ? 0 : 1);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]).not.toContain("private-input");
    if (uncertain) expect(deliveries[0]).toContain("Don't repeat");
    else expect(deliveries[0]).toBe("continued");
    journal.close();
    journal = startTurnJournal(path, connectOfficeRecords);
    expect(journal.recover()).toEqual([]);
  },
);

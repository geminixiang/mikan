import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect } from "vitest";
import type { ConnectNativeSource } from "../../adapters/types.js";
import { connectOfficeRecords } from "../../office/scope.js";
import { startTurnJournal } from "../../runtime/turn-journal.js";
import { receiptProbe } from "../native-receipt-probe.js";

export type Boot = (
  connect: ConnectNativeSource,
  record: (office: string, parent: number | null, text: string | undefined) => void,
) => Promise<{ admit(): Promise<unknown>; stop(): Promise<void> }>;

export async function checkPlannedReply(
  dir: string,
  expected: [string, number | null, string],
  lost: boolean,
  boot: Boot,
  draft?: string,
) {
  const attempts: unknown[] = [];
  const record: Parameters<Boot>[1] = (...frame) => {
    attempts.push(frame);
    if (lost) throw new Error("response lost after submission");
  };
  const path = join(dir, "probe.sqlite");
  const parts = () => {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      return db.prepare("SELECT intent, message FROM private_reply_parts").all();
    } finally {
      db.close();
    }
  };
  const probe = receiptProbe(
    dir,
    false,
    {
      planPrivateReply: (_, text) => [text],
      disclosePrivateReply: (text) => text,
    },
    draft,
  );
  const first = await boot(probe.connect, record);
  try {
    await first.admit();
    expect(probe.commits).toHaveLength(1);
    await first.stop();
    expect(attempts).toEqual([]);
    await probe.commits[0]!();
    expect(probe.runs).toEqual([expected[2]]);
    expect(attempts).toEqual([]);
    if (draft) {
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        expect(db.prepare("SELECT message FROM private_previews").all()).toEqual([]);
      } finally {
        db.close();
      }
    }
    expect(parts()).toEqual([{ intent: 0, message: null }]);
  } finally {
    probe.close();
  }
  for (let restart = 1; restart <= 2; restart++) {
    const journal = startTurnJournal(path, connectOfficeRecords);
    try {
      const next = await boot(async (source) => {
        source.install(async () => {
          throw Error("unexpected new input during recovery");
        });
        await journal.connectOutbox(source.recovery).retry();
      }, record);
      try {
        expect(attempts).toEqual([expected]);
        expect(parts()).toEqual(lost ? [{ intent: 1, message: null }] : []);
      } finally {
        await next.stop();
      }
    } finally {
      journal.close();
    }
  }
}

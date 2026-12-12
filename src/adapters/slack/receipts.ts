import { Type, type Static } from "typebox";
import { parseJsonSchemaValue } from "../../file-guards.js";
import type { OwnedFileAppend, OwnedFileRead, OwnedFileWrite } from "../../infrastructure/types.js";
import * as log from "../../log.js";
import { errorMessage } from "../../unknown-values.js";
import type { SlackReceiptClaim, SlackReceiptDecision, SlackReceiptFacts } from "./types.js";

const RECEIPTS_DIRNAME = "slack-receipts";
const SLACK_ID = /^[A-Z0-9]+$/;
type JournalFiles = OwnedFileRead & OwnedFileWrite & OwnedFileAppend;
export const slackReceiptPolicy = [
  {
    ref: [RECEIPTS_DIRNAME, "*", "*"].join("/"),
    modes: ["read", "append", "writeAtomic"],
    maxBytes: 64 * 1024 * 1024,
  },
] as const;

export function bindSlackReceiptJournal(files: JournalFiles) {
  let bound: string | undefined;
  return Object.freeze({
    open(installation: string, channel: string, now: number): SlackReceipts {
      if (!SLACK_ID.test(installation) || !SLACK_ID.test(channel))
        throw new Error("Invalid Slack receipt journal");
      bound ??= installation;
      if (bound !== installation)
        throw new Error("Receipt journal is bound to another installation");
      return SlackReceipts.open(
        files,
        [RECEIPTS_DIRNAME, installation, `${channel}.jsonl`].join("/"),
        now,
      );
    },
  });
}
const RETENTION_SECONDS = 7 * 24 * 60 * 60;
const PRUNE_EVERY_CLAIMS = 1000;

const ReceiptLineSchema = Type.Object({
  id: Type.String(),
  ts: Type.Optional(Type.String()),
  thread: Type.Optional(Type.String()),
  decision: Type.Optional(
    Type.Union([Type.Literal("run"), Type.Literal("stop"), Type.Literal("record")]),
  ),
  session: Type.Optional(Type.String()),
  done: Type.Optional(Type.Boolean()),
});

type ReceiptLine = Static<typeof ReceiptLineSchema>;
type Receipt = ReceiptLine & { ts: string };

export class SlackReceipts {
  private readonly receipts = new Map<string, Receipt>();
  private readonly unfinished = new Set<string>();
  private claims = 0;

  private constructor(
    private readonly files: JournalFiles,
    private readonly ref: string,
  ) {}

  static open(files: JournalFiles, ref: string, now: number): SlackReceipts {
    const receipts = new SlackReceipts(files, ref);
    receipts.load();
    receipts.prune(now);
    for (const receipt of receipts.receipts.values()) {
      if (!receipt.done && receipt.decision !== "stop") receipts.unfinished.add(receipt.id);
    }
    return receipts;
  }

  claim(facts: SlackReceiptFacts, now: number): SlackReceiptClaim | undefined {
    if (this.receipts.has(facts.id)) {
      return this.unfinished.delete(facts.id) ? "resumed" : undefined;
    }
    this.write({ id: facts.id, ts: facts.ts, thread: facts.thread });
    this.claims += 1;
    if (this.claims % PRUNE_EVERY_CLAIMS === 0) this.prune(now);
    return "new";
  }

  decide(id: string, decision: SlackReceiptDecision, session: string): void {
    this.write({ id, decision, session });
  }

  finish(id: string, decision?: SlackReceiptDecision): void {
    this.write({ id, decision, done: true });
  }

  decisionOf(id: string): SlackReceiptDecision | undefined {
    return this.receipts.get(id)?.decision;
  }

  resumeFrom(since: number): string | undefined {
    let oldestUnfinished: string | undefined;
    let newest: string | undefined;
    for (const { id, ts } of this.receipts.values()) {
      if (newest === undefined || Number(ts) > Number(newest)) newest = ts;
      if (!this.unfinished.has(id) || Number(ts) < since) continue;
      if (oldestUnfinished === undefined || Number(ts) < Number(oldestUnfinished)) {
        oldestUnfinished = ts;
      }
    }
    return oldestUnfinished ?? newest;
  }

  threadsSince(since: number): string[] {
    const threads = new Set<string>();
    for (const receipt of this.receipts.values()) {
      if (Number(receipt.ts) < since) continue;
      const thread = receipt.thread ?? (receipt.decision === "run" ? receipt.ts : undefined);
      if (thread) threads.add(thread);
    }
    return [...threads];
  }

  private write(line: ReceiptLine): void {
    if (!this.merge(line)) return;
    this.files.append(this.ref, Buffer.from(`${JSON.stringify(line)}\n`));
  }

  private merge(line: ReceiptLine): boolean {
    const known = this.receipts.get(line.id);
    const ts = line.ts ?? known?.ts;
    if (ts === undefined) return false;
    this.receipts.set(line.id, {
      id: line.id,
      ts,
      thread: line.thread ?? known?.thread,
      decision: line.decision ?? known?.decision,
      session: line.session ?? known?.session,
      done: line.done ?? known?.done,
    });
    return true;
  }

  private load(): void {
    const bytes = this.files.read(this.ref);
    if (bytes === undefined) return;
    const raw = Buffer.from(bytes).toString("utf8");
    for (const [index, text] of raw.split("\n").entries()) {
      if (!text.trim()) continue;
      try {
        this.merge(parseJsonSchemaValue(text, ReceiptLineSchema, (detail) => detail));
      } catch (error) {
        log.logWarning(
          `Skipping malformed receipt at ${this.ref}:${index + 1}`,
          errorMessage(error),
        );
      }
    }
  }

  private prune(now: number): void {
    const oldest = now / 1000 - RETENTION_SECONDS;
    const newest = this.resumeNewest();
    let dropped = 0;
    for (const receipt of this.receipts.values()) {
      if (Number(receipt.ts) >= oldest || receipt.ts === newest) continue;
      this.receipts.delete(receipt.id);
      this.unfinished.delete(receipt.id);
      dropped += 1;
    }
    if (dropped === 0) return;
    this.files.writeAtomic(
      this.ref,
      Buffer.from(
        [...this.receipts.values()].map((receipt) => `${JSON.stringify(receipt)}\n`).join(""),
      ),
    );
  }

  private resumeNewest(): string | undefined {
    let newest: string | undefined;
    for (const { ts } of this.receipts.values()) {
      if (newest === undefined || Number(ts) > Number(newest)) newest = ts;
    }
    return newest;
  }
}

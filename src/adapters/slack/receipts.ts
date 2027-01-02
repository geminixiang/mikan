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
  private needsSeparator = false;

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
    this.claims += 1;
    if (this.claims % PRUNE_EVERY_CLAIMS === 0) this.prune(now);
    this.write({ id: facts.id, ts: facts.ts, thread: facts.thread });
    return "new";
  }

  releaseBeforeAdmission(id: string): void {
    const receipt = this.receipts.get(id);
    if (receipt && !receipt.done && receipt.decision !== "stop") this.unfinished.add(id);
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
    const { oldestUnfinished, newest } = this.bounds(since);
    return oldestUnfinished ?? newest;
  }

  private bounds(since?: number) {
    let oldestUnfinished: string | undefined;
    let newest: string | undefined;
    for (const { id, ts } of this.receipts.values()) {
      if (newest === undefined || Number(ts) > Number(newest)) newest = ts;
      if (since === undefined || !this.unfinished.has(id) || Number(ts) < since) continue;
      if (oldestUnfinished === undefined || Number(ts) < Number(oldestUnfinished)) {
        oldestUnfinished = ts;
      }
    }
    return { oldestUnfinished, newest };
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
    if (line.ts === undefined && !this.receipts.has(line.id)) return;
    const bytes = Buffer.from(`${this.needsSeparator ? "\n" : ""}${JSON.stringify(line)}\n`);
    this.needsSeparator = true;
    this.files.append(this.ref, bytes);
    this.needsSeparator = false;
    this.merge(line);
  }

  private merge(line: ReceiptLine): void {
    const known = this.receipts.get(line.id);
    const ts = line.ts ?? known?.ts;
    if (ts === undefined) return;
    this.receipts.set(line.id, {
      id: line.id,
      ts,
      thread: line.thread ?? known?.thread,
      decision: line.decision ?? known?.decision,
      session: line.session ?? known?.session,
      done: line.done ?? known?.done,
    });
  }

  private load(): void {
    const bytes = this.files.read(this.ref);
    if (bytes === undefined) return;
    const raw = Buffer.from(bytes).toString("utf8");
    this.needsSeparator = raw.length > 0 && !raw.endsWith("\n");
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
    const { newest } = this.bounds();
    const dropped: string[] = [];
    const kept: Receipt[] = [];
    for (const receipt of this.receipts.values()) {
      if (Number(receipt.ts) >= oldest || receipt.ts === newest) kept.push(receipt);
      else dropped.push(receipt.id);
    }
    if (!dropped.length) return;
    this.files.writeAtomic(
      this.ref,
      Buffer.from(kept.map((receipt) => `${JSON.stringify(receipt)}\n`).join("")),
    );
    this.needsSeparator = false;
    for (const id of dropped) {
      this.receipts.delete(id);
      this.unfinished.delete(id);
    }
  }
}

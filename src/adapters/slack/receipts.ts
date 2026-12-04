import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { Type, type Static } from "typebox";
import {
  atomicWritePrivateFile,
  ensurePrivateDirExists,
  parseJsonSchemaValue,
  readTextFileIfExists,
} from "../../file-guards.js";
import * as log from "../../log.js";
import { errorMessage } from "../../unknown-values.js";
import type { SlackReceiptClaim, SlackReceiptDecision, SlackReceiptFacts } from "./types.js";

const RECEIPTS_FILENAME = "receipts.jsonl";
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
  private readonly path: string;
  private claims = 0;

  private constructor(private readonly stateDir: string) {
    this.path = join(stateDir, RECEIPTS_FILENAME);
  }

  static open(stateDir: string, now: number): SlackReceipts {
    const receipts = new SlackReceipts(stateDir);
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
    ensurePrivateDirExists(this.stateDir);
    appendFileSync(this.path, `${JSON.stringify(line)}\n`, { mode: 0o600 });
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
    const raw = readTextFileIfExists(this.path);
    if (raw === undefined) return;
    for (const [index, text] of raw.split("\n").entries()) {
      if (!text.trim()) continue;
      try {
        this.merge(parseJsonSchemaValue(text, ReceiptLineSchema, (detail) => detail));
      } catch (error) {
        log.logWarning(
          `Skipping malformed receipt at ${this.path}:${index + 1}`,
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
    atomicWritePrivateFile(
      this.path,
      [...this.receipts.values()].map((receipt) => `${JSON.stringify(receipt)}\n`).join(""),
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

import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { bindSlackReceiptJournal, slackReceiptPolicy } from "../adapters/slack/receipts.js";
import { bindOwnedFiles } from "../infrastructure/owned-files.js";

const DAY = 86_400;
const NOW = 2_000_000_000;
const nowMs = NOW * 1000;
const ts = (secondsAgo: number) => `${NOW - secondsAgo}.000100`;
const id = (secondsAgo: number) => `slack:C0123456789:${ts(secondsAgo)}`;

let dir: string;
let pin: ReturnType<typeof bindOwnedFiles>;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "mikan-receipts-")));
  pin = bindOwnedFiles(dir, slackReceiptPolicy, { readableByOthers: true });
});
afterEach(() => {
  pin.close();
  rmSync(dir, { recursive: true, force: true });
});

const journalPath = (installation = "T1", channel = "C0123456789") =>
  join(dir, "slack-receipts", installation, `${channel}.jsonl`);
const open = () => bindSlackReceiptJournal(pin.files).open("T1", "C0123456789", nowMs);

test("the first sighting of an occurrence is claimed and every later one is refused", () => {
  const receipts = open();

  expect(receipts.claim({ id: id(10), ts: ts(10) }, nowMs)).toBe("new");
  expect(receipts.claim({ id: id(10), ts: ts(10) }, nowMs)).toBeUndefined();
  expect(receipts.claim({ id: id(5), ts: ts(5) }, nowMs)).toBe("new");
});

test("a finished occurrence stays refused after a restart", () => {
  const first = open();
  first.claim({ id: id(10), ts: ts(10) }, nowMs);
  first.decide(id(10), "run", "C0123456789");
  first.finish(id(10));

  const second = open();

  expect(second.claim({ id: id(10), ts: ts(10) }, nowMs)).toBeUndefined();
  expect(second.resumeFrom(NOW - 3600)).toBe(ts(10));
});

test("an occurrence an earlier process left unfinished is resumed once, with its decision", () => {
  const first = open();
  first.claim({ id: id(600), ts: ts(600) }, nowMs);
  first.decide(id(600), "run", "C0123456789");
  first.claim({ id: id(300), ts: ts(300) }, nowMs);
  first.claim({ id: id(100), ts: ts(100) }, nowMs);
  first.finish(id(100), "record");

  const second = open();

  expect(second.resumeFrom(NOW - 3600)).toBe(ts(600));
  expect(second.resumeFrom(NOW - 400)).toBe(ts(300));
  expect(second.decisionOf(id(600))).toBe("run");
  expect(second.claim({ id: id(600), ts: ts(600) }, nowMs)).toBe("resumed");
  expect(second.claim({ id: id(600), ts: ts(600) }, nowMs)).toBeUndefined();
  expect(second.claim({ id: id(300), ts: ts(300) }, nowMs)).toBe("resumed");
  expect(second.resumeFrom(NOW - 3600)).toBe(ts(100));
});

test("a stop an earlier process left unfinished is never resumed", () => {
  const first = open();
  first.claim({ id: id(60), ts: ts(60) }, nowMs);
  first.decide(id(60), "stop", "C0123456789");

  const second = open();

  expect(second.claim({ id: id(60), ts: ts(60) }, nowMs)).toBeUndefined();
  expect(second.resumeFrom(NOW - 3600)).toBe(ts(60));
});

test("recent threads are the ones replied in and the top-level messages mikan ran for", () => {
  const receipts = open();
  receipts.claim({ id: id(500), ts: ts(500), thread: ts(900) }, nowMs);
  receipts.claim({ id: id(400), ts: ts(400) }, nowMs);
  receipts.decide(id(400), "run", "C0123456789");
  receipts.claim({ id: id(300), ts: ts(300) }, nowMs);
  receipts.finish(id(300), "record");
  receipts.claim({ id: id(2 * DAY), ts: ts(2 * DAY), thread: ts(3 * DAY) }, nowMs);

  expect(receipts.threadsSince(NOW - DAY).toSorted()).toEqual([ts(900), ts(400)].toSorted());
});

test("receipts older than a week are dropped on open, except the newest", () => {
  const first = open();
  first.claim({ id: id(9 * DAY), ts: ts(9 * DAY) }, nowMs);
  first.finish(id(9 * DAY), "record");
  first.claim({ id: id(8 * DAY), ts: ts(8 * DAY) }, nowMs);
  first.finish(id(8 * DAY), "record");

  const second = open();

  expect(second.resumeFrom(NOW - 3600)).toBe(ts(8 * DAY));
  expect(second.claim({ id: id(9 * DAY), ts: ts(9 * DAY) }, nowMs)).toBe("new");
  const kept = readFileSync(journalPath(), "utf-8");
  expect(kept).toContain(ts(8 * DAY));
});

test("the record is private to the host and survives a damaged line", () => {
  const first = open();
  first.claim({ id: id(10), ts: ts(10) }, nowMs);
  const path = journalPath();
  expect(statSync(path).mode & 0o777).toBe(0o600);
  writeFileSync(path, `${readFileSync(path, "utf-8")}{"id":\n`);

  const second = open();

  expect(second.claim({ id: id(10), ts: ts(10) }, nowMs)).toBe("resumed");
  expect(second.resumeFrom(NOW - 3600)).toBe(ts(10));
});

test("an office without receipts has nowhere to resume from", () => {
  expect(open().resumeFrom(NOW - 3600)).toBeUndefined();
});

test("one journal serves only the installation it first opened", () => {
  const journal = bindSlackReceiptJournal(pin.files);
  journal.open("T1", "C0123456789", nowMs).claim({ id: id(10), ts: ts(10) }, nowMs);
  expect(() => journal.open("T2", "C0123456789", nowMs)).toThrow();
});

test.each(["..", "../T2", "C1/x", ""])("a channel %j cannot select another journal", (channel) => {
  expect(() => bindSlackReceiptJournal(pin.files).open("T1", channel, nowMs)).toThrow();
});

test("a symlinked installation directory does not reach another installation's receipts", () => {
  bindSlackReceiptJournal(pin.files)
    .open("T2", "C0123456789", nowMs)
    .claim({ id: id(10), ts: ts(10) }, nowMs);
  const before = readFileSync(journalPath("T2"), "utf8");
  symlinkSync(join(dir, "slack-receipts", "T2"), join(dir, "slack-receipts", "T1"));
  expect(() => open()).toThrow();
  expect(readFileSync(journalPath("T2"), "utf8")).toBe(before);
});

test("an installation directory writable by others is refused", () => {
  open().claim({ id: id(10), ts: ts(10) }, nowMs);
  chmodSync(join(dir, "slack-receipts", "T1"), 0o777);
  expect(() => open()).toThrow();
});

test("failed appends do not consume a claim or publish its decision", () => {
  let full = true;
  const receipts = bindSlackReceiptJournal({
    ...pin.files,
    append(ref, bytes) {
      if (full) throw Error("full");
      pin.files.append(ref, bytes);
    },
  }).open("T1", "C0123456789", nowMs);
  const claim = () => receipts.claim({ id: id(10), ts: ts(10) }, nowMs);
  expect(claim).toThrow("full");
  expect(receipts.resumeFrom(0)).toBeUndefined();
  full = false;
  expect(claim()).toBe("new");
  full = true;
  expect(() => receipts.decide(id(10), "stop", "C0123456789")).toThrow("full");
  expect(receipts.decisionOf(id(10))).toBeUndefined();
  expect(open().decisionOf(id(10))).toBeUndefined();
});

test("failed compaction keeps earlier receipts and leaves the next claim available", () => {
  const receipts = bindSlackReceiptJournal({
    ...pin.files,
    append() {},
    writeAtomic() {
      throw Error("full");
    },
  }).open("T1", "C0123456789", nowMs);
  for (let n = 1; n < 1000; n++) receipts.claim({ id: id(n), ts: ts(n) }, nowMs);
  receipts.finish(id(100), "record");
  const claim = () => receipts.claim({ id: id(0), ts: ts(0) }, nowMs + 8 * DAY * 1000);
  expect(claim).toThrow("full");
  expect(receipts.decisionOf(id(100))).toBe("record");
  expect(claim()).toBe("new");
});

test.each([true, false])(
  "a torn line cannot swallow the next stop decision (restart: %s)",
  (restart) => {
    let torn = false;
    const first = bindSlackReceiptJournal({
      ...pin.files,
      append(ref, bytes) {
        if (!torn) return pin.files.append(ref, bytes);
        pin.files.append(ref, bytes.subarray(0, 5));
        throw Error("partial");
      },
    }).open("T1", "C0123456789", nowMs);
    const facts = { id: id(10), ts: ts(10) };
    first.claim(facts, nowMs);
    torn = true;
    expect(() => first.claim({ id: id(20), ts: ts(20) }, nowMs)).toThrow("partial");
    torn = false;
    const next = restart ? open() : first;
    if (restart) expect(next.claim(facts, nowMs)).toBe("resumed");
    next.decide(facts.id, "stop", "C0123456789");
    expect(open().claim(facts, nowMs)).toBeUndefined();
  },
);

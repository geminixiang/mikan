import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { SlackReceipts } from "../adapters/slack/receipts.js";

const DAY = 86_400;
const NOW = 2_000_000_000;
const nowMs = NOW * 1000;
const ts = (secondsAgo: number) => `${NOW - secondsAgo}.000100`;
const id = (secondsAgo: number) => `slack:C0123456789:${ts(secondsAgo)}`;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mikan-receipts-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const open = () => SlackReceipts.open(join(dir, "office"), nowMs);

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
  const kept = readFileSync(join(dir, "office", "receipts.jsonl"), "utf-8");
  expect(kept).toContain(ts(8 * DAY));
});

test("the record is private to the host and survives a damaged line", () => {
  const first = open();
  first.claim({ id: id(10), ts: ts(10) }, nowMs);
  const path = join(dir, "office", "receipts.jsonl");
  expect(statSync(path).mode & 0o777).toBe(0o600);
  writeFileSync(path, `${readFileSync(path, "utf-8")}{"id":\n`);

  const second = open();

  expect(second.claim({ id: id(10), ts: ts(10) }, nowMs)).toBe("resumed");
  expect(second.resumeFrom(NOW - 3600)).toBe(ts(10));
});

test("an office without receipts has nowhere to resume from", () => {
  expect(open().resumeFrom(NOW - 3600)).toBeUndefined();
});

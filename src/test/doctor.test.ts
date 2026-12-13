import { readdirSync, chmodSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { expect, test, onTestFinished } from "vitest";
import { doctor } from "../cli/doctor.js";
function root() {
  const dir = mkdtempSync(join(tmpdir(), "doctor-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return { dir };
}
test("doctor leaves a checkpointed WAL journal directory unchanged", () => {
  const { dir } = root();
  const file = join(dir, "run-journal.sqlite");
  const db = new DatabaseSync(file);
  db.exec(
    "PRAGMA journal_mode=WAL; CREATE TABLE blocked_computers(platform,conversation,purpose); INSERT INTO blocked_computers VALUES('slack','fixture','desktop')",
  );
  db.close();
  chmodSync(file, 0o600);
  const before = readdirSync(dir);
  expect(before).toEqual(["run-journal.sqlite"]);
  expect(doctor(dir)).toContain("fixture");
  expect(readdirSync(dir)).toEqual(before);
});
test("doctor includes a committed live WAL row without modifying the source directory", () => {
  const { dir } = root();
  const file = join(dir, "run-journal.sqlite");
  const db = new DatabaseSync(file);
  try {
    chmodSync(file, 0o600);
    db.exec(
      "PRAGMA journal_mode=WAL;CREATE TABLE blocked_computers(platform,conversation,purpose);PRAGMA wal_checkpoint(TRUNCATE);INSERT INTO blocked_computers VALUES('slack','wal-only','desktop')",
    );
    const before = readdirSync(dir);
    expect(before).toContain("run-journal.sqlite-wal");
    expect(doctor(dir)).toContain("wal-only");
    expect(readdirSync(dir)).toEqual(before);
  } finally {
    db.close();
  }
});
test("doctor reports local status without requiring personal accounts", () => {
  const { dir } = root();
  expect(doctor(dir)).toMatch(/^Blocked offices:/);
  expect(readdirSync(dir)).toEqual([]);
});

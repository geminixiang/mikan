import { readdirSync, chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { expect, test, onTestFinished } from "vitest";
import { doctor, issuerRefusal, issuerReadinessRecorder } from "../cli/doctor.js";
function root() {
  const dir = mkdtempSync(join(tmpdir(), "doctor-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return {
    dir,
    record: issuerReadinessRecorder((data) =>
      writeFileSync(join(dir, "issuer-readiness.json"), data, { mode: 0o600 }),
    ),
  };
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
test.each([
  ["Missing launcher observation pipe", "launcher observation"],
  ["Issuer store changed", "private pin"],
  ["OpenConnector token inventory failed", "could not read"],
  [
    "OpenConnector startup requires zero stored runtime tokens to verify independent authentication",
    "inventory",
  ],
  ["OpenConnector runtime authentication is not enforced", "authentication"],
  ["OpenConnector has unknown stored connections", "unattributed"],
])("operator gets one actionable line for %s", (error, reason) => {
  const { dir, record } = root();
  const { message } = record(issuerRefusal(Error(error)));
  expect(message.toLowerCase()).toContain(reason);
  expect(message).toMatch(/Personal features stay off.*docs\/testing\/[^ ]+\.md/);
  expect(message).not.toContain("\n");
  expect(doctor(dir)).toContain(message);
});
test("doctor distinguishes missing, configured and verified; reports journaled blocks without mutating them", () => {
  const { dir, record } = root();
  expect(doctor(dir)).toContain("not verified");
  record("configured");
  expect(doctor(dir)).toContain("checks have not finished");
  const path = join(dir, "run-journal.sqlite");
  const db = new DatabaseSync(path);
  try {
    chmodSync(path, 0o600);
    db.exec(
      "CREATE TABLE blocked_computers(platform,conversation,purpose);INSERT INTO blocked_computers VALUES('slack','fixture-office','desktop')",
    );
    record("verified");
    const result = doctor(dir);
    expect(result).toContain("verified at daemon preflight");
    expect(result).toContain(JSON.stringify(["slack", "fixture-office", "desktop"]));
    expect(db.prepare("SELECT count(*) n FROM blocked_computers").get()?.n).toBe(1);
  } finally {
    db.close();
  }
});

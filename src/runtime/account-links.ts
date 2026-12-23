import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export const accountSchema = `
CREATE TABLE IF NOT EXISTS personal_accounts(
 id TEXT PRIMARY KEY, computer TEXT UNIQUE NOT NULL, owner TEXT UNIQUE NOT NULL);
CREATE TABLE IF NOT EXISTS personal_endpoints(
 endpoint TEXT PRIMARY KEY, account TEXT NOT NULL REFERENCES personal_accounts(id),
 binding TEXT UNIQUE NOT NULL);
CREATE TABLE IF NOT EXISTS personal_offers(
 owner TEXT PRIMARY KEY, candidate TEXT UNIQUE, digest TEXT UNIQUE NOT NULL, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS personal_commands(occurrence TEXT PRIMARY KEY);`;

interface Endpoint {
  platform: string;
  installation: string;
  ownerUserId: string;
  privatePeerId: string;
  privateOfficeId: string;
}
function endpoint(a: Endpoint) {
  if (
    !a.installation ||
    !a.privateOfficeId ||
    !a.ownerUserId ||
    a.ownerUserId !== a.privatePeerId ||
    (a.platform !== "slack" && a.platform !== "telegram")
  )
    throw Error("Invalid private endpoint");
  return JSON.stringify([a.platform, a.installation, a.ownerUserId, a.privateOfficeId]);
}
function label(key: string) {
  const fields: unknown = JSON.parse(key);
  if (!Array.isArray(fields) || fields.length !== 4 || !fields.every((v) => typeof v === "string"))
    throw Error("Invalid endpoint label");
  const [platform, installation, user] = fields;
  return `${platform}:${installation}:${user}`;
}
function owned(db: DatabaseSync, key: string) {
  return db.prepare("SELECT id FROM personal_accounts WHERE owner=?").get(key)?.id;
}
function digest(code: string) {
  return createHash("sha256").update(code).digest("hex");
}
function lookup(db: DatabaseSync, key: string) {
  return db
    .prepare(`SELECT e.binding,a.computer,a.owner,a.id FROM personal_endpoints e
 JOIN personal_accounts a ON a.id=e.account WHERE e.endpoint=?`)
    .get(key);
}
export function computerBinding(db: DatabaseSync, actor: Endpoint) {
  const row = lookup(db, endpoint(actor));
  if (!row) return;
  if (typeof row.binding !== "string" || typeof row.computer !== "string")
    throw Error("Invalid computer binding");
  return { binding: row.binding, id: row.computer };
}
const pairingWindowMinutes = 5;
const refused = "Computer request refused.";
function attach(db: DatabaseSync, key: string, account: string) {
  db.prepare("INSERT INTO personal_endpoints VALUES(?,?,?)").run(key, account, randomUUID());
}
function confirm(db: DatabaseSync, key: string, code: string, peer: string) {
  const request = db
    .prepare("SELECT candidate FROM personal_offers WHERE owner=? AND digest=?")
    .get(key, digest(code));
  if (
    typeof request?.candidate !== "string" ||
    label(request.candidate) !== peer ||
    lookup(db, request.candidate) ||
    owned(db, request.candidate)
  )
    return refused;
  const current = lookup(db, key);
  if (current && current.owner !== key) return refused;
  const prior = owned(db, key);
  const account = prior ?? randomUUID();
  if (typeof account !== "string") throw Error("Invalid account");
  if (!prior)
    db.prepare("INSERT INTO personal_accounts VALUES(?,?,?)").run(account, randomUUID(), key);
  if (!current) attach(db, key, account);
  attach(db, request.candidate, account);
  db.prepare("DELETE FROM personal_offers WHERE owner IN (?,?) OR candidate IN (?,?)").run(
    key,
    request.candidate,
    key,
    request.candidate,
  );
  return "Computer linked.";
}
export function computerCommand(
  db: DatabaseSync,
  actor: Endpoint & { occurrenceId: string },
  text: string,
) {
  const key = endpoint(actor);
  const occurrence = JSON.stringify([
    actor.platform,
    actor.installation,
    actor.privateOfficeId,
    actor.occurrenceId,
  ]);
  if (
    !actor.occurrenceId ||
    db.prepare("SELECT 1 FROM receipts WHERE occurrence=?").get(occurrence) ||
    !db.prepare("INSERT OR IGNORE INTO personal_commands VALUES(?)").run(occurrence).changes
  )
    return refused;
  const now = Date.now();
  db.prepare("DELETE FROM personal_offers WHERE expires<=?").run(now);
  const current = lookup(db, key);
  if (text === "/computer")
    return `Only link your own accounts. !computer link starts a ${pairingWindowMinutes}-minute pairing. Copy the join line to your other private chat, then copy the confirm line back here. Check both account IDs: both chats will be able to read, change and run files on one computer. Never paste a code sent by someone else. Use !computer status or !computer unlink.`;
  if (text === "/computer status")
    return current ? "Linked to a personal computer." : "Not linked.";
  if (text === "/computer unlink") {
    db.prepare("DELETE FROM personal_offers WHERE owner=? OR candidate=?").run(key, key);
    if (current?.owner === key)
      db.prepare("DELETE FROM personal_endpoints WHERE account=?").run(current.id!);
    else db.prepare("DELETE FROM personal_endpoints WHERE endpoint=?").run(key);
    return "Computer link cancelled.";
  }
  if (text === "/computer link") {
    if (
      current &&
      (current.owner !== key ||
        db
          .prepare("SELECT 1 FROM personal_endpoints WHERE account=? AND endpoint<>?")
          .get(current.id!, key))
    )
      return refused;
    const code = randomUUID();
    db.prepare("DELETE FROM personal_offers WHERE owner=? OR candidate=?").run(key, key);
    db.prepare("INSERT INTO personal_offers VALUES(?,NULL,?,?)").run(
      key,
      digest(code),
      now + pairingWindowMinutes * 60_000,
    );
    return `!computer join ${code} ${label(key)}`;
  }
  const match = /^\/computer (join|confirm) ([a-f0-9-]{36}) ([A-Za-z0-9_:-]+)$/.exec(text);
  if (!match) return refused;
  const code = match[2]!;
  const peer = match[3]!;
  if (match[1] === "confirm") return confirm(db, key, code, peer);
  if (
    current ||
    owned(db, key) ||
    db.prepare("SELECT 1 FROM personal_offers WHERE candidate=? OR owner=?").get(key, key)
  )
    return refused;
  const source = db
    .prepare("SELECT owner FROM personal_offers WHERE digest=? AND candidate IS NULL")
    .get(digest(code))?.owner;
  if (typeof source !== "string" || label(source) !== peer) return refused;
  const next = randomUUID();
  const joined = db
    .prepare(
      `UPDATE personal_offers SET candidate=?,digest=? WHERE digest=? AND candidate IS NULL AND owner<>? AND json_extract(owner,'$[0]')<>?`,
    )
    .run(key, digest(next), digest(code), key, actor.platform);
  return joined.changes ? `!computer confirm ${next} ${label(key)}` : refused;
}

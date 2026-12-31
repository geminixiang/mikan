import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { eventRunId, parseStoredEvent } from "../events/index.js";
import { officeStateSubRoot } from "./index.js";
import { copyRunJournal, scheduleDirectory } from "./registered-file.js";
import type { OfficeAddress, OfficeKey } from "./types.js";
import type { RegisteredEventFile } from "../events/types.js";

function tuple(value: unknown, length: number): string[] {
  const parts: unknown = JSON.parse(String(value));
  if (
    !Array.isArray(parts) ||
    parts.length !== length ||
    parts.some((part) => typeof part !== "string")
  )
    throw Error("Invalid schedule reference");
  return parts;
}

function scheduleReferences(db: DatabaseSync) {
  const personal = new Map<string, string>();
  const pending = new Map<string, string[][]>();
  for (const row of db
    .prepare(`SELECT s.id FROM schedule_bindings s
    JOIN receipts r ON r.work=s.work JOIN sessions i ON i.route=r.route AND i.instance=r.instance
    WHERE s.due!='never' AND json_type(r.original,'$.computerLink') IS NULL AND NOT EXISTS(
      SELECT 1 FROM schedule_fires f WHERE f.schedule=s.id AND f.due=s.due
    )`)
    .iterate()) {
    const [platform, conversation, id, version] = tuple(row.id, 4);
    personal.set(JSON.stringify([platform, conversation, `work-${id}.json`]), version!);
  }
  for (const row of db.prepare("SELECT id FROM pending_notices").iterate()) {
    const [, platform, conversation, kind, occurrence, fire] = tuple(row.id, 6);
    if (kind !== "scheduled") continue;
    const key = JSON.stringify([platform, conversation, occurrence]);
    const fires = pending.get(key) ?? [];
    fires.push(tuple(fire, 2));
    pending.set(key, fires);
  }
  return { personal, pending };
}

function snapshot(stateDir: string, identity: string) {
  const temp = mkdtempSync(join(tmpdir(), "mikan-preflight-"));
  try {
    const file = join(temp, "journal");
    if (!copyRunJournal(stateDir, identity, file)) return;
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return scheduleReferences(db);
    } finally {
      db.close();
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function replayRisk(
  stored: ReturnType<typeof parseStoredEvent>,
  file: RegisteredEventFile,
  pending: string[][],
) {
  const { payload, registrationId } = stored;
  if (payload.type === "one-shot") {
    if (registrationId) return false;
    const due = new Date(payload.at).toISOString();
    return pending.some(([id, time]) => time === due && id !== file.identity);
  }
  if (payload.type !== "immediate") return false;
  return pending.some(([id, time]) => {
    if (registrationId && id !== registrationId) return false;
    return id !== (registrationId ?? file.identity) || time !== file.registeredTime;
  });
}

export function schedulePreflight(
  stateDir: string,
  identity: string,
  offices: readonly (OfficeAddress & { key: OfficeKey })[],
) {
  const issues: { path: string; reason: string; count?: number }[] = [];
  let refs;
  try {
    refs = snapshot(stateDir, identity);
  } catch {
    return [{ path: "run-journal.sqlite", reason: "unavailable" }];
  }
  if (!refs || (!refs.personal.size && !refs.pending.size)) return issues;
  for (const { key, platform, conversationId } of offices) {
    const path = join(officeStateSubRoot(key), "events");
    const files = scheduleDirectory(join(stateDir, path), identity, 1024 * 1024);
    let unmatched = 0,
      replay = 0,
      unavailable = false;
    let names;
    try {
      names = files.list();
    } catch {
      issues.push({ path, reason: "unavailable" });
      continue;
    }
    for (const name of names) {
      const expected = refs.personal.get(JSON.stringify([platform, conversationId, name]));
      const pending = refs.pending.get(
        JSON.stringify([platform, conversationId, eventRunId(name)]),
      );
      if (!expected && !pending) continue;
      try {
        const file = files.read(name);
        if (expected && expected !== file.identity) unmatched++;
        if (!pending) continue;
        const stored = parseStoredEvent(file.content, name);
        const { payload, personalSchedule } = stored;
        if (
          !personalSchedule &&
          payload.conversationId === conversationId &&
          (payload.platform ?? platform).toLowerCase() === platform &&
          replayRisk(stored, file, pending)
        )
          replay++;
      } catch {
        unavailable = true;
      }
    }
    if (unavailable) issues.push({ path, reason: "unavailable" });
    if (unmatched) issues.push({ path, reason: "personal-schedule-unmatched", count: unmatched });
    if (replay) issues.push({ path, reason: "schedule-replay-risk", count: replay });
  }
  return issues;
}

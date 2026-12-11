import { join } from "node:path";
import {
  atomicWritePrivateFile,
  ensurePrivateDirExists,
  readTextFileIfExists,
} from "../file-guards.js";
import type { BoundHostRecord, HostFacts } from "../identity/types.js";
import type { Office } from "../office/types.js";
import { isRecord } from "../unknown-values.js";

const TURN_RECORDS_FILE = "turn-causes.json";

export interface TurnRecords {
  record(office: Office, sessionKey: string, facts: HostFacts): void;
  forget(office: Office, sessionKey: string): void;
  openInterrupted(office: Office, sessionKey: string): BoundHostRecord | undefined;
  facts(handle: BoundHostRecord): HostFacts | undefined;
}

function path(office: Office): string {
  return join(office.stateDir, TURN_RECORDS_FILE);
}

function isHostFacts(value: unknown): value is HostFacts {
  if (!isRecord(value) || !isRecord(value.office)) return false;
  const text = (key: string) => typeof value[key] === "string";
  return (
    typeof value.office.platform === "string" &&
    typeof value.office.conversationId === "string" &&
    ["installation", "owner", "peer", "occurrence", "work", "stored"].every(text)
  );
}

function read(office: Office): Record<string, HostFacts> {
  const text = readTextFileIfExists(path(office));
  if (text === undefined) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {};
  }
  if (!isRecord(parsed)) return {};
  const records: Record<string, HostFacts> = {};
  for (const [sessionKey, facts] of Object.entries(parsed)) {
    if (isHostFacts(facts)) records[sessionKey] = facts;
  }
  return records;
}

function write(office: Office, records: Record<string, HostFacts>): void {
  ensurePrivateDirExists(office.stateDir);
  atomicWritePrivateFile(path(office), `${JSON.stringify(records)}\n`);
}

export function createTurnRecords(): TurnRecords {
  const issued = new WeakMap<BoundHostRecord, HostFacts>();
  return {
    record(office, sessionKey, facts) {
      write(office, { ...read(office), [sessionKey]: facts });
    },
    forget(office, sessionKey) {
      const records = read(office);
      if (!(sessionKey in records)) return;
      delete records[sessionKey];
      write(office, records);
    },
    openInterrupted(office, sessionKey) {
      const facts = read(office)[sessionKey];
      if (!facts) return undefined;
      const handle = Object.freeze({}) as BoundHostRecord;
      issued.set(handle, Object.freeze({ ...facts, office: Object.freeze({ ...facts.office }) }));
      return handle;
    },
    facts: (handle) => issued.get(handle),
  };
}

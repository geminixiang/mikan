import { closeSync, fsyncSync, openSync } from "node:fs";
import { join } from "node:path";
import { atomicWritePrivateFile, readSmallTextFileNoFollowIfExists } from "../../file-guards.js";
import { isRecord } from "../../unknown-values.js";

const JOURNAL_FILE = "open-connector-mint-intents.json";
const INTENT_NAME = /^mikan-dm:[0-9a-f-]{36}$/;

export function isTokenId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(value);
}

function sync(path: string): void {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function readIntents(path: string, endpoint: string): Map<string, string | null> {
  const file = readSmallTextFileNoFollowIfExists(path, 4 * 1024 * 1024);
  if (!file) return new Map();
  const parsed: unknown = JSON.parse(file.text);
  if (
    !isRecord(parsed) ||
    parsed.version !== 1 ||
    parsed.endpoint !== endpoint ||
    !isRecord(parsed.intents)
  ) {
    throw new Error("Invalid or mismatched OpenConnector mint journal");
  }
  const intents = new Map<string, string | null>();
  for (const [name, id] of Object.entries(parsed.intents)) {
    if (!INTENT_NAME.test(name) || (id !== null && !isTokenId(id))) {
      throw new Error("Invalid OpenConnector mint intent");
    }
    intents.set(name, id);
  }
  return intents;
}

export function mintJournal(stateDir: string, endpoint: string) {
  const path = join(stateDir, JOURNAL_FILE);
  let intents: Map<string, string | null>;
  try {
    intents = readIntents(path, endpoint);
  } catch {
    throw new Error("OpenConnector mint journal could not be read for this deployment");
  }

  function update(name: string, id: string | null | undefined): void {
    const next = new Map(intents);
    if (id === undefined) next.delete(name);
    else next.set(name, id);
    try {
      atomicWritePrivateFile(
        path,
        JSON.stringify({ version: 1, endpoint, intents: Object.fromEntries(next) }),
      );
      intents = next;
      sync(path);
      sync(stateDir);
    } catch {
      throw new Error("OpenConnector mint journal could not be written");
    }
  }

  return {
    entries: () => [...intents],
    record: (name: string, id: string | null) => update(name, id),
    forget: (name: string) => update(name, undefined),
  };
}

import { join } from "node:path";
import { Type } from "typebox";
import {
  atomicWritePrivateFile,
  ensurePrivateDirExists,
  readJsonSchemaFileIfExists,
} from "../../file-guards.js";
import type { Office } from "../../office/types.js";

const TOP_LEVEL = "";

const OwnedMessagesSchema = Type.Object({
  threadOf: Type.Record(Type.String(), Type.String()),
});

function ownedMessagesPath(office: Office): string {
  return join(office.stateDir, "slack-blockkit.json");
}

function readThreadOf(office: Office): Record<string, string> {
  const path = ownedMessagesPath(office);
  const file = readJsonSchemaFileIfExists(
    path,
    OwnedMessagesSchema,
    (detail) => `Malformed Block Kit message record at ${path}: ${detail}`,
  );
  return file?.threadOf ?? {};
}

export function recordBlockKitMessage(office: Office, ts: string, threadTs?: string): void {
  const threadOf = { ...readThreadOf(office), [ts]: threadTs ?? TOP_LEVEL };
  ensurePrivateDirExists(office.stateDir);
  atomicWritePrivateFile(ownedMessagesPath(office), `${JSON.stringify({ threadOf })}\n`);
}

export function ownsBlockKitMessage(office: Office, ts: string, threadTs?: string): boolean {
  const threadOf = readThreadOf(office);
  return Object.hasOwn(threadOf, ts) && threadOf[ts] === (threadTs ?? TOP_LEVEL);
}

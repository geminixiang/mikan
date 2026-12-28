import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
  defineDoc,
  ROOT_CONVERSATION_ID,
  type ConversationId,
  type ConversationInit,
  type Harness,
  type Tx,
  type ConversationRecord,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { isRecord } from "../unknown-values.js";
import type { SessionListing } from "./types.js";
import { assertSessionKeyBelongsToConversation } from "./session-key.js";
const EARLIER_SESSION_PREFIX = "earlier:";

export function earlierSessionKey(sessionId: string): string {
  return `${EARLIER_SESSION_PREFIX}${sessionId}`;
}

export function isEarlierSessionKey(key: string): boolean {
  return key.startsWith(EARLIER_SESSION_PREFIX);
}

export type SessionIndexRecord = { instanceId?: string } & Required<{
  conversationId: number;
  id: string;
  createdAt: number;
}>;

type SessionIndexState = Required<{ sessions: Record<string, SessionIndexRecord> }>;

export const SessionIndexDoc = defineDoc<SessionIndexState>({
  kind: "mikan.sessions",
  version: 1,
  scope: "session",
  initial: () => ({ sessions: {} }),
  checkpointWhen: () => false,
});

export function writeSessionIndex(tx: Tx, key: string, record: SessionIndexRecord): Promise<void> {
  return tx.doc(SessionIndexDoc).then((doc) => {
    doc.sessions[key] = record;
  });
}

export function startSession(harness: Harness, root: boolean, init: ConversationInit) {
  return root
    ? harness.root(context, { init })
    : harness.createConversation({ ownership: { kind: "ownerless" }, init }, context);
}

export async function listIndex(
  index: Readonly<Record<string, SessionIndexRecord>>,
  conversation: (id: ConversationId) => Promise<ConversationRecord | undefined>,
): Promise<SessionListing[]> {
  const byConversation = new Map(
    Object.values(index).map((record) => [record.conversationId, record.id]),
  );
  return Promise.all(
    Object.entries(index).map(async ([key, record]) => {
      const parent = (await conversation(record.conversationId as ConversationId))?.parent;
      const parentId = parent ? byConversation.get(parent.conversationId) : undefined;
      return {
        key,
        id: record.id,
        createdAt: record.createdAt,
        root: record.conversationId === ROOT_CONVERSATION_ID,
        parentSessionId: parentId,
        forkEntryId: parent && parentId ? `${parentId}:${parent.at}` : undefined,
      };
    }),
  );
}
function validIndex(value: unknown): value is Record<string, SessionIndexRecord> {
  return (
    isRecord(value) &&
    Object.values(value).every(
      (r) =>
        isRecord(r) &&
        typeof r.id === "string" &&
        r.id.length > 0 &&
        typeof r.createdAt === "number" &&
        Number.isFinite(new Date(r.createdAt).getTime()) &&
        Number.isSafeInteger(r.conversationId),
    )
  );
}
async function readCopiedIndex(snapshot: string, conversationId: string) {
  const storage = await openNodeSqliteStorage(snapshot);
  try {
    const { kind, version } = SessionIndexDoc.definition;
    const ref = await storage.findDocument(
      { kind, scope: { kind: "session" } },
      "current",
      context,
    );
    const doc = ref && (await storage.document(ref.id, "current", context));
    if (!doc || doc.version !== version || !validIndex(doc.value.sessions))
      throw Error("Missing or incompatible session index");
    for (const key of Object.keys(doc.value.sessions))
      if (!isEarlierSessionKey(key)) assertSessionKeyBelongsToConversation(key, conversationId);
    return await listIndex(doc.value.sessions, async (id) => {
      const record = await storage.conversation(id, context);
      if (!record || record.id !== id) throw Error("Session missing from snapshot");
      return record;
    });
  } finally {
    await storage.close(context);
  }
}

export async function inspectSessionIndex(
  conversationId: string,
  copy: (snapshot: string) => boolean,
) {
  const dir = mkdtempSync(join(tmpdir(), "mikan-sessions-"));
  try {
    const file = join(dir, "snapshot");
    return copy(file) ? await readCopiedIndex(file, conversationId) : [];
  } catch {
    return undefined;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

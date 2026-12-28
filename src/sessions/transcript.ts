import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { contentText as extractContentText, type Message } from "@earendil-works/pi-ai";
import type { JsonValue } from "@earendil-works/chord/json";
import {
  AssistantEntry,
  CompactionEntry,
  ResetEntry,
  ToolResultEntry,
  UserEntry,
  defineEntry,
  type Conversation,
  type ConversationId,
  type Cursor,
  type EntryQuery,
  type EntryRecord,
  type Page,
  type Tx,
} from "@earendil-works/pi-durable";
import { toJsonValue } from "../unknown-values.js";
import { compactionSummaryOf, wrapCompactionSummary } from "./compaction-summary.js";
import type {
  ChatHistoryMessageIdentity,
  ImportedSessionEntry,
  SessionContext,
  SessionEntry,
} from "./types.js";

export async function readTranscript(
  conversation: Conversation,
  after?: number,
): Promise<EntryRecord[]> {
  const query: Omit<EntryQuery, "conversationId"> =
    after === undefined ? {} : { minEntryId: (after + 1) as EntryRecord["id"], order: "ascending" };
  const pageSize = after === undefined ? 500 : 200;
  const entries: EntryRecord[] = [];
  const pages = scanPages((cursor) =>
    conversation.entries(cursor === undefined ? query : {}, pageSize, cursor, context),
  );
  for await (const page of pages) entries.push(...page);
  return after === undefined ? entries.toReversed() : entries;
}

export async function* scanPages<T>(
  read: (cursor: Cursor | undefined) => Promise<Page<T, Cursor>>,
) {
  let cursor: Cursor | undefined;
  do {
    const page = await read(cursor);
    yield page.items;
    cursor = page.next;
  } while (cursor !== undefined);
}

const ChatHistoryEntry = defineEntry<Readonly<ChatHistoryMessageIdentity>>("mikan.chat_history");

const CustomSessionEntry = defineEntry<{
  customType: string;
  data: JsonValue;
  timestamp: number;
}>("mikan.custom");

function durableMessage(message: Message): Message {
  const copy: Message = JSON.parse(JSON.stringify(message));
  return copy;
}

export function toSessionEntry(record: EntryRecord, sessionId: string): SessionEntry | undefined {
  const id = `${sessionId}:${record.id}`;
  const message = record.model?.[0];
  const messageTimestamp =
    message && "timestamp" in message && typeof message.timestamp === "number"
      ? message.timestamp
      : 0;
  const isChatHistory = ChatHistoryEntry.is(record);
  if (
    UserEntry.is(record) ||
    isChatHistory ||
    AssistantEntry.is(record) ||
    ToolResultEntry.is(record)
  ) {
    if (!message) return undefined;
    return {
      type: "message",
      id,
      timestamp: messageTimestamp,
      message,
      history: isChatHistory ? record.data : undefined,
    };
  }
  if (CompactionEntry.is(record)) {
    return {
      type: "compaction",
      id,
      timestamp: messageTimestamp,
      summary:
        (message && compactionSummaryOf(message)) ??
        (message && "content" in message ? extractContentText(message.content) : ""),
    };
  }
  if (CustomSessionEntry.is(record)) {
    const { timestamp, customType, data } = record.data;
    return { type: "custom", id, timestamp, customType, data: data ?? undefined };
  }
  return undefined;
}

export async function readSessionEntries(
  conversation: Conversation,
  sessionId: string,
  scope?: "current-instance",
): Promise<SessionEntry[]> {
  const records = await readTranscript(conversation);
  const visible =
    scope === "current-instance"
      ? records.slice(records.findLastIndex(ResetEntry.is) + 1)
      : records;
  return visible.flatMap((record) => toSessionEntry(record, sessionId) ?? []);
}

export async function readContext(conversation: Conversation): Promise<SessionContext> {
  const view = await conversation.context(context);
  return {
    messages: view.messages.filter((message) => message.role !== "system").map(durableMessage),
  };
}

export async function appendSessionEntry(
  tx: Tx,
  conversationId: ConversationId,
  entry: ImportedSessionEntry,
): Promise<EntryRecord> {
  switch (entry.type) {
    case "message": {
      const model = [durableMessage(entry.message)];
      if (entry.history !== undefined) {
        if (entry.message.role !== "user") {
          throw new Error("Chat history must enter as an attributed user message");
        }
        return tx.appendEntry(ChatHistoryEntry, conversationId, { model, data: entry.history });
      }
      switch (entry.message.role) {
        case "user":
          return tx.appendEntry(UserEntry, conversationId, { model });
        case "assistant":
          return tx.appendEntry(AssistantEntry, conversationId, { model });
        case "toolResult":
          return tx.appendEntry(ToolResultEntry, conversationId, {
            model,
            data: { diagnostics: [] },
          });
        default:
          throw new Error("Only user, assistant, and tool result messages enter a session");
      }
    }
    case "compaction":
      return tx.appendEntry(CompactionEntry, conversationId, {
        model: [
          {
            role: "user",
            content: [{ type: "text", text: wrapCompactionSummary(entry.summary) }],
            timestamp: entry.timestamp,
          },
        ],
        data: { reason: "manual" },
        head: "self",
      });
    case "custom":
      return tx.appendEntry(CustomSessionEntry, conversationId, {
        data: {
          customType: entry.customType,
          data: toJsonValue(entry.data),
          timestamp: entry.timestamp,
        },
      });
  }
}

export async function appendSessionEntries(
  tx: Tx,
  id: ConversationId,
  entries: readonly ImportedSessionEntry[],
) {
  for (const entry of entries) await appendSessionEntry(tx, id, entry);
}

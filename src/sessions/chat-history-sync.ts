import { contentText } from "@earendil-works/pi-ai";
import { RUN_CAUSE_CUSTOM_TYPE } from "../runtime/types.js";
import { type ImportedSessionEntry, type SessionEntry } from "./types.js";
import { SessionStore } from "./session-store.js";
import {
  formatHistoryLine,
  stripHistoryLinePrefix,
  stripTriggerSignature,
} from "./history-line.js";
import { extractSessionSuffix, isThreadSessionKey, platformThreadOf } from "./session-key.js";

const CHAT_SYNC_CUSTOM_TYPE = "mikan.chat_sync";

import type {
  ChatHistorySyncOptions,
  RegisterThreadSessionOptions,
  ResolveChatSessionScopeOptions,
  SyncChatSessionOptions,
  ThreadBootstrapWaitOptions,
  ReceiptRun,
  ResolvedSessionScope,
  ThreadRootMessage,
} from "../runtime/types.js";
import { isRecord } from "../unknown-values.js";

type HistoryMessage = Awaited<ReturnType<ReceiptRun["chat"]["read"]>>[number];
interface LogRecord {
  index: number;
  message: HistoryMessage;
}
function historyRecord(line: HistoryMessage, index: number): LogRecord {
  const { text, sessionAnswer, ts, threadTs, date, user, displayName, isMessagingBot } = line;
  return {
    index,
    message: {
      text,
      sessionAnswer,
      ts,
      threadTs: threadTs === ts ? undefined : threadTs,
      date,
      user,
      displayName,
      isMessagingBot,
    },
  };
}
export async function registerThreadSession(options: RegisterThreadSessionOptions): Promise<void> {
  if (!isThreadSessionKey(options.sessionKey)) return;
  await SessionStore.bootstrapHistory(options.storage, options.sessionKey, []);
}

export async function threadRootRecorded(
  chat: ResolveChatSessionScopeOptions["chat"],
  sessionKey: string,
): Promise<boolean> {
  const root = platformThreadOf(sessionKey);
  if (!root) return false;
  const records = await readConversationLog(chat);
  return records.some(({ message }) => message.ts === root && !!message.text?.trim());
}

export async function waitForThreadSessionBootstrap(
  options: ThreadBootstrapWaitOptions,
): Promise<boolean> {
  const {
    parentSessionKey,
    sessionKey,
    hasThreadSession,
    rootReady,
    parentRun,
    onWait,
    signal,
    sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    pollMs = 100,
  } = options;

  if (!isThreadSessionKey(sessionKey)) return false;
  if (sessionKey === parentSessionKey) return false;

  let rootCheckedDuring: object | undefined;
  let waited = false;
  for (;;) {
    const run = parentRun();
    if (!run || signal?.aborted || (await hasThreadSession())) return waited;
    if (run !== rootCheckedDuring) {
      rootCheckedDuring = run;
      if (await rootReady()) return waited;
    }
    if (!waited) await onWait?.();
    waited = true;
    await sleep(pollMs);
  }
}

export class ChatHistorySync {
  private readonly isCommandText: (text: string) => boolean;

  constructor(options: ChatHistorySyncOptions) {
    this.isCommandText = options.isCommandText;
  }

  async resolveSessionScope(
    options: ResolveChatSessionScopeOptions,
  ): Promise<ResolvedSessionScope> {
    if (!isThreadSessionKey(options.sessionKey)) {
      await this.bootstrapTopLevelSession(options);
      return { threadRootMessage: null };
    }
    return this.resolveThreadSessionScope(options);
  }

  async syncSessionManager(options: SyncChatSessionOptions): Promise<void> {
    const apply = await this.readSessionUpdate(options);
    await apply(options.sessionManager);
  }

  async readSessionUpdate(options: Omit<SyncChatSessionOptions, "sessionManager">) {
    const thread = isThreadSessionKey(options.sessionKey) ? options.sessionKey : null;
    const records = selectExistingSessionSyncMessages(
      await readConversationLog(options.chat, thread ?? true),
      {
        sessionKey: thread,
        excludeMessageId: options.currentMessageId,
        isCommandText: this.isCommandText,
      },
    );
    let consumed = false;
    return async function apply(writer: SyncChatSessionOptions["sessionManager"]) {
      if (arguments.length !== 1 || consumed)
        throw new Error("Invalid or consumed chat history update");
      consumed = true;
      await syncSessionManagerFromLog(writer, records);
    };
  }

  private async bootstrapTopLevelSession(options: ResolveChatSessionScopeOptions): Promise<void> {
    if (await SessionStore.historyExists(options.storage, options.sessionKey)) return;
    const records = await readConversationLog(options.chat, true);
    const bootstrapRecords = selectExistingSessionSyncMessages(records, {
      sessionKey: null,
      excludeMessageId: options.currentMessageId,
      isCommandText: this.isCommandText,
    });
    await bootstrapSessionFromLog(options, bootstrapRecords);
  }

  private async resolveThreadSessionScope(
    options: ResolveChatSessionScopeOptions,
  ): Promise<ResolvedSessionScope> {
    const threadId = extractSessionSuffix(options.sessionKey);
    const records = await readConversationLog(options.chat);
    const threadRootMessage = buildThreadRootSeed(findLogRecordById(records, threadId)?.message);
    if (await SessionStore.historyExists(options.storage, options.sessionKey)) {
      return { threadRootMessage };
    }
    const filter = {
      sessionKey: options.sessionKey,
      excludeMessageId: options.currentMessageId,
      isCommandText: this.isCommandText,
    };
    const imports = await readConversationLog(options.chat, options.sessionKey);
    await bootstrapSessionFromLog(options, selectExistingSessionSyncMessages(imports, filter));
    return { threadRootMessage };
  }
}

const SESSION_ANSWER_MAX_CHARS = 4000;

function quotedSessionAnswer(visible: string): string {
  const characters = Array.from(visible);
  const cut = characters.length - SESSION_ANSWER_MAX_CHARS;
  if (cut <= 0) return visible;
  return `${characters.slice(0, SESSION_ANSWER_MAX_CHARS).join("")}\n(${cut} more characters; read the whole answer with the history tool)`;
}

export async function readConversationLog(
  chat?: ResolveChatSessionScopeOptions["chat"],
  omitAnswers?: true | string,
): Promise<LogRecord[]> {
  if (!chat) return [];
  const range = { offset: 0, limit: Number.MAX_SAFE_INTEGER };
  const lines = await chat.read(
    omitAnswers === true
      ? { ...range, omitSessionAnswers: true }
      : omitAnswers
        ? { ...range, omitAnswersOf: omitAnswers }
        : range,
  );
  return coalesceMessagingBotLogChunks(lines.map(historyRecord));
}

function findLogRecordById(records: LogRecord[], messageId: string): LogRecord | undefined {
  for (let i = records.length - 1; i >= 0; i--) {
    if (records[i]?.message.ts === messageId) return records[i];
  }
  return undefined;
}

function selectExistingSessionSyncMessages(
  records: LogRecord[],
  options: RenderableMessageFilter & { sessionKey: string | null },
): LogRecord[] {
  const threadId = options.sessionKey ? extractSessionSuffix(options.sessionKey) : null;
  return dedupeAndSortRecords(
    recordsBeforeCurrentMessage(records, options.excludeMessageId).filter((record) => {
      if (!isRenderableConversationMessage(record.message, options)) return false;
      if (!threadId) return !record.message.threadTs;
      return record.message.ts === threadId || record.message.threadTs === threadId;
    }),
  );
}

function recordsBeforeCurrentMessage(records: LogRecord[], currentMessageId?: string): LogRecord[] {
  if (!currentMessageId) return records;
  const currentRecord = findLogRecordById(records, currentMessageId);
  if (!currentRecord) return records;
  return records.filter((record) => record.index < currentRecord.index);
}

interface RenderableMessageFilter {
  excludeMessageId?: string;
  isCommandText: (text: string) => boolean;
}

function isRenderableConversationMessage(
  message: HistoryMessage,
  filter: RenderableMessageFilter,
): boolean {
  if (filter.excludeMessageId && message.ts === filter.excludeMessageId) return false;
  if (!message.isMessagingBot && filter.isCommandText(message.text ?? "")) return false;
  return !!message.text?.trim();
}

function dedupeAndSortRecords(records: LogRecord[]): LogRecord[] {
  const byKey = new Map<string, LogRecord>();
  for (const record of records) {
    byKey.set(record.message.ts ?? `line:${record.index}`, record);
  }

  return Array.from(byKey.values()).toSorted((a, b) => {
    const aTime = sortTime(a);
    const bTime = sortTime(b);
    if (aTime !== bTime) return aTime - bTime;
    return a.index - b.index;
  });
}

function sortTime(record: LogRecord): number {
  return parseMessageTimestamp(record.message) ?? record.index;
}

interface ChatSyncMark {
  lastMessageId: string | undefined;
  unnumberedAfter: number;
}

function unnumberedFromPeople(records: LogRecord[]): LogRecord[] {
  return records
    .filter(({ message }) => !message.ts && !message.isMessagingBot)
    .toSorted((a, b) => a.index - b.index);
}

function markAfter(unsynced: LogRecord[], previousMessageId?: string): ChatSyncMark {
  const lastNumbered = unsynced.findLastIndex((record) => record.message.ts);
  return {
    lastMessageId: unsynced[lastNumbered]?.message.ts ?? previousMessageId,
    unnumberedAfter: unnumberedFromPeople(unsynced.slice(lastNumbered + 1)).length,
  };
}

async function bootstrapSessionFromLog(
  session: ResolveChatSessionScopeOptions,
  records: LogRecord[],
): Promise<void> {
  await appendLogRecordsToSession(
    {
      appendEntries: (entries) =>
        SessionStore.bootstrapHistory(session.storage, session.sessionKey, entries),
    },
    records,
    markAfter(records),
  );
}

async function syncSessionManagerFromLog(
  sessionManager: SyncChatSessionOptions["sessionManager"],
  records: LogRecord[],
): Promise<void> {
  if (records.length === 0) return;

  const existingEntries = await sessionManager.getEntries();
  const resetAt = getLatestChatSyncResetAt(existingEntries);
  const eligibleRecords = records.filter((record) => !resetAt || isAfterReset(record, resetAt));
  const { lastMessageId: lastSyncedMessageId, unnumberedAfter } =
    latestChatSyncMark(existingEntries);
  const lastSyncedIndex = lastSyncedMessageId
    ? eligibleRecords.findIndex((record) => record.message.ts === lastSyncedMessageId)
    : -1;
  const lastSynced = eligibleRecords[lastSyncedIndex];
  const unsynced = eligibleRecords.slice(lastSyncedIndex + 1);
  const began = firstMessageTime(existingEntries);
  const recordedLate = eligibleRecords
    .slice(0, lastSyncedIndex + 1)
    .filter(
      ({ index, message }) =>
        !!message.ts &&
        !!lastSynced &&
        index > lastSynced.index &&
        (message.sessionAnswer || (parseMessageTimestamp(message) ?? -Infinity) >= began),
    );
  const syncCandidates = [...recordedLate, ...unsynced];
  if (syncCandidates.length === 0) return;

  const representedIds = new Set(
    existingEntries.flatMap((entry, index) => {
      if (entry.type === "message") {
        return entry.history?.messageId ? [entry.history.messageId] : [];
      }
      if (entry.type !== "custom" || !isRecord(entry.data)) return [];
      if (entry.customType === RUN_CAUSE_CUSTOM_TYPE) {
        const input = existingEntries[index + 1];
        if (input?.type !== "message" || input.message.role !== "user" || input.history) return [];
        return typeof entry.data.messageId === "string" ? [entry.data.messageId] : [];
      }
      return isChatSyncMarker(entry) && typeof entry.data.lastMessageId === "string"
        ? [entry.data.lastMessageId]
        : [];
    }),
  );
  const represented = buildRepresentedMessageCounts(existingEntries);
  const markFound = !lastSyncedMessageId || !!lastSynced;
  const alreadyAdded = new Set(
    unnumberedFromPeople(unsynced).slice(0, markFound ? unnumberedAfter : 0),
  );
  const newRecords = syncCandidates.filter((record) => {
    const { message } = record;
    if (representedIds.has(message.ts ?? "")) return false;
    if (message.isMessagingBot) return !consumeRepresentedLogMessage(message, represented);
    return !alreadyAdded.has(record);
  });
  if (newRecords.length === 0) return;

  await appendLogRecordsToSession(
    sessionManager,
    newRecords,
    markAfter(unsynced, lastSyncedMessageId),
  );
}

function firstMessageTime(entries: SessionEntry[]): number {
  return entries.reduce(
    (earliest, entry) =>
      entry.type === "message" ? Math.min(earliest, entry.timestamp) : earliest,
    Infinity,
  );
}

async function appendLogRecordsToSession(
  sessionManager: Pick<SessionStore, "appendEntries">,
  records: LogRecord[],
  mark: ChatSyncMark,
): Promise<void> {
  await sessionManager.appendEntries([
    ...records.flatMap((record): ImportedSessionEntry[] => {
      const entry = buildHistorySessionEntry(record.message);
      return entry ? [entry] : [];
    }),
    {
      type: "custom",
      customType: CHAT_SYNC_CUSTOM_TYPE,
      data: mark,
      timestamp: Date.now(),
    },
  ]);
}

function isChatSyncMarker(entry: SessionEntry): entry is Extract<SessionEntry, { type: "custom" }> {
  return entry.type === "custom" && entry.customType === CHAT_SYNC_CUSTOM_TYPE;
}

function markerResetAt(entry: SessionEntry): number | undefined {
  if (!isChatSyncMarker(entry)) return undefined;
  if (!isRecord(entry.data) || typeof entry.data.resetAt !== "string") return undefined;
  const resetAt = new Date(entry.data.resetAt).getTime();
  return Number.isFinite(resetAt) ? resetAt : undefined;
}

function getLatestChatSyncResetAt(entries: SessionEntry[]): number | undefined {
  for (const entry of entries.toReversed()) {
    const resetAt = markerResetAt(entry);
    if (resetAt !== undefined) return resetAt;
  }
  return undefined;
}

function isAfterReset(record: LogRecord, resetAt: number): boolean {
  if (!record.message.date) return false;
  const messageTime = new Date(record.message.date).getTime();
  return Number.isFinite(messageTime) && messageTime >= resetAt;
}

function latestChatSyncMark(entries: SessionEntry[]): ChatSyncMark {
  const marker = entries.toReversed().find(isChatSyncMarker);
  const data = isRecord(marker?.data) ? marker.data : {};
  return {
    lastMessageId: typeof data.lastMessageId === "string" ? data.lastMessageId : undefined,
    unnumberedAfter: Number.isSafeInteger(data.unnumberedAfter) ? Number(data.unnumberedAfter) : 0,
  };
}

function buildRepresentedMessageCounts(entries: SessionEntry[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const entry of entries) {
    const comparable = comparableSessionMessage(entry);
    if (!comparable) continue;
    counts.set(comparable, (counts.get(comparable) ?? 0) + 1);
  }
  return counts;
}

function consumeRepresentedLogMessage(
  message: HistoryMessage,
  counts: Map<string, number>,
): boolean {
  const comparable = comparableLogMessage(message);
  if (!comparable) return false;

  const asChatLine = `user:${normalizeComparableText(chatLineText(message))}`;
  const key = counts.get(comparable)
    ? comparable
    : (presentedAnswerKey(comparable, counts) ?? (counts.get(asChatLine) ? asChatLine : undefined));
  if (!key) return false;
  counts.set(key, (counts.get(key) ?? 0) - 1);
  return true;
}

function presentedAnswerKey(comparable: string, counts: Map<string, number>): string | undefined {
  if (!comparable.startsWith(ASSISTANT_KEY_PREFIX)) return undefined;
  const posted = comparable.slice(ASSISTANT_KEY_PREFIX.length);
  for (const [key, count] of counts) {
    if (count <= 0 || !key.startsWith(ASSISTANT_KEY_PREFIX)) continue;
    const answer = key.slice(ASSISTANT_KEY_PREFIX.length);
    if (posted.endsWith(`\n\n${answer}`)) return key;
  }
  return undefined;
}

const ASSISTANT_KEY_PREFIX = "assistant:";

function comparableSessionMessage(entry: SessionEntry): string | null {
  if (entry.type !== "message") return null;
  const role = entry.message.role;
  if (role !== "user" && role !== "assistant") return null;

  const raw = getSessionMessageText(entry);
  const text = normalizeComparableText(role === "assistant" ? stripTriggerSignature(raw) : raw);
  if (!text) return null;
  return `${role}:${text}`;
}

function comparableLogMessage(message: HistoryMessage): string | null {
  const text = historyMessageText(message);
  if (!text) return null;
  return `${message.isMessagingBot ? "assistant" : "user"}:${normalizeComparableText(text)}`;
}

function historyMessageText(message: HistoryMessage): string {
  const text = message.text?.trim() ?? "";
  return message.isMessagingBot ? stripTriggerSignature(text) : text;
}

function getSessionMessageText(entry: SessionEntry): string {
  if (entry.type !== "message" || !("content" in entry.message)) return "";
  return contentText(entry.message.content);
}

const normalizeComparableText = stripHistoryLinePrefix;

function chatLineText(message: HistoryMessage): string {
  const visible = historyMessageText(message);
  return message.sessionAnswer ? quotedSessionAnswer(visible) : visible;
}

function buildHistorySessionEntry(message: HistoryMessage): ImportedSessionEntry | null {
  const text = chatLineText(message);
  if (!text) return null;
  return {
    type: "message",
    message: {
      role: "user",
      content: [{ type: "text", text: formatHistoryMessage({ ...message, text }) }],
      timestamp: parseMessageTimestamp(message) ?? Date.now(),
    },
    history: { messageId: message.ts ?? null },
  };
}

function buildThreadRootSeed(message: HistoryMessage | undefined): ThreadRootMessage | null {
  if (!message) return null;
  return {
    text: message.text,
    userName: message.displayName,
    user: message.user,
  };
}

function parseMessageTimestamp(message: HistoryMessage): number | undefined {
  if (message.date) {
    const dateMs = new Date(message.date).getTime();
    if (Number.isFinite(dateMs)) return dateMs;
  }

  if (message.ts) {
    const tsMs = Number(message.ts) * 1000;
    if (Number.isFinite(tsMs)) return tsMs;
  }

  return undefined;
}

function formatHistoryMessage(message: HistoryMessage): string {
  return formatHistoryLine({
    date: message.date ? new Date(message.date) : undefined,
    userName: message.displayName || message.user,
    text: message.text?.trim() ?? "",
  });
}

function coalesceMessagingBotLogChunks(records: LogRecord[]): LogRecord[] {
  const coalesced: LogRecord[] = [];
  for (const record of records) {
    const previous = coalesced.at(-1);
    const line = record.message;
    if (
      previous?.message.isMessagingBot === true &&
      line.isMessagingBot === true &&
      line.ts &&
      previous.message.ts === line.ts &&
      previous.message.threadTs === line.threadTs &&
      previous.message.user === line.user
    ) {
      previous.message = { ...previous.message, text: previous.message.text + line.text };
      continue;
    }
    coalesced.push({ ...record });
  }
  return coalesced;
}

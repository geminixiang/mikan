import { RUN_CAUSE_CUSTOM_TYPE } from "../runtime/types.js";
import { type ImportedSessionEntry, type SessionEntry } from "./types.js";
import type { Office } from "../office/types.js";
import { SessionStore } from "./session-store.js";
import { readOfficeLog } from "../office/log.js";
import {
  formatHistoryLine,
  stripHistoryLinePrefix,
  stripTriggerSignature,
} from "./history-line.js";
import { extractSessionSuffix, isThreadSessionKey } from "./session-key.js";

const DEFAULT_RECENT_DAYS = 14;
const DEFAULT_MAX_TOP_LEVEL_MESSAGES = 200;
const CHAT_SYNC_CUSTOM_TYPE = "mikan.chat_sync";

import type {
  ChatHistorySyncOptions,
  RegisterThreadSessionOptions,
  ResetChatSessionOptions,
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
  sessionAnswer: boolean;
}
function historyRecord(line: HistoryMessage, index: number, sessionAnswer: boolean): LogRecord {
  const { text, ts, threadTs, date, user, displayName, isMessagingBot } = line;
  return {
    index,
    sessionAnswer,
    message: {
      text,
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
  const store = await SessionStore.open(options.office, options.sessionKey);
  await store.close();
}

export async function waitForThreadSessionBootstrap(
  options: ThreadBootstrapWaitOptions,
): Promise<boolean> {
  const {
    parentSessionKey,
    sessionKey,
    hasThreadSession,
    isParentRunning,
    sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    pollMs = 100,
  } = options;

  if (!isThreadSessionKey(sessionKey)) return false;
  if (sessionKey === parentSessionKey) return false;
  if (await hasThreadSession()) return false;

  let waited = false;
  while (isParentRunning() && !(await hasThreadSession())) {
    waited = true;
    await sleep(pollMs);
  }

  return waited;
}

export class ChatHistorySync {
  private readonly recentDays: number;
  private readonly maxTopLevelMessages: number;
  private readonly now: () => Date;
  private readonly isCommandText: (text: string) => boolean;

  constructor(options: ChatHistorySyncOptions) {
    this.isCommandText = options.isCommandText;
    this.recentDays = options.recentDays ?? DEFAULT_RECENT_DAYS;
    this.maxTopLevelMessages = options.maxTopLevelMessages ?? DEFAULT_MAX_TOP_LEVEL_MESSAGES;
    this.now = options.now ?? (() => new Date());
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
    const records = selectExistingSessionSyncMessages(await sessionHistory(options), {
      sessionKey: isThreadSessionKey(options.sessionKey) ? options.sessionKey : null,
      excludeMessageId: options.currentMessageId,
      isCommandText: this.isCommandText,
    });
    const window = {
      recentDays: this.recentDays,
      maxMessages: this.maxTopLevelMessages,
      now: this.now(),
    };
    let consumed = false;
    return async function apply(writer: SyncChatSessionOptions["sessionManager"]) {
      if (arguments.length !== 1 || consumed)
        throw new Error("Invalid or consumed chat history update");
      consumed = true;
      await syncSessionManagerFromLog(writer, records, window);
    };
  }

  async resetSession(options: ResetChatSessionOptions): Promise<void> {
    const records = readConversationLog(options.office);
    const lastMessageId = latestSyncMessageId(records, {
      sessionKey: isThreadSessionKey(options.sessionKey) ? options.sessionKey : null,
      isCommandText: this.isCommandText,
    });
    const sessionManager = await SessionStore.open(options.office, options.sessionKey);
    try {
      await sessionManager.reset();
      await sessionManager.appendCustomEntry(CHAT_SYNC_CUSTOM_TYPE, {
        resetAt: this.now().toISOString(),
        lastMessageId: lastMessageId ? lastMessageId : undefined,
      });
    } finally {
      await sessionManager.close();
    }
  }

  private async bootstrapTopLevelSession(options: ResolveChatSessionScopeOptions): Promise<void> {
    if (await SessionStore.exists(options.office, options.sessionKey)) return;
    const records = await sessionHistory(options);
    const bootstrapRecords = selectRecentTopLevelMessages(records, {
      recentDays: this.recentDays,
      maxMessages: this.maxTopLevelMessages,
      now: this.now(),
      excludeMessageId: options.currentMessageId,
      isCommandText: this.isCommandText,
    });
    await bootstrapSessionFromLog(
      options,
      bootstrapRecords,
      latestSyncMessageId(records, {
        sessionKey: null,
        excludeMessageId: options.currentMessageId,
        isCommandText: this.isCommandText,
      }),
    );
  }

  private async resolveThreadSessionScope(
    options: ResolveChatSessionScopeOptions,
  ): Promise<ResolvedSessionScope> {
    const threadId = extractSessionSuffix(options.sessionKey);
    const records = await sessionHistory(options);
    const threadRootMessage = buildThreadRootSeed(findLogRecordById(records, threadId)?.message);
    if (await SessionStore.exists(options.office, options.sessionKey)) {
      return { threadRootMessage };
    }
    const filter = {
      sessionKey: options.sessionKey,
      excludeMessageId: options.currentMessageId,
      isCommandText: this.isCommandText,
    };
    const threadRecords = selectExistingSessionSyncMessages(records, filter);
    const lastMessageId = latestSyncMessageId(records, filter);
    await bootstrapSessionFromLog(options, threadRecords, lastMessageId);
    return { threadRootMessage };
  }
}

async function sessionHistory({
  office,
  chat,
}: ResolveChatSessionScopeOptions): Promise<LogRecord[]> {
  if (!chat) return readConversationLog(office);
  const lines = await chat.read({ offset: 0, limit: Number.MAX_SAFE_INTEGER });
  return coalesceMessagingBotLogChunks(
    lines.map((line, index) => historyRecord(line, index, false)),
  );
}

function findLogRecordById(records: LogRecord[], messageId: string): LogRecord | undefined {
  for (let i = records.length - 1; i >= 0; i--) {
    if (records[i]?.message.ts === messageId) return records[i];
  }
  return undefined;
}

function selectRecentTopLevelMessages(
  records: LogRecord[],
  options: {
    recentDays: number;
    maxMessages: number;
    now: Date;
    excludeMessageId?: string;
    isCommandText: (text: string) => boolean;
  },
): LogRecord[] {
  return selectRecentMessages(
    recordsBeforeCurrentMessage(records, options.excludeMessageId).filter(
      (record) => !record.sessionAnswer && isTopLevelHistoryMessage(record.message, options),
    ),
    options,
  );
}

function selectRecentMessages(records: LogRecord[], options: HistoryWindow): LogRecord[] {
  const sinceMs = options.now.getTime() - options.recentDays * 24 * 60 * 60 * 1000;
  return records
    .filter((record) => isRecentHistoryMessage(record.message, sinceMs))
    .slice(-options.maxMessages);
}

function isTopLevelHistoryMessage(
  message: HistoryMessage,
  filter: RenderableMessageFilter,
): boolean {
  if (!isRenderableConversationMessage(message, filter)) return false;
  return !message.threadTs;
}

function isRecentHistoryMessage(message: HistoryMessage, sinceMs: number): boolean {
  if (!message.date) return true;
  const dateMs = new Date(message.date).getTime();
  return !Number.isFinite(dateMs) || dateMs >= sinceMs;
}

function selectExistingSessionSyncMessages(
  records: LogRecord[],
  options: RenderableMessageFilter & { sessionKey: string | null },
): LogRecord[] {
  const threadId = options.sessionKey ? extractSessionSuffix(options.sessionKey) : null;
  return dedupeAndSortRecords(
    recordsBeforeCurrentMessage(records, options.excludeMessageId).filter((record) => {
      if (record.sessionAnswer || !isRenderableConversationMessage(record.message, options))
        return false;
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

function latestSyncMessageId(
  records: LogRecord[],
  options: RenderableMessageFilter & { sessionKey: string | null },
): string | undefined {
  return selectExistingSessionSyncMessages(records, options).at(-1)?.message.ts;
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

async function bootstrapSessionFromLog(
  session: { office: Office; sessionKey: string },
  records: LogRecord[],
  lastMessageId = records.at(-1)?.message.ts,
): Promise<void> {
  const sessionManager = await SessionStore.open(session.office, session.sessionKey);
  try {
    await appendLogRecordsToSession(sessionManager, records, lastMessageId);
  } finally {
    await sessionManager.close();
  }
}

interface HistoryWindow {
  recentDays: number;
  maxMessages: number;
  now: Date;
}

async function syncSessionManagerFromLog(
  sessionManager: SyncChatSessionOptions["sessionManager"],
  records: LogRecord[],
  historyWindow: HistoryWindow,
): Promise<void> {
  if (records.length === 0) return;

  const existingEntries = await sessionManager.getEntries();
  const resetAt = getLatestChatSyncResetAt(existingEntries);
  const eligibleRecords = records.filter((record) => !resetAt || isAfterReset(record, resetAt));
  const lastSyncedMessageId = getLatestChatSyncMessageId(existingEntries);
  const lastSyncedIndex = lastSyncedMessageId
    ? eligibleRecords.findIndex((record) => record.message.ts === lastSyncedMessageId)
    : -1;
  const syncCandidates = selectRecentMessages(
    eligibleRecords.slice(lastSyncedIndex + 1),
    historyWindow,
  );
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
  const newRecords = syncCandidates.filter(
    (record) =>
      !representedIds.has(record.message.ts ?? "") &&
      (!record.message.isMessagingBot || !consumeRepresentedLogMessage(record, represented)),
  );
  if (newRecords.length === 0) return;

  const lastMessageId = syncCandidates.at(-1)?.message.ts;
  await appendLogRecordsToSession(sessionManager, newRecords, lastMessageId);
}

async function appendLogRecordsToSession(
  sessionManager: Pick<SessionStore, "appendEntries">,
  records: LogRecord[],
  lastMessageId: string | undefined,
): Promise<void> {
  await sessionManager.appendEntries([
    ...records.flatMap((record): ImportedSessionEntry[] => {
      const entry = buildHistorySessionEntry(record.message);
      return entry ? [entry] : [];
    }),
    {
      type: "custom",
      customType: CHAT_SYNC_CUSTOM_TYPE,
      data: { lastMessageId },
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

function getLatestChatSyncMessageId(entries: SessionEntry[]): string | undefined {
  const marker = entries.toReversed().find(isChatSyncMarker);
  const lastMessageId = isRecord(marker?.data) ? marker.data.lastMessageId : undefined;
  return typeof lastMessageId === "string" ? lastMessageId : undefined;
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

function consumeRepresentedLogMessage(record: LogRecord, counts: Map<string, number>): boolean {
  const comparable = comparableLogMessage(record.message);
  if (!comparable) return false;

  const asChatLine = `user:${comparable.slice(comparable.indexOf(":") + 1)}`;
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
  const content = entry.message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part.type === "text" && "text" in part ? part.text : ""))
    .join("\n");
}

const normalizeComparableText = stripHistoryLinePrefix;

function buildHistorySessionEntry(message: HistoryMessage): ImportedSessionEntry | null {
  const text = historyMessageText(message);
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

export function readConversationLog(office: Office): LogRecord[] {
  return coalesceMessagingBotLogChunks(
    readOfficeLog(office).map((row, index) =>
      historyRecord(
        {
          text: row.text ?? "",
          ts: row.ts,
          date: row.date,
          user: row.user,
          displayName: row.displayName ?? row.userName,
          threadTs: row.threadTs,
          isMessagingBot: row.isMessagingBot,
        },
        index,
        !!(row.isMessagingBot && row.sessionKey),
      ),
    ),
  );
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

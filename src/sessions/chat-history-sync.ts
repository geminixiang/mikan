import { contentText } from "@earendil-works/pi-ai";
import type { ImportedSessionEntry, SessionEntry } from "./types.js";
import { SessionStore } from "./session-store.js";
import {
  formatHistoryLine,
  stripHistoryLinePrefix,
  stripTriggerSignature,
} from "./history-line.js";
import { extractSessionSuffix, isThreadSessionKey, platformThreadOf } from "./session-key.js";
import { RUN_CAUSE_CUSTOM_TYPE } from "../runtime/types.js";
import type {
  ChatHistorySyncOptions,
  RegisterThreadSessionOptions,
  ResolveChatSessionScopeOptions,
  SyncChatSessionOptions,
  ThreadBootstrapWaitOptions,
  ReceiptRun,
  ResolvedSessionScope,
} from "../runtime/types.js";
import { isRecord } from "../unknown-values.js";

const CHAT_SYNC_CUSTOM_TYPE = "mikan.chat_sync";
const ASSISTANT_KEY_PREFIX = "assistant:";
const SESSION_ANSWER_MAX_CHARS = 4000;

type HistoryMessage = Awaited<ReturnType<ReceiptRun["chat"]["read"]>>[number];
interface LogRecord {
  index: number;
  message: HistoryMessage;
}

function historyMessage(line: HistoryMessage): HistoryMessage {
  const { text, sessionAnswer, ts, threadTs, date, user, displayName, isMessagingBot } = line;
  return {
    text,
    sessionAnswer,
    ts,
    threadTs: threadTs === ts ? undefined : threadTs,
    date,
    user,
    displayName,
    isMessagingBot,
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
    const { sessionKey } = options;
    const thread = isThreadSessionKey(sessionKey) ? sessionKey : undefined;
    let threadRootMessage = null;
    if (thread) {
      const root = extractSessionSuffix(thread);
      const log = await readConversationLog(options.chat);
      const seed = log.findLast(({ message }) => message.ts === root)?.message;
      if (seed)
        threadRootMessage = { text: seed.text, userName: seed.displayName, user: seed.user };
    }
    if (!(await SessionStore.historyExists(options.storage, sessionKey))) {
      const records = await this.readSelectedLog(options);
      await SessionStore.bootstrapHistory(options.storage, sessionKey, historyEntries(records));
    }
    return { threadRootMessage };
  }

  async syncSessionManager(options: SyncChatSessionOptions): Promise<void> {
    const apply = await this.readSessionUpdate(options);
    await apply(options.sessionManager);
  }

  async readSessionUpdate(options: Omit<SyncChatSessionOptions, "sessionManager">) {
    const records = await this.readSelectedLog(options);
    let consumed = false;
    return async function apply(writer: SyncChatSessionOptions["sessionManager"]) {
      if (arguments.length !== 1 || consumed)
        throw new Error("Invalid or consumed chat history update");
      consumed = true;
      await syncSessionManagerFromLog(writer, records);
    };
  }

  private async readSelectedLog({
    chat,
    sessionKey,
    currentMessageId,
  }: Omit<SyncChatSessionOptions, "sessionManager">) {
    const thread = isThreadSessionKey(sessionKey) ? sessionKey : undefined;
    const records = await readConversationLog(chat, thread ?? true);
    const root = thread && extractSessionSuffix(thread);
    const current = currentMessageId
      ? records.findLast(({ message }) => message.ts === currentMessageId)
      : undefined;
    const byKey = new Map<string, LogRecord>();
    for (const record of records) {
      const { index, message } = record;
      if (current && index >= current.index) break;
      if (currentMessageId && message.ts === currentMessageId) continue;
      if (!message.isMessagingBot && this.isCommandText(message.text ?? "")) continue;
      if (!message.text?.trim()) continue;
      if (root ? message.ts !== root && message.threadTs !== root : message.threadTs) continue;
      byKey.set(message.ts ?? `line:${index}`, record);
    }
    const time = (r: LogRecord) => parseMessageTimestamp(r.message) ?? r.index;
    return [...byKey.values()].toSorted((a, b) => time(a) - time(b) || a.index - b.index);
  }
}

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
  const records: LogRecord[] = [];
  for (const [index, line] of lines.entries()) {
    const message = historyMessage(line);
    const previous = records.at(-1);
    if (
      previous?.message.isMessagingBot === true &&
      message.isMessagingBot === true &&
      message.ts &&
      previous.message.ts === message.ts &&
      previous.message.threadTs === message.threadTs &&
      previous.message.user === message.user
    ) {
      previous.message = { ...previous.message, text: previous.message.text + message.text };
    } else {
      records.push({ index, message });
    }
  }
  return records;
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
  let unnumberedAfter = 0;
  for (let index = unsynced.length - 1; index >= 0; index--) {
    const { message } = unsynced[index]!;
    if (message.ts) return { lastMessageId: message.ts, unnumberedAfter };
    if (!message.isMessagingBot) unnumberedAfter++;
  }
  return { lastMessageId: previousMessageId, unnumberedAfter };
}

async function syncSessionManagerFromLog(
  sessionManager: SyncChatSessionOptions["sessionManager"],
  records: LogRecord[],
): Promise<void> {
  if (records.length === 0) return;

  const entries = await sessionManager.getEntries();
  const { resetAt, began, lastMessageId, unnumberedAfter } = syncPosition(entries);
  const eligible = resetAt
    ? records.filter(({ message }) => (dateMillis(message.date) ?? -Infinity) >= resetAt)
    : records;
  const cursor = lastMessageId
    ? eligible.findIndex(({ message }) => message.ts === lastMessageId)
    : -1;
  const last = eligible[cursor];
  const unsynced = eligible.slice(cursor + 1);
  const syncCandidates = eligible.filter(({ index, message }, position) => {
    if (position > cursor) return true;
    if (!message.ts || !last || index <= last.index) return false;
    return message.sessionAnswer || (parseMessageTimestamp(message) ?? -Infinity) >= began;
  });
  if (!syncCandidates.length) return;

  const { ids, counts } = representedMessages(entries);
  const skip = lastMessageId && !last ? 0 : unnumberedAfter;
  const alreadyAdded = new Set(unnumberedFromPeople(unsynced).slice(0, skip));
  const newRecords = syncCandidates.filter((record) => {
    const { message } = record;
    if (ids.has(message.ts ?? "")) return false;
    if (message.isMessagingBot) return !consumeRepresentedBotMessage(message, counts);
    return !alreadyAdded.has(record);
  });
  if (newRecords.length === 0) return;

  await sessionManager.appendEntries(
    historyEntries(newRecords, markAfter(unsynced, lastMessageId)),
  );
}

function historyEntries(records: LogRecord[], mark = markAfter(records)): ImportedSessionEntry[] {
  const entries: ImportedSessionEntry[] = [];
  for (const { message } of records) {
    const { line: text } = historyMessageText(message);
    if (!text) continue;
    const line = formatHistoryLine({
      date: message.date ? new Date(message.date) : undefined,
      userName: message.displayName || message.user,
      text,
    });
    entries.push({
      type: "message",
      message: {
        role: "user",
        content: [{ type: "text", text: line }],
        timestamp: parseMessageTimestamp(message) ?? Date.now(),
      },
      history: { messageId: message.ts ?? null },
    });
  }
  entries.push({
    type: "custom",
    customType: CHAT_SYNC_CUSTOM_TYPE,
    data: mark,
    timestamp: Date.now(),
  });
  return entries;
}

function syncPosition(entries: SessionEntry[]) {
  let began = Infinity;
  let data: Record<string, unknown> = {};
  let resetAt: number | undefined;
  for (const entry of entries) {
    if (entry.type === "message") began = Math.min(began, entry.timestamp);
    if (entry.type !== "custom" || entry.customType !== CHAT_SYNC_CUSTOM_TYPE) continue;
    data = isRecord(entry.data) ? entry.data : {};
    if (typeof data.resetAt === "string") resetAt = dateMillis(data.resetAt) ?? resetAt;
  }
  return {
    began,
    resetAt,
    lastMessageId: typeof data.lastMessageId === "string" ? data.lastMessageId : undefined,
    unnumberedAfter: Number.isSafeInteger(data.unnumberedAfter) ? Number(data.unnumberedAfter) : 0,
  };
}

function representedMessages(entries: SessionEntry[]) {
  const ids = new Set<string>();
  const counts = new Map<string, number>();
  for (const [index, entry] of entries.entries()) {
    if (entry.type === "message") {
      if (entry.history?.messageId) ids.add(entry.history.messageId);
      const { role } = entry.message;
      if (role !== "user" && role !== "assistant") continue;
      if (!("content" in entry.message)) continue;
      const raw = contentText(entry.message.content);
      const text = stripHistoryLinePrefix(role === "assistant" ? stripTriggerSignature(raw) : raw);
      if (!text) continue;
      const key = `${role}:${text}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    } else if (entry.type === "custom" && isRecord(entry.data)) {
      if (entry.customType === RUN_CAUSE_CUSTOM_TYPE) {
        const input = entries[index + 1];
        if (input?.type !== "message" || input.message.role !== "user" || input.history) continue;
        if (typeof entry.data.messageId === "string") ids.add(entry.data.messageId);
      } else if (
        entry.customType === CHAT_SYNC_CUSTOM_TYPE &&
        typeof entry.data.lastMessageId === "string"
      ) {
        ids.add(entry.data.lastMessageId);
      }
    }
  }
  return { ids, counts };
}

function consumeRepresentedBotMessage(
  message: HistoryMessage,
  counts: Map<string, number>,
): boolean {
  const { visible, line } = historyMessageText(message);
  if (!visible) return false;
  const posted = stripHistoryLinePrefix(visible);
  const comparable = ASSISTANT_KEY_PREFIX + posted;
  const asChatLine = `user:${stripHistoryLinePrefix(line)}`;
  const key = counts.get(comparable)
    ? comparable
    : (presentedAnswerKey(posted, counts) ?? (counts.get(asChatLine) ? asChatLine : undefined));
  if (!key) return false;
  counts.set(key, (counts.get(key) ?? 0) - 1);
  return true;
}

function presentedAnswerKey(posted: string, counts: Map<string, number>): string | undefined {
  for (const [key, count] of counts) {
    if (count <= 0 || !key.startsWith(ASSISTANT_KEY_PREFIX)) continue;
    const answer = key.slice(ASSISTANT_KEY_PREFIX.length);
    if (posted.endsWith(`\n\n${answer}`)) return key;
  }
  return undefined;
}

function historyMessageText(message: HistoryMessage) {
  const text = message.text?.trim() ?? "";
  const visible = message.isMessagingBot ? stripTriggerSignature(text) : text;
  return { visible, line: message.sessionAnswer ? quotedSessionAnswer(visible) : visible };
}

function dateMillis(date: string | undefined): number | undefined {
  if (!date) return undefined;
  const ms = new Date(date).getTime();
  return Number.isFinite(ms) ? ms : undefined;
}

function parseMessageTimestamp(message: HistoryMessage): number | undefined {
  const date = dateMillis(message.date);
  if (date !== undefined || !message.ts) return date;
  const ms = Number(message.ts) * 1000;
  return Number.isFinite(ms) ? ms : undefined;
}

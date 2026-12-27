import type { pinOfficeChat } from "./chat-file.js";

type ChatLine = Readonly<{ text: string; ts?: string }>;
type Bounds = Readonly<{
  offset: number;
  limit: number;
  omitSessionAnswers?: true;
  omitAnswersOf?: string;
}>;
export interface BoundChat {
  append(entry: ChatLine): Promise<void>;
  read(range: Bounds): Promise<readonly ReturnType<typeof historyLine>[]>;
}

function field(object: unknown, key: string) {
  if (!object || typeof object !== "object" || !Object.hasOwn(object, key)) return undefined;
  return Object.getOwnPropertyDescriptor(object, key)?.value;
}
function stringField(row: unknown, key: string): string | undefined {
  const value: unknown = field(row, key);
  return typeof value === "string" ? value : undefined;
}
function answeringSession(row: unknown): string | undefined {
  return field(row, "isMessagingBot") === true
    ? stringField(row, "sessionKey") || undefined
    : undefined;
}
function threadOf(sessionKey: string): string | undefined {
  const separator = sessionKey.indexOf(":");
  return separator === -1 ? undefined : sessionKey.slice(separator + 1);
}
function keepsLine(row: unknown, omitAll: boolean, own: string | undefined): boolean {
  const session = answeringSession(row);
  if (session === undefined) return true;
  if (omitAll) return false;
  if (own === undefined) return true;
  if (session === own) return false;
  const thread = threadOf(own);
  return (
    thread !== undefined &&
    (stringField(row, "ts") === thread || stringField(row, "threadTs") === thread)
  );
}
function historyLine(row: unknown, text: string, marksSessionAnswers: boolean) {
  const bot: unknown = field(row, "isMessagingBot");
  return Object.freeze({
    text,
    ...(marksSessionAnswers ? { sessionAnswer: answeringSession(row) !== undefined } : {}),
    ts: stringField(row, "ts"),
    threadTs: stringField(row, "threadTs"),
    date: stringField(row, "date"),
    user: stringField(row, "user"),
    displayName: stringField(row, "displayName") ?? stringField(row, "userName"),
    isMessagingBot: typeof bot === "boolean" ? bot : undefined,
  });
}
export function bindChat(
  file: ReturnType<typeof pinOfficeChat> | undefined,
  current: () => { occurrence?: string; threadId?: string; sessionKey?: string },
): BoundChat {
  return Object.freeze({
    async append(entry: ChatLine) {
      const text: unknown = field(entry, "text");
      const ts: unknown = field(entry, "ts");
      if (
        arguments.length !== 1 ||
        typeof text !== "string" ||
        (ts !== undefined && typeof ts !== "string") ||
        Reflect.ownKeys(entry).length !== (Object.hasOwn(entry, "ts") ? 2 : 1) ||
        !file
      )
        throw new Error("Invalid chat entry");
      const receipt = current();
      file.append(
        `${JSON.stringify({ text, ts, date: new Date().toISOString(), threadTs: receipt.threadId, replyTo: receipt.occurrence, sessionKey: receipt.sessionKey, isMessagingBot: true })}\n`,
      );
    },
    async read(range: Bounds) {
      const offset = field(range, "offset"),
        limit = field(range, "limit");
      const omitSessionAnswers = field(range, "omitSessionAnswers") === true;
      const named: unknown = field(range, "omitAnswersOf");
      const own = typeof named === "string" && named ? named : undefined;
      const filtered = omitSessionAnswers || named !== undefined;
      if (
        arguments.length !== 1 ||
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        !Number.isSafeInteger(limit) ||
        limit < 0 ||
        (named !== undefined && (own === undefined || omitSessionAnswers)) ||
        Reflect.ownKeys(range).length !== (filtered ? 3 : 2) ||
        !file
      )
        throw new Error("Invalid chat range");
      const admitted = current().sessionKey;
      if (own !== undefined && admitted !== undefined && admitted !== own)
        throw new Error("Foreign session answers");
      const lines: ReturnType<typeof historyLine>[] = [];
      let skipped = 0;
      for (const line of file.read().split("\n")) {
        if (lines.length >= limit) break;
        try {
          const row: unknown = JSON.parse(line);
          if (!keepsLine(row, omitSessionAnswers, own)) continue;
          const text = stringField(row, "text");
          if (text !== undefined && skipped++ >= offset)
            lines.push(historyLine(row, text, own !== undefined));
        } catch {
          continue;
        }
      }
      return Object.freeze(lines);
    },
  });
}

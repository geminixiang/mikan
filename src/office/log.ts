import { parseJsonValue } from "../file-guards.js";
import { OFFICE_LOG_FILENAME, workspaceFiles } from "./index.js";
import * as log from "../log.js";
import type { ConversationLogMessage, PlatformName, RunAnswer } from "./types.js";
import { errorMessage, isRecord } from "../unknown-values.js";
import type { Office } from "./types.js";

export interface BotResponseLogEntry {
  text: string;
  ts: string;
  threadTs?: string;
  answer?: RunAnswer;
  platform?: PlatformName;
  slackBlocks?: object[];
  suggestions?: readonly string[];
}

export function appendMatchingBotChunk(
  previous: ConversationLogMessage,
  current: ConversationLogMessage,
): boolean {
  if (
    previous.isMessagingBot !== true ||
    current.isMessagingBot !== true ||
    !previous.ts ||
    previous.ts !== current.ts ||
    previous.threadTs !== current.threadTs ||
    previous.user !== current.user
  )
    return false;
  previous.text = `${previous.text ?? ""}${current.text ?? ""}`;
  return true;
}

export function appendOfficeLog(office: Office, entry: ConversationLogMessage): void {
  office.ensure();
  workspaceFiles(office.workspace).chat.append(
    `${office.key}/${OFFICE_LOG_FILENAME}`,
    Buffer.from(`${JSON.stringify(entry)}\n`),
  );
}

export function appendBotResponseLog(office: Office, response: BotResponseLogEntry): void {
  const { text, ts, threadTs, answer, platform, slackBlocks, suggestions } = response;
  appendOfficeLog(office, {
    date: new Date().toISOString(),
    ts,
    threadTs: threadTs || undefined,
    user: "bot",
    text,
    attachments: [],
    isMessagingBot: true,
    platform,
    slackBlocks,
    suggestions,
    ...answer,
  });
}

export function readOfficeLog(office: Office): ConversationLogMessage[] {
  const bytes = workspaceFiles(office.workspace).chat.read(`${office.key}/${OFFICE_LOG_FILENAME}`);
  if (bytes === undefined) return [];
  const raw = Buffer.from(bytes).toString("utf8");
  const entries: ConversationLogMessage[] = [];
  for (const [index, line] of raw.split("\n").entries()) {
    if (!line.trim()) continue;
    const entry = parseLogLine(line, office.logPath, index + 1);
    if (entry) entries.push(withoutOwnThread(entry));
  }
  return entries;
}

function withoutOwnThread(entry: ConversationLogMessage): ConversationLogMessage {
  if (entry.threadTs === undefined || entry.threadTs !== entry.ts) return entry;
  const { threadTs: _ownThread, ...topLevel } = entry;
  return topLevel;
}

function parseLogLine(
  line: string,
  logPath: string,
  lineNumber: number,
): ConversationLogMessage | undefined {
  try {
    return parseJsonValue(
      line,
      (value): value is ConversationLogMessage => isRecord(value),
      (detail, kind) => (kind === "shape" ? "expected a JSON object" : detail),
    );
  } catch (err) {
    log.logWarning(`Skipping malformed log entry at ${logPath}:${lineNumber}`, errorMessage(err));
    return undefined;
  }
}

import { open, rm } from "node:fs/promises";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import type { BindNoticeTarget, MessagingEventHandler } from "../runtime/types.js";
import type { OfficeAddress, PlatformName } from "../office/types.js";
import { sameOffice } from "../office/index.js";
import { resolveChatSessionKey, scheduledRunEventOf } from "../sessions/session-key.js";
import * as log from "../log.js";
import { reportUserFacingError } from "../observability/index.js";
import type {
  ChatResponseErrorContext,
  RetryOptions,
  ResolveStopTargetInput,
  NativeEvent,
  QueueAdmission,
} from "./types.js";

export function responseContext(
  event: NativeEvent,
  sessionKey: string,
  responseMessageId: string | number | null,
) {
  return {
    platform: event.address.platform,
    conversationId: event.address.conversationId,
    messageId: event.ts,
    sessionKey,
    responseMessageId,
    conversationKind: event.conversationKind,
  };
}

export function reportChatResponseError(context: ChatResponseErrorContext): void {
  reportUserFacingError(new Error("Chat response failed"), {
    domain: "chat_platform",
    surface: "chat_response",
    operation: context.operation,
    severity: context.operation === "set_working" ? "warning" : "error",
    platform: context.platform,
    context: {
      conversationId: context.conversationId,
      channelId: context.channelId,
      chatId: context.chatId,
      messageId: context.messageId,
      sessionKey: context.sessionKey,
      responseMessageId: context.responseMessageId,
      threadTs: context.threadTs,
      replyTargetId: context.replyTargetId,
      replyToId: context.replyToId,
      conversationKind: context.conversationKind,
      isThreaded: context.isThreaded,
      ...context.extra,
    },
  });
}

export function persistentTopLevelSessionKey(event: NativeEvent): string {
  return (
    event.sessionKey ??
    resolveChatSessionKey({
      conversationId: event.address.conversationId,
      conversationKind: event.conversationKind,
      threadTs: event.thread_ts,
    })
  );
}

export class MessagingIntakeTracker {
  private accepting = true;
  private active = new Set<Promise<void>>();

  constructor(private readonly name: Capitalize<PlatformName>) {}

  run(work: () => Promise<void> | void): Promise<void> {
    if (!this.accepting) return Promise.resolve();
    let result: Promise<void> | void;
    try {
      result = work();
    } catch (error) {
      result = Promise.reject(error);
    }
    const task = Promise.resolve(result).catch(() => {
      log.logWarning(`${this.name} intake failed`);
    });
    this.active.add(task);
    return task.finally(() => this.active.delete(task));
  }

  async close(): Promise<void> {
    this.accepting = false;
    await Promise.allSettled(this.active);
  }
}

const MAX_PENDING_EVENTS = 5;

interface PendingWork {
  run: () => Promise<void>;
  next?: PendingWork;
}

export class MessagingEventQueue {
  private first?: PendingWork;
  private last?: PendingWork;
  private pending = 0;
  private processing = false;
  private accepting = true;
  private drainWaiters: Array<() => void> = [];

  constructor(
    private readonly name: string = "",
    private readonly retire?: () => void,
  ) {}

  enqueue(work: () => Promise<void>): boolean {
    return this.admit(work) !== "closed";
  }

  admit(work: () => Promise<void>): QueueAdmission {
    if (!this.accepting) return "closed";
    if (this.processing) {
      const entry = { run: work };
      if (this.last) this.last.next = entry;
      else this.first = entry;
      this.last = entry;
      this.pending++;
      return "waiting";
    }
    void this.drain(work);
    return "started";
  }

  offerNotice(commit: () => Promise<void>) {
    if (!this.accepting) return "closed" as const;
    if (this.pending >= MAX_PENDING_EVENTS) return "full" as const;
    this.enqueue(commit);
    return "accepted" as const;
  }

  close(): Promise<void> {
    this.accepting = false;
    if (!this.processing) return Promise.resolve();
    return new Promise((resolve) => this.drainWaiters.push(resolve));
  }

  private take() {
    const entry = this.first;
    if (!entry) return;
    this.first = entry.next;
    if (!this.first) this.last = undefined;
    this.pending--;
    return entry.run;
  }

  private async drain(first: () => Promise<void>): Promise<void> {
    this.processing = true;
    for (let work: typeof first | undefined = first; work; work = this.take()) {
      try {
        await work();
      } catch {
        log.logWarning(`${this.name ? this.name + " " : ""}queue error`);
      }
    }
    this.processing = false;
    if (this.retire) {
      this.accepting = false;
      this.retire();
    }
    for (const resolve of this.drainWaiters.splice(0)) resolve();
  }
}

interface NoticeTransportOptions {
  installation?(): string | null | undefined;
  platform: OfficeAddress["platform"];
  closed(): boolean;
  kind(channel: string): "direct" | "shared";
  post(channel: string, text: string): Promise<unknown>;
  postInThread?(channel: string, thread: string, text: string): Promise<unknown>;
  postReply?(channel: string, parent: string, text: string): Promise<unknown>;
}
export class MessagingQueueMap {
  noticeTarget(options: NoticeTransportOptions): BindNoticeTarget {
    const { platform, closed, kind, post, postInThread, postReply, installation } = options;
    return (inspect) => (actual) => {
      const route = inspect(actual);
      if (!route || route.address.platform !== platform || closed()) return undefined;
      const { thread, sessionKey, parentMessageId } = route;
      if ((thread && !postInThread) || (parentMessageId && !postReply)) return undefined;
      const channel = route.address.conversationId;
      const generation = this.generation;
      return {
        installation: installation?.() ?? undefined,
        kind: kind(channel),
        offer: (commit) =>
          closed() || generation !== this.generation
            ? "closed"
            : this.get(sessionKey).offerNotice(commit),
        reply: (text) => {
          if (thread && postInThread) return postInThread(channel, thread, text);
          if (parentMessageId && postReply) return postReply(channel, parentMessageId, text);
          return post(channel, text);
        },
      };
    };
  }

  private readonly queues = new Map<string, MessagingEventQueue>();
  private generation = 0;

  constructor(
    private readonly name: string,
    private readonly closesNewQueues: () => boolean = () => false,
  ) {}

  get(key: string): MessagingEventQueue {
    let queue = this.queues.get(key);
    if (!queue) {
      queue = new MessagingEventQueue(this.name, () => this.queues.delete(key));
      if (this.closesNewQueues()) void queue.close();
      else this.queues.set(key, queue);
    }
    return queue;
  }

  async close(): Promise<void> {
    this.generation++;
    await Promise.all([...this.queues.values()].map((queue) => queue.close()));
  }
}

export async function withRetry<T>(fn: () => Promise<T>, opts: RetryOptions): Promise<T> {
  const maxAttempts = opts.maxAttempts ?? 3;
  const baseDelayMs = opts.baseDelayMs ?? 1000;
  let lastError: Error | undefined;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));

      if (attempt === maxAttempts - 1 || !opts.isRateLimited(lastError)) throw lastError;

      const delay = baseDelayMs * Math.pow(2, attempt);
      log.logWarning(`Retrying after error in ${delay}ms (attempt ${attempt + 1}/${maxAttempts})`);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  throw lastError;
}

export function codePointEnd(text: string, end: number) {
  if (end === 0) return 0;
  return text.codePointAt(end - 1)! > 0xffff || text.startsWith("\r\n", end - 1) ? end - 1 : end;
}

export function splitText(
  text: string,
  limit: number,
  formatContinuation: (partNum: number) => string,
  partEnd = codePointEnd,
): string[] {
  if (text.length <= limit) return [text];
  const parts: string[] = [];
  let remaining = text;
  while (remaining.length > 0) {
    const partNum = parts.length + 1;
    const suffixReserve = formatContinuation(partNum).length + 8;
    const chunkLimit = Math.max(2, limit - suffixReserve);
    const end = partEnd(remaining, Math.min(chunkLimit, remaining.length));
    const chunk = remaining.slice(0, end);
    remaining = remaining.slice(end);
    const suffix = remaining.length > 0 ? `\n${formatContinuation(partNum)}` : "";
    parts.push(chunk + suffix);
  }
  return parts;
}

function runningSessionKeys(handler: MessagingEventHandler, address: OfficeAddress) {
  return handler
    .getRunningSessions()
    .filter((session) => sameOffice(session.address, address))
    .map((session) => session.sessionKey);
}

export function resolveStopTarget(input: ResolveStopTargetInput): string | null {
  const { handler, address, sessionKey } = input;

  if (sessionKey && handler.isRunning(address, sessionKey)) return sessionKey;
  if (handler.isRunning(address, address.conversationId)) return address.conversationId;
  const topLevel = sessionKey === undefined || sessionKey === address.conversationId;
  const scheduledRun = runningSessionKeys(handler, address).some(
    (key) => scheduledRunEventOf(key) !== undefined,
  );
  return topLevel && scheduledRun ? address.conversationId : null;
}

export function resolveOnlyScopedStopTarget(
  handler: MessagingEventHandler,
  address: OfficeAddress,
): string | null {
  const runningScopes = runningSessionKeys(handler, address).filter((key) =>
    key.startsWith(`${address.conversationId}:`),
  );

  return runningScopes.length === 1 ? (runningScopes[0] ?? null) : null;
}

export const MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024;

export class AttachmentRejectedError extends Error {}

function attachmentLimitError(maxBytes: number): AttachmentRejectedError {
  return new AttachmentRejectedError(`exceeds the ${maxBytes}-byte attachment limit`);
}

export async function writeResponseToFile(
  response: Response,
  destPath: string,
  maxBytes: number = MAX_ATTACHMENT_BYTES,
): Promise<void> {
  const declaredLength = Number(response.headers.get("content-length"));
  if (declaredLength > maxBytes) {
    await response.body?.cancel();
    throw attachmentLimitError(maxBytes);
  }
  let received = 0;
  const limit = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      received += chunk.length;
      callback(received > maxBytes ? attachmentLimitError(maxBytes) : null, chunk);
    },
  });
  const file = await open(destPath, "wx").catch(async (error) => {
    await response.body?.cancel().catch(() => undefined);
    throw error;
  });
  try {
    const body = response.body
      ? Readable.fromWeb(response.body as WebReadableStream<Uint8Array>)
      : Readable.from([]);
    await pipeline(body, limit, file.createWriteStream());
  } catch (error) {
    await file.close();
    await rm(destPath, { force: true });
    throw error;
  }
}

export async function downloadUrlToFile(url: string, destPath: string): Promise<void> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}: ${response.statusText}`);
  }
  await writeResponseToFile(response, destPath);
}

const SHORT_NAME_TO_UNICODE_EMOJI: Record<string, string> = {
  saluting_face: "\u{1FAE1}",
  hourglass_flowing_sand: "\u{23F3}",
  eyes: "\u{1F440}",
  white_check_mark: "\u{2705}",
  "+1": "\u{1F44D}",
  thumbsup: "\u{1F44D}",
  "-1": "\u{1F44E}",
  thumbsdown: "\u{1F44E}",
  heart: "\u{2764}",
  tada: "\u{1F389}",
  rocket: "\u{1F680}",
};

export function shortNameToUnicodeEmoji(emoji: string): string {
  const name = emoji.replace(/^:|:$/g, "");
  return SHORT_NAME_TO_UNICODE_EMOJI[name] ?? emoji;
}

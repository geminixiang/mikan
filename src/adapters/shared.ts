import { createWriteStream } from "node:fs";
import { rm } from "node:fs/promises";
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
  ChatResponseErrorReporter,
  RetryOptions,
  ResolveStopTargetInput,
  NativeEvent,
  QueueAdmission,
} from "./types.js";

export function createChatResponseErrorReporter(
  resolve: () => Omit<ChatResponseErrorContext, "operation" | "extra">,
): ChatResponseErrorReporter {
  return (_err, operation, extra) => {
    reportChatResponseError({ ...resolve(), operation, extra });
  };
}

function reportChatResponseError(context: ChatResponseErrorContext): void {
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

export class MessagingEventQueue {
  private queue: Array<() => Promise<void>> = [];
  private processing = false;
  private accepting = true;
  private drainWaiters: Array<() => void> = [];

  constructor(private readonly name: string = "") {}

  enqueue(work: () => Promise<void>): boolean {
    return this.admit(work) !== "closed";
  }

  admit(work: () => Promise<void>): QueueAdmission {
    if (!this.accepting) return "closed";
    const admission = this.processing || this.queue.length > 0 ? "waiting" : "started";
    this.queue.push(work);
    this.processNext();
    return admission;
  }

  size(): number {
    return this.queue.length;
  }

  offerNotice(commit: () => Promise<void>) {
    if (!this.accepting) return "closed" as const;
    if (this.queue.length >= MAX_PENDING_EVENTS) return "full" as const;
    this.enqueue(commit);
    return "accepted" as const;
  }

  close(): Promise<void> {
    this.accepting = false;
    if (!this.processing && this.queue.length === 0) return Promise.resolve();
    return new Promise((resolve) => this.drainWaiters.push(resolve));
  }

  private async processNext(): Promise<void> {
    if (this.processing || this.queue.length === 0) return;
    this.processing = true;
    const work = this.queue.shift()!;
    try {
      await work();
    } catch {
      log.logWarning(`${this.name ? this.name + " " : ""}queue error`);
    }
    this.processing = false;
    if (this.queue.length > 0) {
      this.processNext();
      return;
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
}
export class MessagingQueueMap {
  noticeTarget({
    platform,
    closed,
    kind,
    post,
    postInThread,
    installation,
  }: NoticeTransportOptions): BindNoticeTarget {
    return (inspect) => (actual) => {
      const route = inspect(actual);
      if (
        !route ||
        route.address.platform !== platform ||
        closed() ||
        (route.thread && !postInThread)
      )
        return undefined;
      const channel = route.address.conversationId,
        thread = route.thread,
        queue = this.get(route.sessionKey);
      return {
        installation: installation?.() ?? undefined,
        kind: kind(channel),
        offer: (commit) => (closed() ? "closed" : queue.offerNotice(commit)),
        reply: (text) =>
          thread && postInThread ? postInThread(channel, thread, text) : post(channel, text),
      };
    };
  }

  private readonly queues = new Map<string, MessagingEventQueue>();

  constructor(
    private readonly name: string,
    private readonly closesNewQueues: () => boolean = () => false,
  ) {}

  get(key: string): MessagingEventQueue {
    let queue = this.queues.get(key);
    if (!queue) {
      queue = new MessagingEventQueue(this.name);
      if (this.closesNewQueues()) void queue.close();
      this.queues.set(key, queue);
    }
    return queue;
  }

  async close(): Promise<void> {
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

      const isLastAttempt = attempt === maxAttempts - 1;
      if (isLastAttempt || !opts.isRateLimited(lastError)) {
        throw lastError;
      }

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
  let partNum = 1;
  while (remaining.length > 0) {
    const suffixReserve = formatContinuation(partNum).length + 8;
    const chunkLimit = Math.max(2, limit - suffixReserve);
    const end = partEnd(remaining, Math.min(chunkLimit, remaining.length));
    const chunk = remaining.slice(0, end);
    remaining = remaining.slice(end);
    const suffix = remaining.length > 0 ? `\n${formatContinuation(partNum)}` : "";
    parts.push(chunk + suffix);
    partNum++;
  }
  return parts;
}

export function resolveStopTarget(input: ResolveStopTargetInput): string | null {
  const { handler, address, sessionKey } = input;

  if (sessionKey && handler.isRunning(address, sessionKey)) return sessionKey;
  if (handler.isRunning(address, address.conversationId)) return address.conversationId;
  const topLevel = sessionKey === undefined || sessionKey === address.conversationId;
  const scheduledRun = handler
    .getRunningSessions()
    .some(
      (session) =>
        sameOffice(session.address, address) &&
        scheduledRunEventOf(session.sessionKey) !== undefined,
    );
  return topLevel && scheduledRun ? address.conversationId : null;
}

export function resolveOnlyScopedStopTarget(
  handler: MessagingEventHandler,
  address: OfficeAddress,
): string | null {
  const runningScopes = handler
    .getRunningSessions()
    .filter((session) => sameOffice(session.address, address))
    .map((session) => session.sessionKey)
    .filter((key) => key.startsWith(`${address.conversationId}:`));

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
  if (!response.body) {
    await pipeline(Readable.from([]), createWriteStream(destPath, { flags: "wx" }));
    return;
  }
  let received = 0;
  const limit = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      received += chunk.length;
      callback(received > maxBytes ? attachmentLimitError(maxBytes) : null, chunk);
    },
  });
  try {
    await pipeline(
      Readable.fromWeb(response.body as WebReadableStream<Uint8Array>),
      limit,
      createWriteStream(destPath, { flags: "wx" }),
    );
  } catch (error) {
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

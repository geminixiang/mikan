import { isJobRunId } from "../../events/jobs.js";
import type { ConversationResponder } from "../../runtime/types.js";
import * as log from "../../log.js";
import { createProgressiveRenderer } from "../progressive-renderer.js";
import { codePointEnd, splitText } from "../shared.js";
import type { HandleTooLongInput } from "../types.js";
import { buildMrkdwnContextBlock, italicizeLines } from "./bot.js";
import type {
  SlackAdapterOptions,
  SlackEvent,
  SlackAdapterSessionPlan,
  SlackResponderBot,
} from "./types.js";
import { SLACK_ACTION_TS_PREFIX } from "./session.js";
import { renderSlackBlocks } from "./blocks.js";
import { normalizeSlackCurrencyBold } from "./markdown.js";
import { errorMessage } from "../../unknown-values.js";

import { responseParts } from "../response-parts.js";
const { maxLength: MAX_MAIN_LENGTH, formatContinuation: formatSlackContinuation } =
  responseParts.slack;

const MAX_THREAD_LENGTH = 20000;
export function slackDiagnosticParts(text: string) {
  return splitText(text, MAX_THREAD_LENGTH, formatSlackContinuation);
}
const FALLBACK_MAIN_LENGTH = 3000;
const WORKING_INDICATOR = "\n\n...";
const TRUNCATION_NOTE_INCREMENTAL =
  "\n\n_(message truncated, ask me to elaborate on specific parts)_";

function isSlackMsgTooLong(err: unknown): boolean {
  const data = (err as { data?: { error?: string } } | undefined)?.data;
  const message = errorMessage(err);
  return data?.error === "msg_too_long" || message.includes("msg_too_long");
}

function truncationCut(text: string, limit: number): number {
  if (text.length <= limit) return text.length;
  const lastBreak = text.lastIndexOf("\n", limit);
  return codePointEnd(text, lastBreak > limit * 0.75 ? lastBreak : limit);
}

function fallbackLongSlackText(
  text: string,
  overflowLink?: string,
  prefixLength = FALLBACK_MAIN_LENGTH,
): { text: string; cut: number } {
  const suffix = overflowLink
    ? `\n\n_(message too long for Slack; continued in thread; session view: <${overflowLink}|open>)_`
    : "\n\n_(message too long for Slack; continued in thread)_";
  const cut = truncationCut(text, prefixLength);
  return { text: `${text.slice(0, cut)}${suffix}`, cut };
}

async function postSlackTextWithFallback(
  post: (text: string) => Promise<void>,
  text: string,
  overflowLink?: string,
): Promise<{ text: string; prefixLength: number }> {
  let prefixLength = FALLBACK_MAIN_LENGTH;
  for (;;) {
    const fallback = fallbackLongSlackText(text, overflowLink, prefixLength);
    try {
      await post(fallback.text);
      return { text: fallback.text, prefixLength: fallback.cut };
    } catch (err) {
      if (!isSlackMsgTooLong(err)) throw err;
      if (prefixLength === 0) throw err;
      prefixLength = Math.max(0, Math.floor(prefixLength / 2));
    }
  }
}

function closeOpenFences(text: string): string {
  let openMarker: string | null = null;
  for (const line of text.split("\n")) {
    const marker = line.match(/^\s*(`{3,}|~{3,})/)?.[1];
    if (marker === undefined) continue;
    if (openMarker === null) openMarker = marker;
    else if (marker[0] === openMarker[0] && marker.length >= openMarker.length) openMarker = null;
  }
  return openMarker ? `${text}\n${openMarker}` : text;
}

function needsCanonicalRender(text: string): boolean {
  if (normalizeSlackCurrencyBold(text) !== text) return true;
  return renderSlackBlocks(text).blocks.some((block) => block.type === "table");
}

interface SlackResponseLifecycleOptions {
  history: SlackAdapterOptions["history"];
  event: SlackEvent;
  slack: SlackResponderBot;
  sessionPlan: SlackAdapterSessionPlan;
  replyInThread: boolean;
  eventFilename: string | undefined;
}

class SlackResponseLifecycle {
  private assistantStatusFailureWarned = false;
  private statusEnded = false;
  private statusRequested = false;
  private pendingContinuation = "";
  private continuationAnchor: string | null = null;
  private continuationSent = "";
  private shownSuggestions: readonly string[] | undefined;

  constructor(private readonly context: SlackResponseLifecycleOptions) {}

  errorContext(responseId: string | null) {
    const {
      event,
      sessionPlan: { sessionKey, rootTs, isThreaded },
    } = this.context;
    return {
      platform: "slack",
      conversationId: event.address.conversationId,
      channelId: event.channel,
      messageId: event.ts,
      sessionKey,
      responseMessageId: responseId,
      threadTs: rootTs,
      conversationKind: event.conversationKind,
      isThreaded,
    };
  }
  private onAssistantStatusError(label: string, err: unknown): void {
    if (this.assistantStatusFailureWarned) return;
    this.assistantStatusFailureWarned = true;
    log.logWarning(
      `Slack setAssistantStatus failed (${label}; further occurrences suppressed for this session)`,
      errorMessage(err),
    );
  }

  async postThreadDiagnostic(
    text: string,
    options: { style?: "muted" | "error" } = {},
    responseId: string | null,
  ): Promise<Array<string | number>> {
    const { event, sessionPlan, slack } = this.context;
    const threadAnchor = responseId ?? sessionPlan.rootTs;
    if (!threadAnchor) return [];
    const ids: string[] = [];
    for (const part of slackDiagnosticParts(text)) {
      if (options.style === "muted") {
        ids.push(
          await slack.postInThreadBlocks(event.channel, threadAnchor, part, [
            buildMrkdwnContextBlock(part),
          ]),
        );
      } else {
        ids.push(
          await slack.postInThread(
            event.channel,
            threadAnchor,
            options.style === "error" ? italicizeLines(part) : part,
          ),
        );
      }
    }
    return ids;
  }

  private async flushContinuation(): Promise<void> {
    if (!this.pendingContinuation || this.pendingContinuation === this.continuationSent) return;
    const extendsSentPrefix = this.pendingContinuation.startsWith(this.continuationSent);
    const unsent = extendsSentPrefix
      ? this.pendingContinuation.slice(this.continuationSent.length)
      : this.pendingContinuation;
    if (!unsent.trim()) return;
    await this.postThreadDiagnostic(
      extendsSentPrefix && this.continuationSent
        ? unsent
        : `_(continued from truncated message)_\n\n${unsent}`,
      {},
      this.continuationAnchor,
    );
    this.continuationSent = this.pendingContinuation;
  }

  private requestStatus(status: string): void {
    const { event, sessionPlan, slack } = this.context;
    if (!sessionPlan.rootTs) return;
    void slack
      .setAssistantStatus(event.channel, sessionPlan.rootTs, status)
      .catch((err) => this.onAssistantStatusError(status ? "typing" : "clear-on-idle", err));
  }

  endStatus(): void {
    if (this.statusEnded) return;
    this.statusEnded = true;
    this.requestStatus("");
  }

  async deleteMessage(id: string): Promise<void> {
    this.endStatus();
    const { event, slack } = this.context;
    await slack.deleteMessage(event.channel, id);
  }

  async setTyping(isTyping: boolean, responseId: string | null): Promise<void> {
    const { eventFilename, sessionPlan } = this.context;
    if (!isTyping || responseId || !sessionPlan.rootTs || this.statusEnded || this.statusRequested)
      return;
    this.statusRequested = true;
    this.requestStatus(eventFilename ? `Starting event: ${eventFilename}` : "Thinking");
  }

  async onWorkingChanged(working: boolean): Promise<void> {
    if (!working) this.endStatus();
  }

  async onFinish(text: string, responseId: string | null): Promise<void> {
    if (responseId && text.trim())
      this.context.history?.finish(text, responseId, this.shownSuggestions);
    this.endStatus();
    await this.flushContinuation();
  }

  async sendWithSuggestions<T>(
    suggestions: readonly string[],
    send: (suggestions?: readonly string[]) => Promise<T>,
  ): Promise<T> {
    try {
      const result = await send(suggestions);
      this.shownSuggestions = suggestions;
      return result;
    } catch (err) {
      if (isSlackMsgTooLong(err)) throw err;
      log.logWarning(
        "Slack rejected a reply with suggested replies; sending it without them",
        errorMessage(err),
      );
      return send();
    }
  }

  async handleTooLong({
    text,
    operation,
    options,
    responseId,
    write,
    getResponseId,
  }: HandleTooLongInput): Promise<{ text: string; prefixLength: number }> {
    const { replyInThread, sessionPlan } = this.context;
    let overflowLink: string | undefined;
    const resolveOverflowLink = (): string | undefined => {
      if (overflowLink === undefined && options?.createOverflowLink) {
        overflowLink = options.createOverflowLink();
      }
      return overflowLink;
    };
    const fallback = await postSlackTextWithFallback(write, text, resolveOverflowLink());

    this.pendingContinuation = text.slice(fallback.prefixLength).trimStart();
    this.continuationAnchor = replyInThread
      ? (sessionPlan.rootTs ?? getResponseId() ?? responseId)
      : (getResponseId() ?? responseId);
    if (operation === "replace") await this.flushContinuation();
    return fallback;
  }
}

function formatProvisionalSlackText(text: string, working: boolean): string {
  const closed = closeOpenFences(text);
  return working ? `${closed}${WORKING_INDICATOR}` : closed;
}

function prepareSlackSource(text: string, working: boolean): string {
  text = normalizeSlackCurrencyBold(text);
  const limit = working ? MAX_MAIN_LENGTH - WORKING_INDICATOR.length : MAX_MAIN_LENGTH;
  if (text.length <= limit) return text;
  return `${text.slice(0, codePointEnd(text, limit - TRUNCATION_NOTE_INCREMENTAL.length))}${TRUNCATION_NOTE_INCREMENTAL}`;
}

export function createSlackResponseContext({
  event,
  slack,
  sessionPlan,
  replyMode,
  history,
}: {
  history?: SlackAdapterOptions["history"];
  event: SlackEvent;
  slack: SlackResponderBot;
  sessionPlan: SlackAdapterSessionPlan;
  replyMode: "top-level" | "thread";
}): ConversationResponder {
  const { rootTs, isThreaded } = sessionPlan;
  const replyInThread = Boolean(rootTs && (isThreaded || replyMode === "thread"));
  const eventFilename = event.ts.match(/^event:([^:]+(?:\.json)?)/)?.[1];
  const lifecycle = new SlackResponseLifecycle({
    event,
    slack,
    sessionPlan,
    replyInThread,
    history,
    eventFilename,
  });

  const post = history?.post ?? (<T>(send: () => Promise<T>) => send());
  const streamKind =
    replyInThread && rootTs && slack.tryReserveStreamStart() ? "native" : "buffered";
  const { responder } = createProgressiveRenderer({
    label: "Slack",
    maxLength: MAX_MAIN_LENGTH,
    initialResponseId: sessionPlan.initialMessageTs ?? null,
    formatContinuation: formatSlackContinuation,
    errorPrefix: "",
    workingIndicator: streamKind === "buffered" ? WORKING_INDICATOR : undefined,
    formatProvisional: formatProvisionalSlackText,
    prepareSource: prepareSlackSource,
    showsPartialAnswer: true,
    stream:
      streamKind === "native"
        ? {
            start: (text) =>
              post(() => slack.startMessageStream(event.channel, text, rootTs, event.user)),
            append: (id, delta) => slack.appendMessageStream(event.channel, id, delta),
            stop: (id) => slack.stopMessageStream(event.channel, id),
          }
        : undefined,
    needsCanonicalRender,
    responseErrorContext: lifecycle.errorContext.bind(lifecycle),
    post: (text) =>
      post(() =>
        replyInThread && rootTs
          ? slack.postInThread(event.channel, rootTs, text)
          : slack.postMessage(event.channel, text),
      ),
    update: (id, text) => slack.updateMessage(event.channel, id, text),
    postExtra: (text, responseId) =>
      slack.postInThread(event.channel, responseId ?? rootTs ?? "", text),
    withSuggestions: (suggestions) => ({
      post: (text) =>
        lifecycle.sendWithSuggestions(suggestions, (shown) =>
          post(() =>
            slack.postMessage(event.channel, text, replyInThread ? rootTs : undefined, shown),
          ),
        ),
      update: (id, text) =>
        lifecycle.sendWithSuggestions(suggestions, (shown) =>
          slack.updateMessage(event.channel, id, text, shown),
        ),
      postExtra: (text, responseId) =>
        lifecycle.sendWithSuggestions(suggestions, (shown) =>
          slack.postMessage(event.channel, text, responseId ?? rootTs ?? "", shown),
        ),
    }),
    postDiagnostic: lifecycle.postThreadDiagnostic.bind(lifecycle),
    delete: lifecycle.deleteMessage.bind(lifecycle),
    deleteExtra: (id) => slack.deleteMessage(event.channel, String(id)),
    setTyping: lifecycle.setTyping.bind(lifecycle),
    onWorkingChanged: lifecycle.onWorkingChanged.bind(lifecycle),
    onFinish: lifecycle.onFinish.bind(lifecycle),
    isTooLongError: isSlackMsgTooLong,
    handleTooLong: lifecycle.handleTooLong.bind(lifecycle),
    uploadFile: (filePath, title) =>
      slack.uploadFile(event.channel, filePath, title, replyInThread ? rootTs : undefined),
    react: async (emoji) => {
      if (!eventFilename && !isJobRunId(event.ts) && !event.ts.startsWith(SLACK_ACTION_TS_PREFIX)) {
        await slack.addReaction(event.channel, event.ts, emoji);
      }
    },
  });

  return {
    ...responder,
    deleteResponse: async () => {
      lifecycle.endStatus();
      await responder.deleteResponse();
    },
  };
}

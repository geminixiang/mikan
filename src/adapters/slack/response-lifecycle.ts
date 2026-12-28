import { eventRunName } from "../../events/index.js";
import { isJobRunId } from "../../events/jobs.js";
import type { ConversationResponder } from "../../runtime/types.js";
import * as log from "../../log.js";
import { createProgressiveRenderer } from "../progressive-renderer.js";
import { codePointEnd, responseContext, splitText } from "../shared.js";
import type { HandleTooLongInput } from "../types.js";
import { slackDiagnosticContent } from "./bot.js";
import type {
  SlackAdapterOptions,
  SlackEvent,
  SlackAdapterSessionPlan,
  SlackResponderBot,
} from "./types.js";
import { SLACK_ACTION_TS_PREFIX } from "./session.js";
import { needsSlackCanonicalRender } from "./blocks.js";
import { normalizeSlackCurrencyBold } from "./markdown.js";
import { errorMessage } from "../../unknown-values.js";

import { responseParts } from "../response-parts.js";

export function slackDiagnosticParts(text: string) {
  return splitText(text, 20000, responseParts.slack.formatContinuation);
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

async function postSlackTextWithFallback({ text, write, options }: HandleTooLongInput) {
  const overflowLink = options?.createOverflowLink?.();
  const suffix = overflowLink
    ? `\n\n_(message too long for Slack; continued in thread; session view: <${overflowLink}|open>)_`
    : "\n\n_(message too long for Slack; continued in thread)_";
  for (let limit = FALLBACK_MAIN_LENGTH; ; limit = Math.floor(limit / 2)) {
    const prefixLength = truncationCut(text, limit);
    const shown = `${text.slice(0, prefixLength)}${suffix}`;
    try {
      await write(shown);
      return { text: shown, prefixLength };
    } catch (err) {
      if (!isSlackMsgTooLong(err) || limit === 0) throw err;
    }
  }
}

function formatProvisionalSlackText(text: string, working: boolean): string {
  let openMarker: string | null = null;
  for (const line of text.split("\n")) {
    const marker = line.match(/^\s*(`{3,}|~{3,})/)?.[1];
    if (marker === undefined) continue;
    if (openMarker === null) openMarker = marker;
    else if (marker[0] === openMarker[0] && marker.length >= openMarker.length) openMarker = null;
  }
  const closed = openMarker ? `${text}\n${openMarker}` : text;
  return working ? `${closed}${WORKING_INDICATOR}` : closed;
}

interface SlackResponseOptions {
  history?: SlackAdapterOptions["history"];
  event: SlackEvent;
  slack: SlackResponderBot;
  sessionPlan: SlackAdapterSessionPlan;
  replyMode: NonNullable<SlackAdapterOptions["replyMode"]>;
}

function assistantStatus({ event, slack, sessionPlan }: SlackResponseOptions, filename?: string) {
  let status: "idle" | "requested" | "ended" = "idle";
  let warned = false;
  function request(text: string) {
    if (!sessionPlan.rootTs) return;
    void slack.setAssistantStatus(event.channel, sessionPlan.rootTs, text).catch((err) => {
      if (warned) return;
      warned = true;
      const label = text ? "typing" : "clear-on-idle";
      log.logWarning(
        `Slack setAssistantStatus failed (${label}; further occurrences suppressed for this session)`,
        errorMessage(err),
      );
    });
  }
  function end() {
    if (status === "ended") return;
    status = "ended";
    request("");
  }
  return {
    end,
    async setTyping(typing: boolean, responseId: string | null) {
      if (!typing || responseId || !sessionPlan.rootTs || status !== "idle") return;
      status = "requested";
      request(filename ? `Starting event: ${filename}` : "Thinking");
    },
    async onWorkingChanged(working: boolean) {
      if (!working) end();
    },
  };
}

function threadReplies({ event, slack, sessionPlan, replyMode }: SlackResponseOptions) {
  const { rootTs, isThreaded } = sessionPlan;
  const replyThread = rootTs && (isThreaded || replyMode === "thread") ? rootTs : undefined;
  let pending: { id: string | null; source: string; main: string; tail: string } | undefined;
  let sent = "";
  const unconfirmed = new Map<string, unknown>();
  const confirmed = new Map<string, string>();
  const thread = (responseId: string | null) => responseId ?? rootTs ?? "";

  async function postDiagnostic(
    text: string,
    options: { style?: "muted" | "error" },
    responseId: string | null,
  ) {
    const target = thread(responseId);
    if (!target) return [];
    const ids: string[] = [];
    for (const part of slackDiagnosticParts(text)) {
      const { text: shown, blocks } = slackDiagnosticContent(part, options.style);
      ids.push(
        blocks
          ? await slack.postInThreadBlocks(event.channel, target, shown, blocks)
          : await slack.postInThread(event.channel, target, shown),
      );
    }
    return ids;
  }

  async function flush(source: string, id: string | null) {
    if (!pending) return;
    if (
      pending.id !== id ||
      (pending.source !== source && pending.source !== normalizeSlackCurrencyBold(source))
    ) {
      pending = undefined;
      return;
    }
    const { tail } = pending;
    const prefix = tail.startsWith(sent) ? sent : "";
    const unsent = tail.slice(prefix.length);
    if (!unsent.trim()) return;
    const text = prefix ? unsent : `_(continued from truncated message)_\n\n${unsent}`;
    const target = replyThread ?? thread(id);
    for (const [index, part] of slackDiagnosticParts(text).entries()) {
      const write = `${target}:${part}`;
      if (unconfirmed.has(write)) throw unconfirmed.get(write);
      const position = `${prefix.length}:${index}:${write}`;
      if (confirmed.has(position)) continue;
      try {
        confirmed.set(position, await slack.postInThread(event.channel, target, part));
      } catch (error) {
        unconfirmed.set(write, error);
        throw error;
      }
    }
    sent = tail;
  }

  return {
    replyThread,
    thread,
    postDiagnostic,
    flush,
    formatProvisional(text: string, working: boolean) {
      if (pending?.source !== text) pending = undefined;
      if (!working && pending) return pending.main;
      return formatProvisionalSlackText(text, working);
    },
    async delete(id: string) {
      pending = undefined;
      sent = "";
      const extras = new Set(confirmed.values());
      confirmed.clear();
      for (const extra of extras) {
        if (extra === id) continue;
        try {
          await slack.deleteMessage(event.channel, extra);
        } catch {}
      }
      await slack.deleteMessage(event.channel, id);
    },
    async handleTooLong(input: HandleTooLongInput) {
      const source = pending?.source ?? input.text;
      const fallback = await postSlackTextWithFallback({ ...input, text: source });
      const id = input.getResponseId() ?? input.responseId;
      const tail = source.slice(fallback.prefixLength).trimStart();
      pending = { id, source, main: fallback.text, tail };
      if (input.operation === "replace") await flush(source, id);
      return fallback;
    },
  };
}

function prepareSlackSource(text: string, working: boolean): string {
  text = normalizeSlackCurrencyBold(text);
  const limit = responseParts.slack.maxLength - WORKING_INDICATOR.length;
  if (!working || text.length <= limit) return text;
  return `${text.slice(0, codePointEnd(text, limit - TRUNCATION_NOTE_INCREMENTAL.length))}${TRUNCATION_NOTE_INCREMENTAL}`;
}

export function createSlackResponseContext(options: SlackResponseOptions): ConversationResponder {
  const { event, slack, sessionPlan, history } = options;
  const { rootTs, isThreaded, sessionKey } = sessionPlan;
  const eventFilename = eventRunName(event.ts);
  const status = assistantStatus(options, eventFilename);
  const replies = threadReplies(options);
  const { replyThread } = replies;
  const post = history?.post ?? (<T>(send: () => Promise<T>) => send());
  const nativeStream = replyThread && slack.tryReserveStreamStart();
  let shownSuggestions: readonly string[] | undefined;

  const { responder } = createProgressiveRenderer({
    label: "Slack",
    ...responseParts.slack,
    initialResponseId: sessionPlan.initialMessageTs ?? null,
    errorPrefix: "",
    formatProvisional: replies.formatProvisional,
    prepareSource: prepareSlackSource,
    showsPartialAnswer: true,
    stream: nativeStream
      ? {
          start: (text) =>
            post(() => slack.startMessageStream(event.channel, text, replyThread, event.user)),
          append: (id, delta) => slack.appendMessageStream(event.channel, id, delta),
          stop: (id) => slack.stopMessageStream(event.channel, id),
        }
      : undefined,
    needsCanonicalRender: needsSlackCanonicalRender,
    responseErrorContext: (id) => ({
      ...responseContext(event, sessionKey, id),
      channelId: event.channel,
      threadTs: rootTs,
      isThreaded,
    }),
    post: (text) =>
      post(() =>
        replyThread
          ? slack.postInThread(event.channel, replyThread, text)
          : slack.postMessage(event.channel, text),
      ),
    update: (id, text) => slack.updateMessage(event.channel, id, text),
    postExtra: (text, responseId) =>
      slack.postInThread(event.channel, replies.thread(responseId), text),
    withSuggestions(suggestions) {
      async function attempt<T>(send: (shown?: readonly string[]) => Promise<T>) {
        try {
          const result = await send(suggestions);
          shownSuggestions = suggestions;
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

      return {
        post: (text) =>
          attempt((shown) =>
            post(() => slack.postMessage(event.channel, text, replyThread, shown)),
          ),
        update: (id, text) =>
          attempt((shown) => slack.updateMessage(event.channel, id, text, shown)),
        postExtra: (text, id) =>
          attempt((shown) => slack.postMessage(event.channel, text, replies.thread(id), shown)),
      };
    },
    postDiagnostic: replies.postDiagnostic,
    delete: replies.delete,
    deleteExtra: (id) => slack.deleteMessage(event.channel, String(id)),
    setTyping: status.setTyping,
    onWorkingChanged: status.onWorkingChanged,
    async onFinish(text, id) {
      status.end();
      await replies.flush(text, id);
      if (id && text.trim()) history?.finish(text, id, shownSuggestions);
    },
    isTooLongError: isSlackMsgTooLong,
    handleTooLong: replies.handleTooLong,
    uploadFile: (filePath, title) => slack.uploadFile(event.channel, filePath, title, replyThread),
    react: async (emoji) => {
      if (!eventFilename && !isJobRunId(event.ts) && !event.ts.startsWith(SLACK_ACTION_TS_PREFIX)) {
        await slack.addReaction(event.channel, event.ts, emoji);
      }
    },
  });

  return {
    ...responder,
    deleteResponse: async () => {
      status.end();
      await responder.deleteResponse();
    },
  };
}

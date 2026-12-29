import { WebAPIPlatformError } from "@slack/web-api";
import { eventRunName } from "../../events/index.js";
import { isJobRunId } from "../../events/jobs.js";
import type { ConversationResponder } from "../../runtime/types.js";
import * as log from "../../log.js";
import { createProgressiveRenderer } from "../progressive-renderer.js";
import { codePointEnd, responseContext, splitText } from "../shared.js";
import type { HandleTooLongInput } from "../types.js";
import type {
  SlackAdapterOptions,
  SlackEvent,
  SlackAdapterSessionPlan,
  SlackResponderBot,
} from "./types.js";
import { rejectedWrite } from "./confirm-delivery.js";
import { MAX_STREAM_TEXT_CHARS } from "./stream-limits.js";
import { SLACK_ACTION_TS_PREFIX } from "./session.js";
import { needsSlackCanonicalRender, slackDiagnosticContent } from "./blocks.js";
import { normalizeSlackCurrencyBold } from "./markdown.js";
import { errorMessage } from "../../unknown-values.js";

import { responseParts } from "../response-parts.js";

export function slackDiagnosticParts(text: string) {
  return splitText(text, 20000, responseParts.slack.formatContinuation);
}

const FALLBACK_MAIN_LENGTH = 3000;
const BLOCK_REJECTIONS = new Set([
  "invalid_blocks",
  "invalid_blocks_format",
  "msg_blocks_too_long",
]);
const TRUNCATION_NOTE_INCREMENTAL =
  "\n\n_(message truncated, ask me to elaborate on specific parts)_";

function slackError(error: unknown) {
  return error instanceof WebAPIPlatformError && error.data.ok === false
    ? error.data.error
    : undefined;
}

function isSlackMsgTooLong(error: unknown): boolean {
  return slackError(error) === "msg_too_long";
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

function closeSlackFence(text: string): string {
  let openMarker: string | null = null;
  for (const line of text.split("\n")) {
    const marker = line.match(/^\s*(`{3,}|~{3,})/)?.[1];
    if (marker === undefined) continue;
    if (openMarker === null) openMarker = marker;
    else if (marker[0] === openMarker[0] && marker.length >= openMarker.length) openMarker = null;
  }
  return openMarker ? `${text}\n${openMarker}` : text;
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
  let planned: { tail: string; parts: string[] } = { tail: "", parts: [] };
  const unconfirmed = new Map<string, unknown>();
  const confirmed = new Map<number, { id: string; text: string | undefined }>();
  const thread = (responseId: string | null) => responseId ?? rootTs ?? "";

  async function write<T>(key: string, send: () => Promise<T>) {
    if (unconfirmed.has(key)) throw unconfirmed.get(key);
    try {
      return await send();
    } catch (error) {
      if (!rejectedWrite(error)) unconfirmed.set(key, error);
      throw error;
    }
  }

  async function flush(source: string, id: string | null) {
    if (pending && pending.id === id && pending.main === source) source = pending.source;
    if (
      pending &&
      (pending.id !== id ||
        (pending.source !== source && pending.source !== normalizeSlackCurrencyBold(source)))
    )
      pending = undefined;
    const tail = pending?.tail ?? "";
    if (tail !== planned.tail) {
      const growing = planned.tail && tail.startsWith(planned.tail);
      const extra = growing ? tail.slice(planned.tail.length) : tail;
      const parts = growing ? planned.parts : [];
      if (extra.trim()) {
        const text = growing ? extra : `_(continued from truncated message)_\n\n${extra}`;
        parts.push(...slackDiagnosticParts(text));
      }
      planned = { tail, parts };
    }
    const target = replyThread ?? thread(id);
    const postKey = (text: string) => `post:${target}:${text}`;
    for (const text of planned.parts) {
      const key = postKey(text);
      if (unconfirmed.has(key)) throw unconfirmed.get(key);
    }
    for (const [slot, previous] of confirmed) {
      if (previous.text !== undefined && planned.parts[slot] === previous.text) continue;
      if (previous.id !== id)
        await write(`delete:${previous.id}`, () => slack.deleteMessage(event.channel, previous.id));
      confirmed.delete(slot);
    }
    for (const [slot, text] of planned.parts.entries()) {
      if (confirmed.has(slot)) continue;
      const message = await write(postKey(text), () =>
        slack.postInThread(event.channel, target, text),
      );
      confirmed.set(slot, { id: message, text });
    }
    if (unconfirmed.size) throw unconfirmed.values().next().value;
    return source;
  }

  return {
    replyThread,
    thread,
    flush,
    formatProvisional(text: string, working: boolean) {
      if (pending?.source !== text) pending = undefined;
      if (!working && pending) return pending.main;
      return closeSlackFence(text);
    },
    async delete(id: string) {
      pending = undefined;
      planned = { tail: "", parts: [] };
      for (const [slot, previous] of confirmed) {
        try {
          if (previous.id !== id)
            await write(`delete:${previous.id}`, () =>
              slack.deleteMessage(event.channel, previous.id),
            );
          confirmed.delete(slot);
        } catch (error) {
          previous.text = undefined;
          if (rejectedWrite(error)) throw error;
        }
      }
      await slack.deleteMessage(event.channel, id);
    },
    async handleTooLong(input: HandleTooLongInput) {
      const source = pending?.source ?? input.text;
      const fallback = await postSlackTextWithFallback({ ...input, text: source });
      const id = input.getResponseId() ?? input.responseId;
      const tail = source.slice(fallback.prefixLength).trimStart();
      pending = { id, source, main: fallback.text, tail };
      return fallback;
    },
  };
}

function prepareSlackSource(text: string, working: boolean): string {
  text = normalizeSlackCurrencyBold(text);
  const limit = responseParts.slack.maxLength;
  if (!working || text.length <= limit) return text;
  return `${text.slice(0, codePointEnd(text, limit - TRUNCATION_NOTE_INCREMENTAL.length))}${TRUNCATION_NOTE_INCREMENTAL}`;
}

class StreamingEditConflict extends Error {}

function responseWrites({ event, slack, history }: SlackResponseOptions, replyThread?: string) {
  const post = history?.post ?? (<T>(send: () => Promise<T>) => send());
  let unconfirmedStart: { error: unknown } | undefined;
  return {
    stream:
      replyThread && slack.tryReserveStreamStart()
        ? {
            async start(text: string) {
              if (text.length > MAX_STREAM_TEXT_CHARS) throw Error("Text exceeds one Slack stream");
              try {
                return await post(() =>
                  slack.startMessageStream(event.channel, text, replyThread, event.user),
                );
              } catch (error) {
                if (!rejectedWrite(error)) unconfirmedStart = { error };
                throw error;
              }
            },
            append: (id: string, delta: string) =>
              slack.appendMessageStream(event.channel, id, delta),
            stop: (id: string) => slack.stopMessageStream(event.channel, id),
          }
        : undefined,
    async post(send: () => Promise<string>) {
      if (unconfirmedStart) throw unconfirmedStart.error;
      return post(send);
    },
    async update(id: string, text: string, ...buttons: [suggestions?: readonly string[]]) {
      try {
        await slack.updateMessage(event.channel, id, text, ...buttons);
      } catch (error) {
        if (slackError(error) !== "streaming_state_conflict") throw error;
        throw new StreamingEditConflict("Slack refused to edit a streaming message", {
          cause: error,
        });
      }
    },
  };
}

export function createSlackResponseContext(options: SlackResponseOptions): ConversationResponder {
  const { event, slack, sessionPlan, history } = options;
  const { rootTs, isThreaded, sessionKey } = sessionPlan;
  const eventFilename = eventRunName(event.ts);
  const status = assistantStatus(options, eventFilename);
  const replies = threadReplies(options);
  const { replyThread } = replies;
  const { post, update, stream } = responseWrites(options, replyThread);
  let shownSuggestions: readonly string[] | undefined;

  const { responder } = createProgressiveRenderer({
    label: "Slack",
    ...responseParts.slack,
    initialResponseId: sessionPlan.initialMessageTs ?? null,
    errorPrefix: "",
    formatProvisional(text, working) {
      if (!working) shownSuggestions = undefined;
      return replies.formatProvisional(text, working);
    },
    prepareSource: prepareSlackSource,
    showsPartialAnswer: true,
    stream,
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
    update,
    postExtra: (text, responseId) =>
      slack.postInThread(event.channel, replies.thread(responseId), text),
    withSuggestions(suggestions) {
      async function attempt<T>(send: (shown?: readonly string[]) => Promise<T>) {
        try {
          const result = await send(suggestions);
          shownSuggestions = suggestions;
          return result;
        } catch (err) {
          if (!BLOCK_REJECTIONS.has(slackError(err) ?? "")) throw err;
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
        update: (id, text) => attempt((shown) => update(id, text, shown)),
        postExtra: (text, id) =>
          attempt((shown) => slack.postMessage(event.channel, text, replies.thread(id), shown)),
      };
    },
    diagnostic: {
      split: slackDiagnosticParts,
      async post(part, style, id) {
        const target = replies.thread(id);
        if (!target) return;
        const { text, blocks } = slackDiagnosticContent(part, style);
        return blocks
          ? slack.postInThreadBlocks(event.channel, target, text, blocks)
          : slack.postInThread(event.channel, target, text);
      },
    },
    delete: replies.delete,
    deleteExtra: (id) => slack.deleteMessage(event.channel, String(id)),
    setTyping: status.setTyping,
    onWorkingChanged: status.onWorkingChanged,
    async onFinish(text, id) {
      status.end();
      const source = await replies.flush(text, id);
      if (id && source.trim()) history?.finish(source, id, shownSuggestions);
    },
    isRejectedWrite: (error) => error instanceof StreamingEditConflict || rejectedWrite(error),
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

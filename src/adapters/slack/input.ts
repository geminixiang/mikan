import type { SlackAutoReplyMode } from "../../settings/types.js";
import { matchMagicWord } from "../intake.js";
import { resolveSlackSessionKey } from "./session.js";
import type {
  SlackInput,
  SlackInputDecision,
  SlackInputDelivery,
  SlackRawMessage,
} from "./types.js";

const BARE_MENTION_TEXT = "Please respond to the recent conversation context.";
const MISSED_MENTION_WINDOW_SECONDS = 60 * 60;
const USER_MESSAGE_SUBTYPES = new Set([undefined, "file_share"]);
const BOT_MESSAGE_SUBTYPES = new Set([...USER_MESSAGE_SUBTYPES, "bot_message"]);

export function isSlackSharedChannelType(channelType: unknown): boolean {
  return ["channel", "group", "mpim"].includes(String(channelType));
}

export function escapeSlackText(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function unescapeSlackText(text: string): string {
  return text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

function hasContent(message: SlackRawMessage): boolean {
  return [message.text, message.files, message.blocks, message.attachments].some(
    (part) => !!part?.length,
  );
}

function senderOf(
  message: SlackRawMessage,
  context: SlackNormalizeContext,
): SlackInput["sender"] | undefined {
  const { botUserId, botId, delivery } = context;
  if (botUserId && message.user === botUserId) {
    return delivery === "history" || message.subtype === "channel_join" ? "mikan" : undefined;
  }
  if (botId && message.bot_id === botId) return undefined;
  const knownHuman = !!message.user && context.isHuman(message.user);
  if (message.subtype === "bot_message" || (!!message.bot_id && !knownHuman)) {
    return BOT_MESSAGE_SUBTYPES.has(message.subtype) && hasContent(message) ? "bot" : undefined;
  }
  const human = !!message.user && USER_MESSAGE_SUBTYPES.has(message.subtype) && hasContent(message);
  return human ? "human" : undefined;
}

function authorityOf(
  message: SlackRawMessage,
  sender: SlackInput["sender"],
  delivery: SlackInputDelivery,
): SlackInput["authority"] {
  if (sender !== "human" || delivery !== "live" || message.subtype !== undefined) return undefined;
  return message.bot_id || message.app_id || message.bot_profile ? undefined : "own_message";
}

export interface SlackNormalizeContext {
  channel: string;
  delivery: SlackInputDelivery;
  botUserId: string | null;
  botId: string | null;
  isHuman: (userId: string) => boolean;
}

export function normalizeSlackMessage(
  message: SlackRawMessage,
  context: SlackNormalizeContext,
): SlackInput | undefined {
  const { channel, delivery, botUserId } = context;
  const { ts } = message;
  if (!ts) return undefined;
  const sender = senderOf(message, context);
  if (!sender) return undefined;
  const raw = unescapeSlackText(message.text ?? "");
  const mention = botUserId ? `<@${botUserId}>` : undefined;
  const mentionsMe = !!mention && raw.includes(mention);
  const text = (mention ? raw.replaceAll(mention, "") : raw).trim();
  return {
    id: `slack:${channel}:${ts}`,
    channel,
    ts,
    thread: message.thread_ts === ts ? undefined : message.thread_ts,
    delivery,
    kind:
      sender === "mikan" && message.subtype === "channel_join" && delivery === "live"
        ? "join"
        : "message",
    sender,
    authority: authorityOf(message, sender, delivery),
    user: message.user,
    text: text || (mentionsMe ? BARE_MENTION_TEXT : ""),
    mentionsMe,
    direct: message.channel_type === "im" || channel.startsWith("D"),
    message,
  };
}

export function slackActionInputId(channel: string, actionTs: string): string {
  return `slack:${channel}:action:${actionTs}`;
}

export function addressesMikan(input: SlackInput): boolean {
  return input.direct || input.mentionsMe;
}

export function decideSlackInput(
  input: SlackInput,
  context: { autoReply: SlackAutoReplyMode; missed: boolean },
): SlackInputDecision {
  if (input.sender !== "human") return "record";
  const live = input.delivery === "live";
  if (matchMagicWord(input.text) === "stop") return live ? "stop" : "record";
  if (!live) return context.missed ? "run" : "record";
  if (addressesMikan(input) || context.autoReply === "on") return "run";
  return context.autoReply === "jev" ? "judge" : "record";
}

interface MissedSlackMentionsOptions {
  now: number;
  candidate: (input: SlackInput) => boolean;
}

export function missedSlackMentions(
  inputs: readonly SlackInput[],
  options: MissedSlackMentionsOptions,
): Set<string> {
  const oldest = options.now / 1000 - MISSED_MENTION_WINDOW_SECONDS;
  const newestBySession = new Map<string, SlackInput>();
  for (const input of inputs) {
    if (input.sender !== "human" || input.delivery !== "history") continue;
    if (Number(input.ts) < oldest || matchMagicWord(input.text) === "stop") continue;
    if (!options.candidate(input)) continue;
    const session = resolveSlackSessionKey(input.channel, input.thread);
    const newest = newestBySession.get(session);
    if (!newest || Number(input.ts) > Number(newest.ts)) newestBySession.set(session, input);
  }
  return new Set([...newestBySession.values()].map((input) => input.id));
}

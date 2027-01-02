import { NoticeRefused } from "../types.js";
import {
  WebAPIPlatformError,
  WebAPIRateLimitedError,
  type ChatPostMessageResponse,
  type WebAPICallResult,
} from "@slack/web-api";

const refusedWrites = new Set([
  "access_denied",
  "accesslimited",
  "account_inactive",
  "app_access_restricted",
  "channel_not_found",
  "ekm_access_denied",
  "enterprise_is_restricted",
  "invalid_arg_name",
  "invalid_arguments",
  "invalid_array_arg",
  "invalid_auth",
  "invalid_charset",
  "invalid_form_data",
  "invalid_post_type",
  "is_archived",
  "message_limit_exceeded",
  "missing_argument",
  "missing_post_type",
  "missing_scope",
  "no_permission",
  "no_text",
  "not_allowed_token_type",
  "not_authed",
  "not_in_channel",
  "org_login_required",
  "rate_limited",
  "ratelimited",
  "restricted_action",
  "restricted_action_read_only_channel",
  "team_access_not_granted",
  "token_expired",
  "token_revoked",
  "two_factor_setup_required",
]);
const replyRefusals = new Set([
  "cannot_reply_to_message",
  "restricted_action_non_threadable_channel",
  "restricted_action_thread_locked",
]);
const cardRefusals = new Set([
  "invalid_blocks",
  "invalid_blocks_format",
  "messages_tab_disabled",
  "msg_blocks_too_long",
  "restricted_action_thread_only_channel",
]);
const rendererRefusals = new Set([
  "markdown_text_conflict",
  "msg_too_long",
  "posting_to_channel_denied",
  "send_on_behalf_not_allowed",
]);

export function rejectedWrite(
  error: unknown,
  payload: "text-reply" | "dm-card" | "renderer" = "renderer",
): boolean {
  if (error instanceof WebAPIRateLimitedError) return true;
  if (!(error instanceof WebAPIPlatformError) || error.data.ok !== false) return false;
  const code = error.data.error;
  if (refusedWrites.has(code)) return true;
  if (payload === "text-reply") return replyRefusals.has(code);
  if (payload === "dm-card") return cardRefusals.has(code);
  return rendererRefusals.has(code) || replyRefusals.has(code) || cardRefusals.has(code);
}

export function noticeFailure(error: unknown): never {
  if (rejectedWrite(error)) throw new NoticeRefused("Slack refused the notice");
  throw error;
}

export function confirmedPost(
  sent: ChatPostMessageResponse,
  channel: string,
): sent is ChatPostMessageResponse & { channel: string; ts: string } {
  return Boolean(sent.ok && sent.channel === channel && sent.ts);
}

export function confirmedThreadPost(
  sent: ChatPostMessageResponse,
  channel: string,
  thread: string | null,
): sent is ChatPostMessageResponse & { channel: string; ts: string } {
  return confirmedPost(sent, channel) && (sent.message?.thread_ts ?? null) === thread;
}

export function confirmedStreamMessage(result: WebAPICallResult, channel: string) {
  return result.ok &&
    "channel" in result &&
    result.channel === channel &&
    "ts" in result &&
    typeof result.ts === "string"
    ? result.ts
    : undefined;
}

import type { OfficeAddress } from "../office/types.js";
import type { ResolveSessionKeyOptions } from "../runtime/types.js";

function assertSafeIdentityPart(value: string, label: string): string {
  function invalid(reason: string): never {
    throw new Error(`${label} must ${reason} (got ${JSON.stringify(value)})`);
  }
  if (!value || value === "." || value === "..") invalid("be a non-empty identity segment");
  if (/[\\/]/.test(value)) invalid("not contain path separators");
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (code <= 0x1f || code === 0x7f) invalid("not contain control characters");
  }
  return value;
}

export function assertSessionConversationId(conversationId: string): string {
  assertSafeIdentityPart(conversationId, "Conversation id");
  if (conversationId.includes(":")) {
    throw new Error(
      `Conversation id must not contain ":" (got ${JSON.stringify(conversationId)}); ` +
        "the session-key grammar reserves it for thread suffixes",
    );
  }
  return conversationId;
}

export function assertSessionSuffix(suffix: string): string {
  return assertSafeIdentityPart(suffix, "Session suffix");
}

export function makeThreadSessionKey(conversationId: string, suffix: string): string {
  return `${assertSessionConversationId(conversationId)}:${assertSessionSuffix(suffix)}`;
}

export function assertSessionKeyBelongsToConversation(
  sessionKey: string,
  conversationId: string,
): string {
  if (assertSessionConversationId(conversationId) !== conversationIdOf(sessionKey)) {
    throw new Error(
      `Session key ${JSON.stringify(sessionKey)} does not belong to conversation ` +
        JSON.stringify(conversationId),
    );
  }
  const suffix = threadSuffixOf(sessionKey);
  if (suffix !== null) assertSessionSuffix(suffix);
  return sessionKey;
}

export function deriveSessionKey(event: {
  address: OfficeAddress;
  sessionKey?: string;
  thread_ts?: string;
  ts: string;
}): string {
  const conversationId = event.address.conversationId;
  if (event.sessionKey !== undefined) {
    return assertSessionKeyBelongsToConversation(event.sessionKey, conversationId);
  }
  return event.thread_ts
    ? makeThreadSessionKey(conversationId, event.thread_ts)
    : assertSessionConversationId(conversationId);
}

const SCHEDULED_RUN_PREFIX = "event-run-";

export function makeScheduledRunSessionKey(
  conversationId: string,
  eventName: string,
  tick: string,
): string {
  return makeThreadSessionKey(
    conversationId,
    `${SCHEDULED_RUN_PREFIX}${Date.parse(tick)}-${encodeURIComponent(eventName)}`,
  );
}

export function scheduledRunEventOf(sessionKey: string): string | undefined {
  const suffix = threadSuffixOf(sessionKey);
  if (!suffix?.startsWith(SCHEDULED_RUN_PREFIX)) return undefined;
  const run = suffix.slice(SCHEDULED_RUN_PREFIX.length);
  const separator = run.indexOf("-");
  if (separator < 1 || !Number.isInteger(Number(run.slice(0, separator)))) return undefined;
  try {
    return decodeURIComponent(run.slice(separator + 1));
  } catch {
    return undefined;
  }
}

export function platformThreadOf(sessionKey: string): string | undefined {
  if (scheduledRunEventOf(sessionKey) !== undefined) return undefined;
  return threadSuffixOf(sessionKey) ?? undefined;
}

export function isThreadSessionKey(sessionKey: string): boolean {
  return sessionKey.includes(":");
}

export function conversationIdOf(sessionKey: string): string {
  const separator = sessionKey.indexOf(":");
  return separator === -1 ? sessionKey : sessionKey.slice(0, separator);
}

export function threadSuffixOf(sessionKey: string): string | null {
  const separator = sessionKey.indexOf(":");
  return separator === -1 ? null : sessionKey.slice(separator + 1);
}

export function resolveChatSessionKey(options: ResolveSessionKeyOptions): string {
  const { conversationId, conversationKind, threadTs, scopeDirectThreads } = options;
  if (!threadTs || (conversationKind === "direct" && !scopeDirectThreads))
    return assertSessionConversationId(conversationId);
  return makeThreadSessionKey(conversationId, threadTs);
}

export function extractSessionSuffix(sessionKey: string): string {
  return assertSessionSuffix(threadSuffixOf(sessionKey) ?? sessionKey);
}

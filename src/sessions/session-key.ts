import type { OfficeAddress } from "../office/types.js";
import type { ResolveSessionKeyOptions } from "../runtime/types.js";

const PATH_SEPARATOR_PATTERN = /[\\/]/;

function containsControlCharacter(value: string): boolean {
  for (const character of value) {
    const codePoint = character.codePointAt(0)!;
    if (codePoint <= 0x1f || codePoint === 0x7f) return true;
  }
  return false;
}

function assertSafeIdentityPart(value: string, label: string): string {
  if (!value || value === "." || value === "..") {
    throw new Error(`${label} must be a non-empty identity segment (got ${JSON.stringify(value)})`);
  }
  if (PATH_SEPARATOR_PATTERN.test(value)) {
    throw new Error(`${label} must not contain path separators (got ${JSON.stringify(value)})`);
  }
  if (containsControlCharacter(value)) {
    throw new Error(`${label} must not contain control characters (got ${JSON.stringify(value)})`);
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
  const expectedConversationId = assertSessionConversationId(conversationId);
  const actualConversationId = conversationIdOf(sessionKey);
  if (actualConversationId !== expectedConversationId) {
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

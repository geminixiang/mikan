import { assertSessionKeyBelongsToConversation } from "../sessions/session-key.js";
import { formatAlreadyWorking, formatNothingRunning } from "./messages.js";
import { resolveOnlyScopedStopTarget, resolveStopTarget } from "./shared.js";
import * as log from "../log.js";
import { errorMessage } from "../unknown-values.js";
import type {
  MessageIntakeOptions,
  MessageIntakeOutcome,
  NativeEvent,
  ResolveStopTargetInput,
  MagicWordIntakeOptions,
} from "./types.js";

const QUEUED_REACTION = "hourglass_flowing_sand";

export function matchMagicWord(text: string): "stop" | null {
  return /^\/?stop(?:@\w+)?$/i.test(text.trim()) ? "stop" : null;
}

export async function processMessageIntake<TEvent extends NativeEvent>(
  options: MessageIntakeOptions<TEvent>,
): Promise<MessageIntakeOutcome> {
  const { eventBase, handler, bot } = options;
  const { conversationId } = eventBase.address;
  if (eventBase.sessionKey !== undefined)
    assertSessionKeyBelongsToConversation(eventBase.sessionKey, conversationId);
  if (matchMagicWord(options.magicWord.text ?? eventBase.text) === "stop") {
    await handleStopMagicWord(options);
    return "magic-word";
  }

  if (!options.addressed) return "not-triggered";

  async function rejectedWhileBusy(): Promise<boolean> {
    if (!handler.isRunning(eventBase.address, eventBase.sessionKey ?? conversationId)) return false;
    await bot.postMessage(conversationId, formatAlreadyWorking(bot, "/stop"));
    return true;
  }

  const dispatch = () => options.commitPublic?.() ?? Promise.resolve();
  async function deferredRun() {
    await options.processAttachments();
    if (options.busyPolicy === "reject" && (await rejectedWhileBusy())) return;
    return dispatch();
  }

  let work = dispatch;
  if (options.deferAttachmentsUntilRun) work = deferredRun;
  else {
    await options.processAttachments();
    if (options.busyPolicy === "reject" && (await rejectedWhileBusy())) return "rejected-busy";
  }

  let consumed = false;
  async function commitOnce() {
    if (arguments.length || consumed) return;
    consumed = true;
    await work();
  }
  const admission = options.enqueue(options.queueKey, options.commitPublic ? commitOnce : work);
  if (admission === "waiting") {
    options.react?.(QUEUED_REACTION).catch((error: unknown) => {
      log.logWarning("Could not mark a queued message", errorMessage(error));
    });
  }
  return "enqueued";
}

async function handleStopMagicWord<TEvent extends NativeEvent>(
  options: MessageIntakeOptions<TEvent>,
): Promise<void> {
  const { handler, bot, eventBase, magicWord } = options;
  const { address, sessionKey, thread_ts } = eventBase;
  const target = stopTargetWithFallback({ handler, address, sessionKey }, magicWord.scopeFallback);
  if (target) {
    const replyTarget = options.replyToParentMessage ?? thread_ts;
    if (replyTarget) await handler.handleStop(address, target, bot, replyTarget);
    else await handler.handleStop(address, target, bot);
    return;
  }
  if (!magicWord.addressed) return;
  const text = formatNothingRunning(bot);
  if (options.replyToParentMessage) await options.replyToParentMessage(text);
  else if (thread_ts && bot.postInThread)
    await bot.postInThread(address.conversationId, thread_ts, text);
  else await bot.postMessage(address.conversationId, text);
}

export function stopTargetWithFallback(
  input: ResolveStopTargetInput,
  fallback: MagicWordIntakeOptions["scopeFallback"],
) {
  const target = resolveStopTarget(input);
  if (target || fallback === "never") return target;
  const { handler, address, sessionKey } = input;
  if (fallback === "top-level" && sessionKey !== undefined && sessionKey !== address.conversationId)
    return null;
  return resolveOnlyScopedStopTarget(handler, address);
}

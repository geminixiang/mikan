import { assertSessionKeyBelongsToConversation } from "../sessions/session-key.js";
import { formatAlreadyWorking, formatNothingRunning } from "./messages.js";
import { resolveOnlyScopedStopTarget, resolveStopTarget } from "./shared.js";
import * as log from "../log.js";
import { errorMessage } from "../unknown-values.js";
import type { MessageIntakeOptions, MessageIntakeOutcome, NativeEvent } from "./types.js";

const QUEUED_REACTION = "hourglass_flowing_sand";

export function matchMagicWord(text: string): "stop" | null {
  return /^\/?stop(?:@\w+)?$/i.test(text.trim()) ? "stop" : null;
}

export async function processMessageIntake<TEvent extends NativeEvent>(
  options: MessageIntakeOptions<TEvent>,
): Promise<MessageIntakeOutcome> {
  const conversationId = options.eventBase.address.conversationId;
  if (options.eventBase.sessionKey !== undefined) {
    assertSessionKeyBelongsToConversation(options.eventBase.sessionKey, conversationId);
  }
  if (matchMagicWord(options.magicWord.text ?? options.eventBase.text) === "stop") {
    await handleStopMagicWord(options);
    return "magic-word";
  }

  if (!options.addressed) {
    return "not-triggered";
  }

  async function rejectedWhileBusy(): Promise<boolean> {
    const sessionKey = options.eventBase.sessionKey ?? conversationId;
    if (!options.handler.isRunning(options.eventBase.address, sessionKey)) return false;
    await options.bot.postMessage(conversationId, formatAlreadyWorking(options.bot, "/stop"));
    return true;
  }

  function dispatch(): Promise<void> {
    return options.commitPublic ? options.commitPublic() : Promise.resolve();
  }

  function admit(work: () => Promise<void>): void {
    let consumed = false;
    const admission = options.commitPublic
      ? async function () {
          if (arguments.length || consumed) return;
          consumed = true;
          await work();
        }
      : work;
    if (options.enqueue(options.queueKey, admission) !== "waiting" || !options.react) return;
    options.react(QUEUED_REACTION).catch((error: unknown) => {
      log.logWarning("Could not mark a queued message", errorMessage(error));
    });
  }

  if (options.deferAttachmentsUntilRun) {
    admit(async () => {
      await options.processAttachments();
      if (options.busyPolicy === "reject" && (await rejectedWhileBusy())) return;
      return dispatch();
    });
    return "enqueued";
  }

  await options.processAttachments();
  if (options.busyPolicy === "reject" && (await rejectedWhileBusy())) return "rejected-busy";
  admit(dispatch);
  return "enqueued";
}

async function handleStopMagicWord<TEvent extends NativeEvent>(
  options: MessageIntakeOptions<TEvent>,
): Promise<void> {
  const { handler, bot, eventBase, magicWord } = options;
  const address = eventBase.address;
  const conversationId = address.conversationId;
  const sessionKey = eventBase.sessionKey;

  let target = resolveStopTarget({ handler, address, sessionKey });
  if (!target && widensToScopedSession(magicWord.scopeFallback, sessionKey, conversationId)) {
    target = resolveOnlyScopedStopTarget(handler, address);
  }

  if (target) {
    const replyTarget = options.replyToParentMessage ?? eventBase.thread_ts;
    if (replyTarget) {
      await handler.handleStop(address, target, bot, replyTarget);
    } else {
      await handler.handleStop(address, target, bot);
    }
  } else if (magicWord.addressed) {
    if (options.replyToParentMessage) await options.replyToParentMessage(formatNothingRunning(bot));
    else if (eventBase.thread_ts && bot.postInThread) {
      await bot.postInThread(conversationId, eventBase.thread_ts, formatNothingRunning(bot));
    } else {
      await bot.postMessage(conversationId, formatNothingRunning(bot));
    }
  }
}

function widensToScopedSession(
  scopeFallback: "top-level" | "always" | "never",
  sessionKey: string | undefined,
  conversationId: string,
): boolean {
  if (scopeFallback === "never") return false;
  if (scopeFallback === "always") return true;
  return sessionKey === undefined || sessionKey === conversationId;
}

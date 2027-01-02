import type { ConversationRuntime } from "../runtime/types.js";
import { rejectionReasons } from "../unknown-values.js";

const CONVERSATION_DRAIN_TIMEOUT_MS = 5 * 60_000;

interface ProcessShutdownOptions {
  stop: () => Promise<void>;
  shutdownObservability: () => Promise<boolean>;
  captureError: (error: Error) => void;
  warn: (message: string, details?: string) => void;
  exit: (code: number) => void;
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function describeFailure(error: Error): string {
  if (!(error instanceof AggregateError)) return error.message;
  const inner = error.errors.map((entry) => describeFailure(asError(entry)));
  return `${error.message}: ${inner.join("; ")}`;
}

export async function runShutdownSteps(
  steps: readonly { name: string; run: () => Promise<void> }[],
): Promise<void> {
  const failures: Error[] = [];
  for (const step of steps) {
    try {
      await step.run();
    } catch (error) {
      const failure = asError(error);
      failures.push(new Error(`${step.name}: ${failure.message}`, { cause: failure }));
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, "Graceful shutdown failed");
}

export function createProcessShutdownHandler(
  options: ProcessShutdownOptions,
): (signal: NodeJS.Signals) => Promise<void> {
  let shutdown: Promise<void> | undefined;
  let forced = false;

  return function handleSignal(signal: NodeJS.Signals): Promise<void> {
    if (shutdown) {
      forced = true;
      options.warn(`Received ${signal} during shutdown; forcing exit`);
      options.exit(1);
      return Promise.resolve();
    }

    shutdown = (async () => {
      let exitCode = 0;
      try {
        await options.stop();
      } catch (error) {
        const failure = asError(error);
        exitCode = 1;
        options.warn("Graceful shutdown failed", describeFailure(failure));
        options.captureError(failure);
      }

      try {
        if (!(await options.shutdownObservability())) {
          exitCode = 1;
          options.warn("Observability shutdown timed out");
        }
      } catch (error) {
        exitCode = 1;
        options.warn("Observability shutdown failed", asError(error).message);
      }

      if (!forced) options.exit(exitCode);
    })();
    return shutdown;
  };
}

export async function drainConversationWork(
  intakeStop: Promise<void>,
  runtime: Pick<ConversationRuntime, "shutdown">,
): Promise<void> {
  const deadline = performance.now() + CONVERSATION_DRAIN_TIMEOUT_MS;
  const drain = Promise.allSettled([intakeStop]);
  let timeout: NodeJS.Timeout | undefined;
  const intake = await Promise.race([
    drain,
    new Promise<undefined>((resolve) => {
      timeout = setTimeout(() => resolve(undefined), CONVERSATION_DRAIN_TIMEOUT_MS);
    }),
  ]);
  clearTimeout(timeout);
  const result = await Promise.allSettled([
    runtime.shutdown(intake ? Math.max(0, Math.ceil(deadline - performance.now())) : 0),
  ]);
  const failures = intake
    ? rejectionReasons(intake)
    : [new Error(`Conversation work did not drain within ${CONVERSATION_DRAIN_TIMEOUT_MS}ms`)];
  failures.push(...rejectionReasons(result));
  if (failures.length > 0) throw new AggregateError(failures, "Failed to drain conversation work");
}

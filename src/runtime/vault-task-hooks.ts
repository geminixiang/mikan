import type { Context } from "@earendil-works/chord/context";
import { LiveDoc, type ConversationId, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { ownsInvocationTask } from "./interrupted-submission.js";

type Invocation = Pick<ToolExecutionApi, "taskId" | "conversationId" | "commit">;
interface TaskSources<Result> {
  install(callback: (api: Invocation, context: Context) => Promise<Result>): void;
  registered(conversation: ConversationId, request: string): object | undefined;
}
export function vaultTaskHooks<Result>({ install, registered }: TaskSources<Result>) {
  const registry = new WeakMap<
    object,
    { api: Invocation; context: Context; work: object; request: string }
  >();
  return Object.freeze({
    installInvocation(receive: (actual: object) => Promise<Result>) {
      install(async (api, context) => {
        const actual = Object.freeze({});
        const request = await api.commit(async (tx) => {
          const { run } = await tx.doc(LiveDoc, api.conversationId);
          if (run?.inputs.length !== 1) return undefined;
          const input = await tx.submission(run.inputs[0]!);
          if (
            input?.type !== "input" ||
            input.conversationId !== api.conversationId ||
            input.status !== "placed"
          )
            return undefined;
          return input.requestId;
        }, context);
        const work = request ? registered(api.conversationId, request) : undefined;
        if (work && request) registry.set(actual, { api, context, work, request });
        return receive(actual);
      });
    },
    invocationWork(actual: object) {
      const occurrence = registry.get(actual);
      return occurrence &&
        registered(occurrence.api.conversationId, occurrence.request) === occurrence.work
        ? occurrence.work
        : undefined;
    },
    async ownsTask(actual: object, work: object) {
      const occurrence = registry.get(actual);
      if (!occurrence || work !== occurrence.work) return false;
      const { api, context, request } = occurrence;
      if (registered(api.conversationId, request) !== work) return false;
      return api.commit(
        (tx) => ownsInvocationTask(tx, api.conversationId, request, api.taskId),
        context,
      );
    },
  });
}

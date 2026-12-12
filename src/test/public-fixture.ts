import { storedOfficeRecords } from "../office/scope.js";
import { installSessionStorage } from "../sessions/session-store.js";
import type { PublicConnection } from "../adapters/types.js";
import type { Workspace } from "../office/types.js";
import type { MessagingEventHandler } from "../runtime/types.js";
import { bindPublicRun } from "../runtime/public-occurrence.js";

export function publicTo(
  handler: MessagingEventHandler,
  resets?: {
    root: string;
    observed: (office: string, key: string) => void;
    workspace?: Workspace;
  },
): PublicConnection {
  return (source) =>
    bindPublicRun(
      source.lookup,
      ({ event, bot, context }) => handler.handleEvent(event, bot, context),
      (_id, _slack, staging) => (staging ? () => true : true),
      resets
        ? {
            connect: storedOfficeRecords(resets.root, installSessionStorage, resets.workspace),
            run: async (scope, key) => {
              resets.observed(scope.officeView().address.conversationId, key);
              return "reset";
            },
          }
        : undefined,
    );
}

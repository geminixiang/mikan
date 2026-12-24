import type { PublicConnection } from "../adapters/types.js";
import type { MessagingEventHandler } from "../runtime/types.js";
import { bindPublicRun } from "../runtime/public-occurrence.js";

export function publicTo(handler: MessagingEventHandler): PublicConnection {
  return (source) =>
    bindPublicRun(
      source.lookup,
      ({ event, bot, context }) => handler.handleEvent(event, bot, context),
      (_id, _slack, staging) => (staging ? () => true : true),
    );
}

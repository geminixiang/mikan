import { scopedReceipts } from "./chat-receipt.js";
import type { PlatformName } from "../office/types.js";
import type { PublicInput, PublicFacts } from "../runtime/types.js";
import type { NativeEvent, PublicOccurrence, PublicConnection } from "./types.js";
export function connectPublicListener(
  platform: PlatformName,
  connect: PublicConnection,
  installed: () => string | null | undefined,
) {
  const records = scopedReceipts<PublicFacts | undefined>();
  const bind = connect(Object.freeze({ lookup: records.lookup }));
  return (input: PublicInput) => {
    const installation = installed();
    const record = installation ? Object.freeze({ ...input, platform, installation }) : undefined;
    return records.issue(record, (actual) => bind(actual as PublicOccurrence));
  };
}

export function publicEventFields(event: NativeEvent, nativeId: string | undefined) {
  return {
    conversation: event.address.conversationId,
    thread: event.thread_ts,
    kind: event.conversationKind,
    type: event.type,
    occurrence: event.ts,
    nativeId,
    actor: event.user,
    actorName: event.userName,
    text: event.text,
  };
}

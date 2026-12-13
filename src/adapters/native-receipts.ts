import type { EdgeFacts, VerifiedInteraction } from "../identity/types.js";

import type {
  ConnectNativeSource,
  NativeDelivery as Delivery,
  NativeDisplay,
  NativeRecovery,
} from "./types.js";

export function nativeDisplay({
  name,
  formattingGuide,
  channels,
  users,
  showsSuggestedReplies,
}: NativeDisplay): NativeDisplay {
  return {
    name,
    formattingGuide,
    showsSuggestedReplies,
    channels: channels.map(({ id, name: channel }) => ({ id, name: channel })),
    users: users.map(({ id, userName, displayName }) => ({ id, userName, displayName })),
  };
}
export async function connectNativeReceipts(
  connect: ConnectNativeSource,
  recovery: NativeRecovery,
) {
  const evidence = new WeakMap<VerifiedInteraction, EdgeFacts>();
  const deliveries = new WeakMap<VerifiedInteraction, Delivery>();
  let receive: ((actual: VerifiedInteraction) => Promise<void>) | undefined;
  await connect(
    Object.freeze({
      recovery,
      evidence: (actual: VerifiedInteraction) => evidence.get(actual),
      delivery: (actual: VerifiedInteraction) => deliveries.get(actual),
      install(listener: (actual: VerifiedInteraction) => Promise<void>) {
        if (receive) throw new Error("Receipt source already connected");
        receive = listener;
      },
    }),
  );
  if (!receive) throw new Error("Receipt source is not connected");
  const submit = receive;
  return (facts: EdgeFacts, delivery: Delivery) => {
    const handle = Object.freeze({}) as VerifiedInteraction;
    evidence.set(handle, Object.freeze({ ...facts, office: Object.freeze({ ...facts.office }) }));
    deliveries.set(handle, Object.freeze(delivery));
    return submit(handle);
  };
}

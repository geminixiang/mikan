import type { SlackIntakeMessage, SlackIntakeScope } from "../../office/types.js";
import type { SlackMessagingBotOptions } from "./types.js";

export interface SlackIntakeProof {
  message: SlackIntakeMessage;
  enter<T>(read: (scope: SlackIntakeScope) => Promise<T>): Promise<T>;
  release(): void;
}

export function bindSlackIntake(
  install: SlackMessagingBotOptions["installIntake"],
  current: ((installation: string) => boolean) | undefined,
) {
  const receipts = new WeakMap<object, SlackIntakeMessage>();
  const enter = install?.((actual) => {
    const receipt = receipts.get(actual);
    return receipt && current?.(receipt.installation) ? receipt : undefined;
  });
  if (!enter) return;
  return (message: SlackIntakeMessage): SlackIntakeProof => {
    const proof = Object.freeze({});
    receipts.set(proof, Object.freeze(message));
    return {
      message,
      enter: <T>(read: (scope: SlackIntakeScope) => Promise<T>) => enter(proof, read),
      release: () => receipts.delete(proof),
    };
  };
}

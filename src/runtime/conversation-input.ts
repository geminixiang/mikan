import { createOfficeAddress, sameOffice } from "../office/index.js";
import type { OfficeAddress } from "../office/types.js";
import type { ConversationEvent, ConversationMessage } from "./types.js";

type Identity = OfficeAddress & { address?: OfficeAddress };
type Project<Shape> = <T extends Omit<Shape, "address">>(
  input: T & Identity,
) => Omit<T, keyof Identity> & Shape;

export function conversationInput<T extends Identity>({
  platform,
  conversationId,
  address: supplied,
  ...fields
}: T) {
  const address = createOfficeAddress(platform, conversationId);
  if (supplied && !sameOffice(address, supplied)) {
    throw new Error(
      `Conversation address mismatch for ${JSON.stringify(conversationId)} on ${platform}`,
    );
  }
  return { ...fields, address };
}

export const createConversationEvent: Project<ConversationEvent> = (input) =>
  conversationInput(input);
export const createConversationMessage: Project<ConversationMessage> = (input) =>
  conversationInput(input);

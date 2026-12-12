import type { InstallNativeChat, NativeChatMessage } from "./types.js";
export function connectChatReceipt(
  install: InstallNativeChat | undefined,
  installed: () => string | null,
) {
  const receipts = new WeakMap<
    object,
    NativeChatMessage & {
      installation: string;
      replyId(proof: object): string | undefined;
      active(): boolean;
    }
  >();
  const append = install?.((actual) => receipts.get(actual));
  return (entry: NativeChatMessage) => {
    const installation = installed();
    if (!append || !installation || !entry.nativeId) return false;
    const actual = Object.freeze({});
    const confirmations = new WeakMap<object, string>();
    receipts.set(
      actual,
      Object.freeze({
        ...entry,
        installation,
        active: () => installed() === installation,
        replyId: (proof: object) => confirmations.get(proof),
      }),
    );
    try {
      const bind = append(actual);
      if (!bind) return false;
      return (id: string) => {
        const proof = Object.freeze({});
        confirmations.set(proof, id);
        try {
          return bind(proof);
        } finally {
          confirmations.delete(proof);
        }
      };
    } finally {
      receipts.delete(actual);
    }
  };
}

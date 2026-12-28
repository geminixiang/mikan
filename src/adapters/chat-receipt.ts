import type { InstallNativeChat } from "./types.js";
import type { NativeChatReceipt, NativeChatMessage } from "../office/types.js";

export function scopedReceipts<T>() {
  const records = new WeakMap<object, T>();
  return {
    lookup: (proof: object) => records.get(proof),
    issue<R>(record: T, bind: (proof: object) => R) {
      const proof = Object.freeze({});
      if (record !== undefined) records.set(proof, record);
      try {
        return bind(proof);
      } finally {
        records.delete(proof);
      }
    },
  };
}

export function connectChatReceipt(
  install: InstallNativeChat | undefined,
  installed: () => string | null,
) {
  const receipts = scopedReceipts<NativeChatReceipt>();
  const append = install?.(receipts.lookup);
  return (entry: NativeChatMessage) => {
    const installation = installed();
    if (!append || !installation || !entry.nativeId) return false;
    const confirmations = scopedReceipts<string>();
    const receipt = Object.freeze({
      ...entry,
      installation,
      active: () => installed() === installation,
      replyId: confirmations.lookup,
    });
    const bind = receipts.issue(receipt, append);
    if (!bind) return false;
    return (id: string) => confirmations.issue(id, bind);
  };
}

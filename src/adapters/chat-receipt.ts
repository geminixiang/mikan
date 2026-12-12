import type { InstallNativeChat, NativeChatMessage } from "./types.js";
export function connectChatReceipt(
  install: InstallNativeChat | undefined,
  installed: () => string | null,
) {
  const receipts = new WeakMap<object, NativeChatMessage & { installation: string }>();
  const append = install?.((actual) => receipts.get(actual));
  return (entry: NativeChatMessage) => {
    const installation = installed();
    if (!append || !installation || !entry.nativeId) return false;
    const actual = Object.freeze({});
    receipts.set(actual, Object.freeze({ ...entry, installation }));
    try {
      return append(actual);
    } finally {
      receipts.delete(actual);
    }
  };
}

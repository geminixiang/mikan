import type { DiscordReceiptOffice, InstallReceiptOffice } from "./types.js";

export function connectReceiptOffice(
  install: InstallReceiptOffice | undefined,
  installed: () => string | null,
) {
  const receipts = new WeakMap<
    object,
    { channel: string; installation: string; direct: boolean }
  >();
  const open = install?.((actual) => receipts.get(actual));
  return (facts: { channel: string; direct: boolean }): DiscordReceiptOffice | undefined => {
    const installation = installed();
    if (!open || !installation) return undefined;
    const actual = Object.freeze({});
    receipts.set(actual, Object.freeze({ ...facts, installation }));
    try {
      return open(actual);
    } finally {
      receipts.delete(actual);
    }
  };
}

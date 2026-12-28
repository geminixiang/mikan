import { scopedReceipts } from "../chat-receipt.js";
import type { InstallReceiptOffice } from "./types.js";

export function connectReceiptOffice(
  install: InstallReceiptOffice | undefined,
  installed: () => string | null,
) {
  const receipts = scopedReceipts<{ channel: string; installation: string; direct: boolean }>();
  const open = install?.(receipts.lookup);
  return (facts: { channel: string; direct: boolean }) => {
    const installation = installed();
    if (!open || !installation) return undefined;
    return receipts.issue(Object.freeze({ ...facts, installation }), open);
  };
}

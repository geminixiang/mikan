import { createHash } from "node:crypto";
import type { OwnedFileRead, OwnedFileWrite } from "../../infrastructure/types.js";

function receiptRef(leaf: string) {
  return `slack-blockkit-receipts/${leaf}`;
}
export const blockKitReceiptPolicy = [
  { ref: receiptRef("*"), modes: ["read", "writeAtomic"], maxBytes: 1 },
] as const;

export function blockKitOwnership(
  files: OwnedFileRead & OwnedFileWrite,
  team: string,
  bot: string,
) {
  function ref(channel: string, ts: string, thread?: string) {
    const digest = createHash("sha256")
      .update(JSON.stringify([team, bot, channel, ts, thread ?? null]))
      .digest("hex");
    return receiptRef(digest);
  }
  return {
    confirmed(channel: string, ts: string, thread?: string) {
      files.writeAtomic(ref(channel, ts, thread), Uint8Array.of(1));
    },
    owns(channel: string, ts: string, thread?: string) {
      return files.read(ref(channel, ts, thread))?.[0] === 1;
    },
  };
}

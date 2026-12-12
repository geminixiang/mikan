import { saveIncomingAttachments } from "./receipt-files.js";
import { appendBotResponseLog, type BotResponseLogEntry } from "./log.js";
import type { IncomingAttachment, OfficeAddress, Workspace } from "./types.js";

interface ReceiptOfficeFacts {
  readonly channel: string;
  readonly installation: string;
  readonly direct: boolean;
}
type ReceiptResponse = Pick<BotResponseLogEntry, "text" | "ts" | "threadTs" | "answer">;
type BindInstallation = (
  address: OfficeAddress,
  installation: string,
  kind: "direct" | "shared",
) => (() => boolean) | undefined;

export function nativeReceiptOffice(
  platform: "discord" | "telegram",
  workspace: Workspace,
  bind: BindInstallation,
) {
  return (lookup: (actual: object) => ReceiptOfficeFacts | undefined) => (actual: object) => {
    const facts = lookup(actual);
    if (!facts?.channel || !facts.installation) return undefined;
    const address = Object.freeze({ platform, conversationId: facts.channel });
    const current = bind(address, facts.installation, facts.direct ? "direct" : "shared");
    if (!current) return undefined;
    const office = workspace.office(address);
    const check = () => {
      if (!current()) throw new Error("Office binding changed");
    };
    return Object.freeze({
      async receiveFiles(items: readonly IncomingAttachment[]) {
        check();
        const files = await saveIncomingAttachments(office, items, check);
        check();
        return files;
      },
      logResponse({ text, ts, threadTs, answer }: ReceiptResponse) {
        check();
        appendBotResponseLog(office, { text, ts, threadTs, answer });
      },
    });
  };
}

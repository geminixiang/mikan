import { personalStartupWarning } from "../vault/startup-diagnostic.js";
import { vaultCommandReceipts } from "./vault-command-receipts.js";

const UNAVAILABLE = "Personal accounts are unavailable. Ask the operator to check OpenConnector.";

type CommandSource<H extends object, C> = Omit<
  Parameters<typeof vaultCommandReceipts<H, C>>[0],
  "install"
>;

export function enrollmentRouting<H extends object, C>(source: CommandSource<H, C>) {
  let receive: ((actual: H) => Promise<void>) | undefined;
  const receipts = vaultCommandReceipts<H, C>({
    ...source,
    install: (next) => {
      receive = next;
    },
  });
  const unavailable = (error?: unknown) => {
    const reply =
      error === undefined
        ? UNAVAILABLE
        : "Personal accounts are unavailable. Ask your operator to check the startup warning before trying login again. Ordinary chat still works.";
    receipts.installReceipt(async () => reply);
    return personalStartupWarning(error);
  };
  receipts.installReceipt(async () => "Personal accounts are not enabled here.");
  return Object.freeze({
    route: (actual: H) => (receive ? receive(actual) : Promise.resolve()),
    unavailable,
    installReceipt: receipts.installReceipt,
    readReceipt: receipts.readReceipt,
  });
}

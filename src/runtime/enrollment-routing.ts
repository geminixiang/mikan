import { vaultCommandReceipts } from "./vault-command-receipts.js";

const UNAVAILABLE = "Personal accounts are unavailable. Ask the operator to check OpenConnector.";
function usage(platform: string) {
  const login = platform === "slack" ? "/pi-login" : "/login";
  return `Send \`${login} <service>\` here to connect your account. Use \`${login} forget <service>\` to stop Mikan using it for you. The connection stays in your team’s OpenConnector unless you ask the operator to remove it.`;
}

type CommandSource<H extends object, C> = Omit<
  Parameters<typeof vaultCommandReceipts<H, C>>[0],
  "install"
>;
type ReceiptReply = (handle: object) => Promise<string | undefined>;

export function enrollmentRouting<H extends object, C>(source: CommandSource<H, C>) {
  let receive: ((actual: H) => Promise<void>) | undefined;
  const receipts = vaultCommandReceipts<H, C>({
    ...source,
    install: (next) => {
      receive = next;
    },
  });
  const unavailable = () => receipts.installReceipt(async () => UNAVAILABLE);
  receipts.installReceipt(async () => "Personal accounts are not enabled here.");
  return Object.freeze({
    route: (actual: H) => (receive ? receive(actual) : Promise.resolve()),
    unavailable,
    installReceipt(vault: ReceiptReply) {
      receipts.installReceipt(async (handle) => {
        const receipt = receipts.readReceipt(handle);
        return receipt?.command === "usage" ? usage(receipt.person.platform) : vault(handle);
      });
    },
    readReceipt: receipts.readReceipt,
  });
}

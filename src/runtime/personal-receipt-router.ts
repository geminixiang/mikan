import type { LiveReceiptOptions } from "./types.js";
import { mountLiveReceipts } from "./live-receipts.js";
import { vaultCommandReceipts } from "./vault-command-receipts.js";
interface RouterOptions<H extends object, C> extends LiveReceiptOptions<H, C> {
  causeOffice(cause: C): Readonly<{ platform: string; conversationId: string }>;
}
function loginCommand(text: string) {
  const [verb, first, second, ...extra] = text.trim().split(/\s+/);
  if (verb !== "/login") return;
  if (first === "confirm")
    return {
      command: "confirm",
      family:
        second &&
        /^[a-z][a-z0-9_]*$/.test(second) &&
        extra.length === 1 &&
        /^[0-9a-f-]{36}$/.test(extra[0]!)
          ? second
          : "",
      confirmation: extra[0],
    };
  const command = first === "forget" ? "forget" : "enroll";
  const family = command === "forget" ? second : first;
  return {
    command,
    family:
      family &&
      /^[a-z][a-z0-9_]*$/.test(family) &&
      !extra.length &&
      (command === "forget" || !second)
        ? family
        : "",
  };
}
export function personalReceiptRouter<H extends object, C>(options: RouterOptions<H, C>) {
  const { source } = options;
  let receive: ((actual: H) => Promise<void>) | undefined;
  const commands = vaultCommandReceipts({
    ...options,
    evidence: source.evidence,
    install(listener) {
      if (receive) throw new Error("Personal receipt receiver already mounted");
      receive = listener;
    },
    delivery(actual: H) {
      const d = source.delivery(actual);
      const cmd = d && loginCommand(d.text);
      return d && cmd ? { ...cmd, thread: d.thread, reply: d.reply } : undefined;
    },
  });
  return Object.freeze({
    ...commands,
    start() {
      if (!receive) throw new Error("Mount Vault before receipt intake");
      const command = receive;
      return mountLiveReceipts({
        ...options,
        source: {
          ...source,
          install(ordinary) {
            source.install(async (actual) => {
              const d = source.delivery(actual);
              const cmd = d && loginCommand(d.text);
              if (!cmd) return ordinary(actual);
              if (cmd.family) await command(actual);
            });
          },
        },
      });
    },
  });
}

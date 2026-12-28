import { divertEnrollmentCommands, enrollmentDelivery } from "../adapters/enrollment-commands.js";
import type { NativeSource } from "../adapters/types.js";
import type { Cause, Identity, VerifiedInteraction } from "../identity/types.js";
import type { LiveReceiptOptions } from "./types.js";
import { mountLiveReceipts } from "./live-receipts.js";
import { enrollmentRouting } from "./enrollment-routing.js";

interface RouterOptions
  extends LiveReceiptOptions<VerifiedInteraction, Cause>, Pick<Identity, "causeOffice"> {
  source: NativeSource;
}
export function personalReceiptRouter(options: RouterOptions) {
  const { source } = options;
  const { route, installReceipt, readReceipt } = enrollmentRouting<VerifiedInteraction, Cause>({
    ...options,
    evidence: source.evidence,
    delivery: (actual) => enrollmentDelivery(source.delivery(actual), "literal"),
  });
  let mounted = false;
  return Object.freeze({
    installReceipt(receive: Parameters<typeof installReceipt>[0]) {
      if (mounted) throw new Error("Personal receipt receiver already mounted");
      installReceipt(receive);
      mounted = true;
    },
    readReceipt,
    start() {
      if (!mounted) throw new Error("Mount Vault before receipt intake");
      return mountLiveReceipts({
        ...options,
        source: divertEnrollmentCommands(source, route, undefined, "literal"),
      });
    },
  });
}

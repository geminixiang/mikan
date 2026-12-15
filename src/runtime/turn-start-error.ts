import { ComputerProvisioningFailure } from "../sandbox/provisioning-failure.js";
import { UnavailableModel } from "../harness/types.js";

export const incompleteAttachmentNotice =
  "I couldn't read every attachment, so I didn't start this request. Some files may already be in the workspace. Resend the files or smaller copies in a new message.";

export function startFailureNotice(
  error: unknown,
  fallback = "Couldn't start. Try again once. If it still fails, tell the operator which platform you used and when it happened.",
): string {
  if (error instanceof ComputerProvisioningFailure) return ComputerProvisioningFailure.notice;
  return error instanceof UnavailableModel
    ? "This conversation's model isn't available. Pick another with /pi-model or ask the operator."
    : fallback;
}

import { ProjectUnavailable } from "../sandbox/project-error.js";
import { ComputerProvisioningFailure } from "../sandbox/provisioning-failure.js";
import { UnavailableModel } from "../harness/types.js";

export const incompleteAttachmentNotice =
  "I didn't start work on one message with attachments. Some files may already be in the workspace. Other messages are handled separately.";

export function startFailureNotice(
  error: unknown,
  fallback = "Couldn't start. Try again once. If it still fails, tell the operator which platform you used and when it happened.",
): string {
  if (error instanceof ProjectUnavailable) return ProjectUnavailable.notice;
  if (error instanceof ComputerProvisioningFailure) return ComputerProvisioningFailure.notice;
  return error instanceof UnavailableModel
    ? "This conversation's model isn't available. Pick another with /pi-model or ask the operator."
    : fallback;
}

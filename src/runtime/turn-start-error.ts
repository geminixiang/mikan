import { UnavailableModel } from "../harness/types.js";

export function startFailureNotice(error: unknown): string {
  return error instanceof UnavailableModel
    ? "This conversation's model isn't available. Pick another with /pi-model or ask the operator."
    : "Couldn't start. Try again once. If it still fails, tell the operator which platform you used and when it happened.";
}

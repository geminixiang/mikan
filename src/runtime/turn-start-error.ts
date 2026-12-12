import { UnavailableModel } from "../harness/types.js";

export function startFailureNotice(error: unknown): string {
  if (
    error instanceof UnavailableModel &&
    [error.provider, error.modelId].every(
      (id) =>
        /^[A-Za-z0-9][A-Za-z0-9._:+-]*(?:\/[A-Za-z0-9][A-Za-z0-9._:+-]*)*$/.test(id) &&
        id.length <= 128,
    )
  )
    return `This conversation's model \`${error.provider}/${error.modelId}\` isn't available. Pick another with /pi-model or ask the operator.`;
  return "Couldn't start; the operator has been notified";
}

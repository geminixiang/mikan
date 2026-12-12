import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isRecord } from "../unknown-values.js";
import { pinnedReadMetadata } from "./pinned-read-metadata.js";

export const pilotLimits = Object.freeze({ listRows: 50, bytes: 32 * 1024, timeoutMs: 30_000 });
export function pinnedAction(id: string) {
  const pins = pinnedReadMetadata.actions;
  return Object.hasOwn(pins, id) ? pins[id as keyof typeof pins] : undefined;
}
function digest(v: unknown) {
  return isRecord(v) ? createHash("sha256").update(JSON.stringify(v)).digest("hex") : undefined;
}
export function matchesReadMetadata(id: string, envelope: unknown) {
  const pin = pinnedAction(id);
  if (!pin || !isRecord(envelope) || envelope.success !== true || !isRecord(envelope.data))
    return false;
  const d = envelope.data;
  return (
    d.id === id &&
    d.service === id.split(".")[0] &&
    d.operationType === "read" &&
    pin.effect === "read" &&
    isDeepStrictEqual(d.requiredScopes, pin.scopes) &&
    isDeepStrictEqual(d.providerPermissions, pin.permissions) &&
    digest(d.inputSchema) === pin.input &&
    digest(d.outputSchema) === pin.output
  );
}

import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isRecord } from "../unknown-values.js";
import { pinnedReadMetadata } from "./pinned-read-metadata.js";

const pins = pinnedReadMetadata.actions;
const services = new Set(Object.keys(pins).map((id) => id.split(".")[0]));
// A source pin is evidence, not authority. The six existing selections retain
// their existing projections. None of the release candidates is enabled by a lock update.
const baseline = new Set([
  "gmail.get_profile",
  "googlecalendar.list_calendars",
  "googledrive.drives.list",
  "github.get_repository",
  "sentry.list_organization_integrations",
  "google_bigquery.list_projects",
]);
export function catalogAllows(id: string) {
  return !services.has(id.split(".")[0]) || (baseline.has(id) && Object.hasOwn(pins, id));
}
export function pinnedAction(id: string) {
  return Object.hasOwn(pins, id) ? pins[id as keyof typeof pins] : undefined;
}
function digest(value: unknown) {
  return isRecord(value)
    ? createHash("sha256").update(JSON.stringify(value)).digest("hex")
    : undefined;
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

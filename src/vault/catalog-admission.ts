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
const cap = (v: unknown) => typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 50;
const slug = (v: unknown) => typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/.test(v);
function features(v: unknown) {
  if (
    !Array.isArray(v) ||
    Object.getPrototypeOf(v) !== Array.prototype ||
    v.length > 16 ||
    Reflect.ownKeys(v).length !== v.length + 1
  )
    return false;
  for (let i = 0; i < v.length; i++) {
    if (!slug(Object.getOwnPropertyDescriptor(v, String(i))?.value)) return false;
  }
  return true;
}
export function validReadInput(id: string, r: Record<string, unknown>) {
  if (!services.has(id.split(".")[0])) return true;
  if (Object.getPrototypeOf(r) !== Object.prototype) return false;
  const keys = Reflect.ownKeys(r);
  const only = (...names: string[]) =>
    keys.every(
      (k) =>
        typeof k === "string" &&
        names.includes(k) &&
        Object.getOwnPropertyDescriptor(r, k)?.enumerable &&
        "value" in Object.getOwnPropertyDescriptor(r, k)!,
    );
  switch (id) {
    case "gmail.get_profile":
      return only();
    case "googlecalendar.list_calendars":
    case "google_bigquery.list_projects":
      return only("maxResults") && cap(r.maxResults);
    case "googledrive.drives.list":
      return (
        only("pageSize", "q") &&
        cap(r.pageSize) &&
        (r.q === undefined || (typeof r.q === "string" && r.q.length <= 256))
      );
    case "github.get_repository":
      return (
        only("owner", "repo") &&
        slug(r.owner) &&
        typeof r.repo === "string" &&
        /^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,99}$/.test(r.repo)
      );
    case "sentry.list_organization_integrations":
      return (
        only("organizationIdOrSlug", "features", "providerKey") &&
        slug(r.organizationIdOrSlug) &&
        (r.providerKey === undefined || slug(r.providerKey)) &&
        (r.features === undefined || features(r.features))
      );
    default:
      return false;
  }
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

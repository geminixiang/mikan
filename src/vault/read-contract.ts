import { isRecord } from "../unknown-values.js";
import { matchesReadMetadata, pilotLimits } from "./read-metadata.js";
import { pinnedReadMetadata } from "./pinned-read-metadata.js";

export function refused(): never {
  throw Error("Personal read unavailable");
}
export function record(value: unknown) {
  return isRecord(value) ? value : refused();
}
export function fields(input: unknown, ...names: string[]) {
  const r = record(input);
  if (
    Object.getPrototypeOf(r) !== Object.prototype ||
    Reflect.ownKeys(r).length !== names.length ||
    !names.every((k) => {
      const d = Object.getOwnPropertyDescriptor(r, k);
      return d?.enumerable && "value" in d;
    })
  )
    return refused();
  return r;
}
export function match(value: unknown, pattern: RegExp) {
  return typeof value === "string" && pattern.test(value) && !unsafeText(value) ? value : refused();
}
export function positive(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : refused();
}
export function binaryText(value: string) {
  return /\p{Cc}/u.test(value.replaceAll(/[\r\n\t]/g, ""));
}
function unsafeText(value: string) {
  return (
    binaryText(value) ||
    /[\u202a-\u202e\u2066-\u2069]|<[/!a-z]|(?:https?|data|javascript):|(?:authorization|cookie|set-cookie)\s*:|(?:bearer|basic)\s+\S|(?:oct_|gh[pousr]_|github_pat_|xox[bpa]-|AIza|\bsk-|\beyJ)[A-Za-z0-9_./+-]+/iu.test(
      value,
    )
  );
}
export function text(value: unknown, bytes = 256) {
  if (typeof value !== "string" || Buffer.byteLength(value) > bytes) return refused();
  // Prose can be withheld. Never substitute a placeholder into a path or identifier.
  return unsafeText(value) ? "[withheld]" : value;
}
export function page<T>(value: unknown, project: (v: Record<string, unknown>) => T) {
  if (!Array.isArray(value) || value.length > pilotLimits.listRows) return refused();
  return value.map((v) => project(record(v)));
}
// A request/response codec, not a transport or grant. Validate observed issuer metadata
// before materializing fixed provider arguments. Caller must separately prove the binding.
export function plan(
  id: string,
  metadata: unknown,
  args: Record<string, unknown>,
  project: (r: Record<string, unknown>) => unknown,
) {
  if (!matchesReadMetadata(id, metadata)) return refused();
  return Object.freeze({
    id,
    revision: pinnedReadMetadata.revision,
    principalClass: "personal" as const,
    effect: "read" as const,
    input: Object.freeze(args),
    project: (data: unknown) => {
      const safe = project(record(data)),
        encoded = JSON.stringify(safe);
      if (!encoded || Buffer.byteLength(encoded) > pilotLimits.bytes) return refused();
      return safe;
    },
  });
}

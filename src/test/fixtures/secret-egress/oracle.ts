import { inspect } from "node:util";
export class CanaryFailure extends Error {}
export interface Seed {
  label: string;
  base64: string;
}
export function seed(label: string, value: string | Buffer): Seed {
  return { label, base64: Buffer.from(value).toString("base64") };
}
function variants(secret: Seed) {
  const bytes = Buffer.from(secret.base64, "base64");
  const text = bytes.toString();
  const utf = Buffer.from(text).equals(bytes)
    ? [
        text,
        encodeURIComponent(text),
        new URLSearchParams({ v: text }).toString().slice(2),
        JSON.stringify(text).slice(1, -1),
        JSON.stringify(text).slice(1, -1).replaceAll("/", "\\/"),
        Array.from(bytes, (b) => "%" + b.toString(16).padStart(2, "0").toUpperCase()).join(""),
      ]
    : [];
  return [
    bytes,
    ...new Set([
      ...utf,
      bytes.toString("hex"),
      bytes.toString("hex").toUpperCase(),
      bytes.toString("base64"),
      bytes.toString("base64url"),
      JSON.stringify([...bytes]),
      [...bytes].join(", "),
      JSON.stringify(bytes.toJSON()),
      JSON.stringify(Uint8Array.from(bytes)),
      inspect(bytes),
      inspect(Uint8Array.from(bytes)),
    ]),
  ].map((v) => Buffer.from(v));
}
export interface Capture {
  sink: string;
  value: unknown;
}
export function assertClean(seeds: readonly Seed[], records: readonly Capture[]) {
  for (const s of seeds) {
    const forms = variants(s);
    for (const { sink, value } of records) {
      const check = (v: unknown, path: string) => {
        if (v == null) return;
        const raw = Buffer.isBuffer(v)
          ? v
          : v instanceof Uint8Array
            ? Buffer.from(v)
            : Buffer.from(typeof v === "string" ? v : JSON.stringify(v));
        if (!forms.some((form) => raw.includes(form))) return;
        if (v && typeof v === "object" && !ArrayBuffer.isView(v)) {
          const entries = Object.entries(v);
          for (const [i, [key, item]] of entries.entries()) {
            check(key, `${path}.key[${i}]`);
            check(item, `${path}[${i}]`);
          }
        }
        throw new CanaryFailure(`${s.label}: ${sink}: ${path}`);
      };
      check(value, "$");
    }
  }
}
export function requireWitness(condition: unknown, label: string): asserts condition {
  if (!condition) throw new CanaryFailure(`missing witness: ${label}`);
}

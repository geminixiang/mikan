import { readFileSync, lstatSync, mkdtempSync, copyFileSync, constants, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isRecord } from "../unknown-values.js";
const guide = "docs/testing/issuer-startup.md";
const reasons = {
  configured: "Settings are present but issuer checks have not finished",
  configuration: "Issuer settings or the enrollment URL are missing",
  observation: "Missing or invalid fresh launcher observation",
  pin: "The observed issuer does not match a valid private pin",
  inventoryUnavailable:
    "Could not read the issuer inventory; check issuer availability and admin access",
  dirty: "Issuer inventory or mint recovery is not clean",
  auth: "The issuer did not enforce required runtime authentication",
  unknown: "The issuer contains an unattributed stored connection",
  other: "Issuer preflight did not complete",
  fenced: "The running issuer failed a safety check",
  stopped: "The personal Vault has stopped",
};
type Outcome = keyof typeof reasons | "verified";
export function issuerRefusal(error: unknown): Outcome {
  const m = error instanceof Error ? error.message : "";
  if (/observation pipe|issuer identity|EBADF/.test(m)) return "observation";
  if (/issuer pin|Issuer store changed|canonical HTTPS issuer|Vault root|issuer-pin\.json/.test(m))
    return "pin";
  if (/unknown stored connections/.test(m)) return "unknown";
  if (/authentication is not enforced/.test(m)) return "auth";
  if (/inventory failed|invalid .*inventory|Incomplete .*inventory|unavailable inventory/i.test(m))
    return "inventoryUnavailable";
  if (/inventory changed|mint intent|stored runtime tokens|mint identity/.test(m)) return "dirty";
  return "other";
}
function describe(outcome: Outcome) {
  if (outcome === "verified")
    return "Issuer readiness: verified at daemon preflight (not a live health check).";
  const doc = outcome === "unknown" ? "docs/testing/unattributed-connection.md" : guide;
  return `${reasons[outcome]}. Personal features stay off until fixed. See ${doc} in the installed @geminixiang/mikan package.`;
}
export function issuerReadinessRecorder(write: (record: string) => void) {
  return (outcome: Outcome) => {
    try {
      write(JSON.stringify({ outcome, at: new Date().toISOString() }));
    } catch {
      return {
        persisted: false,
        message:
          describe(outcome) +
          " Could not persist doctor status; check private state-directory permissions and free space.",
      };
    }
    return { persisted: true, message: describe(outcome) };
  };
}
export function doctor(root: string) {
  let issuer =
    "Issuer readiness: not verified; no readable daemon observation. See " +
    guide +
    " in the installed package.";
  try {
    const r: unknown = JSON.parse(readFileSync(join(root, "issuer-readiness.json"), "utf8"));
    if (
      isRecord(r) &&
      typeof r.at === "string" &&
      new Date(r.at).toISOString() === r.at &&
      typeof r.outcome === "string" &&
      (r.outcome === "verified" || Object.hasOwn(reasons, r.outcome))
    )
      issuer = `Last daemon observation (${r.at}): ${describe(r.outcome as Outcome)}`;
  } catch {}
  return issuer + "\n" + blockedOffices(root);
}
function journalVersion(path: string) {
  const s = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!s) return undefined;
  if (!s.isFile() || s.uid !== BigInt(process.getuid!()) || s.mode & 0o077n)
    throw Error("Unsafe journal");
  return [s.dev, s.ino, s.size, s.ctimeNs].join(":");
}
function blockedOffices(root: string) {
  const file = join(root, "run-journal.sqlite");
  let scratch: string | undefined;
  try {
    const parts = ["", "-wal", "-journal"];
    const before = parts.map((s) => journalVersion(file + s));
    if (!before[0] || before[2]) throw Error("No stable journal");
    scratch = mkdtempSync(join(tmpdir(), "mikan-doctor-"));
    const snapshot = join(scratch, "journal");
    for (const [i, suffix] of parts.entries())
      if (before[i]) copyFileSync(file + suffix, snapshot + suffix, constants.COPYFILE_FICLONE);
    if (parts.some((suffix, i) => before[i] !== journalVersion(file + suffix)))
      throw Error("Journal changed during snapshot");
    const db = new DatabaseSync(snapshot);
    try {
      const rows = db
        .prepare(
          "SELECT platform,conversation,purpose FROM blocked_computers ORDER BY platform,conversation,purpose",
        )
        .all();
      return rows.length
        ? "Blocked offices (last journal record):\n" +
            rows
              .map((r) => "  " + JSON.stringify([r.platform, r.conversation, r.purpose]))
              .join("\n")
        : "Blocked offices: none recorded.";
    } finally {
      db.close();
    }
  } catch {
    return "Blocked offices: no stable readable block journal; status unknown.";
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
}

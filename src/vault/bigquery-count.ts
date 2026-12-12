import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isRecord } from "../unknown-values.js";

// Non-granting adapter. There is deliberately no stock issuer selection for it.
// Every port below must be bound by Vault to one live grant + one admitted effect.
interface AuthorizedCount {
  issuer: string;
  billingProject: string;
  dataProject: string;
  dataset: string;
  table: string;
  stringColumn: string;
  location: string;
  cumulativeBytes: number;
}
interface CountEffect {
  id: string;
  signal: AbortSignal;
  current(): boolean;
  startQueryJob(input: object, signal: AbortSignal): Promise<unknown>;
  getQueryResults(input: object, signal: AbortSignal): Promise<unknown>;
  cancelJob(input: object, signal: AbortSignal): Promise<unknown>;
}
const ceiling = 100 * 1024 ** 2;
const project = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const identifier = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const unavailable = (): never => {
  throw Error("Bounded query unavailable");
};
async function guarded<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  let abort: (() => void) | undefined;
  try {
    const stopped = new Promise<never>((_, reject) => {
      abort = () => reject(Error("Bounded query unavailable"));
      signal.addEventListener("abort", abort, { once: true });
    });
    signal.throwIfAborted();
    return await Promise.race([run(), stopped]);
  } catch {
    return unavailable();
  } finally {
    if (abort) signal.removeEventListener("abort", abort);
  }
}
function decimal(v: unknown): string {
  return typeof v === "string" && /^(?:0|[1-9][0-9]{0,18})$/.test(v) ? v : unavailable();
}
function reserve(db: DatabaseSync, account: string, budget: number, effect: string) {
  db.exec(`CREATE TABLE IF NOT EXISTS query_budget (account TEXT PRIMARY KEY, ceiling INTEGER NOT NULL, reserved INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS query_charge (account TEXT NOT NULL, effect TEXT NOT NULL, PRIMARY KEY(account, effect));`);
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("INSERT OR IGNORE INTO query_budget VALUES(?,?,0)").run(account, budget);
    if (
      !db.prepare("INSERT OR IGNORE INTO query_charge VALUES(?,?)").run(account, effect).changes ||
      !db
        .prepare(
          "UPDATE query_budget SET reserved=reserved+? WHERE account=? AND ceiling=? AND reserved<=ceiling-?",
        )
        .run(ceiling, account, budget, ceiling).changes
    )
      unavailable();
    db.exec("COMMIT");
  } catch {
    db.exec("ROLLBACK");
    unavailable();
  }
}
function job(
  reply: unknown,
  target: { jobId: string; projectId: string; location: string },
  configuration: object,
) {
  if (!isRecord(reply) || !isRecord(reply.job)) return unavailable();
  const j = reply.job;
  if (
    j.jobId !== target.jobId ||
    j.projectId !== target.projectId ||
    j.location !== target.location ||
    !isDeepStrictEqual(j.configuration, configuration) ||
    j.errorResult != null ||
    !Array.isArray(j.errors) ||
    j.errors.length
  )
    return unavailable();
  return j;
}
function checkedInput(policy: Readonly<AuthorizedCount>, input: unknown) {
  const {
    issuer,
    billingProject,
    dataProject,
    dataset,
    table,
    stringColumn,
    location,
    cumulativeBytes,
  } = policy;
  if (
    !issuer ||
    !project.test(billingProject) ||
    !project.test(dataProject) ||
    ![dataset, table, stringColumn].every((s) => identifier.test(s)) ||
    !/^[A-Za-z][A-Za-z0-9-]{0,31}$/.test(location) ||
    !Number.isSafeInteger(cumulativeBytes) ||
    cumulativeBytes < ceiling ||
    !isRecord(input) ||
    Object.getPrototypeOf(input) !== Object.prototype ||
    Reflect.ownKeys(input).length !== 1 ||
    !Object.hasOwn(input, "value")
  )
    return unavailable();
  const value: unknown = Object.getOwnPropertyDescriptor(input, "value")?.value;
  if (typeof value !== "string" || Buffer.byteLength(value) > 256 || /\p{Cc}/u.test(value))
    return unavailable();
  return value;
}
export async function boundedCount(
  db: DatabaseSync,
  policy: Readonly<AuthorizedCount>,
  effect: CountEffect,
  input: unknown,
) {
  if (!effect.id) return unavailable();
  const value = checkedInput(policy, input);
  const {
    issuer,
    billingProject,
    dataProject,
    dataset,
    table,
    stringColumn,
    location,
    cumulativeBytes,
  } = policy;
  const stop = AbortSignal.any([effect.signal, AbortSignal.timeout(30_000)]);
  const live = () => {
    if (stop.aborted || !effect.current()) unavailable();
  };
  const target = { projectId: billingProject, location, jobId: randomUUID() };
  const estimateTarget = { ...target, jobId: randomUUID() };
  const fixed = {
    query: `SELECT COUNT(*) AS row_count FROM \`${dataProject}.${dataset}.${table}\` WHERE \`${stringColumn}\` = @value`,
    parameterMode: "NAMED",
    queryParameters: [
      { name: "value", parameterType: { type: "STRING" }, parameterValue: { value } },
    ],
    useLegacySql: false,
    maximumBytesBilled: String(ceiling),
  };
  live();
  const estimated = job(
    await guarded(stop, () =>
      effect.startQueryJob({ ...estimateTarget, ...fixed, dryRun: true }, stop),
    ),
    estimateTarget,
    { dryRun: true, query: fixed },
  );
  live();
  if (
    !isRecord(estimated.statistics) ||
    BigInt(decimal(estimated.statistics.totalBytesProcessed)) > BigInt(ceiling)
  )
    return unavailable();
  // Reserve the maximum, not the estimate. An unknown result or a restart cannot refund it.
  reserve(db, JSON.stringify([issuer, billingProject]), cumulativeBytes, effect.id);
  live();
  try {
    job(
      await guarded(stop, () => effect.startQueryJob({ ...target, ...fixed, dryRun: false }, stop)),
      target,
      { dryRun: false, query: fixed },
    );
    live();
    const result = await guarded(stop, () =>
      effect.getQueryResults({ ...target, maxResults: 1, timeoutMs: 1000 }, stop),
    );
    live();
    if (
      !isRecord(result) ||
      !isRecord(result.jobReference) ||
      result.jobReference.projectId !== billingProject ||
      result.jobReference.jobId !== target.jobId ||
      result.jobReference.location !== location ||
      result.jobComplete !== true ||
      result.pageToken !== null ||
      result.totalRows !== "1" ||
      !isRecord(result.schema) ||
      !Array.isArray(result.schema.fields) ||
      result.schema.fields.length !== 1 ||
      !isRecord(result.schema.fields[0]) ||
      result.schema.fields[0].name !== "row_count" ||
      result.schema.fields[0].type !== "INTEGER" ||
      (result.schema.fields[0].mode !== null &&
        result.schema.fields[0].mode !== "REQUIRED" &&
        result.schema.fields[0].mode !== "NULLABLE") ||
      !Array.isArray(result.rows) ||
      result.rows.length !== 1 ||
      !isRecord(result.rows[0]) ||
      !Array.isArray(result.rows[0].values) ||
      result.rows[0].values.length !== 1
    )
      return unavailable();
    return {
      columns: [{ name: "row_count", type: "INT64" }],
      rows: [[decimal(result.rows[0].values[0])]],
      processedBytes: decimal(result.totalBytesProcessed),
      reservedBytes: ceiling,
    };
  } catch {
    if (effect.current()) {
      const cleanup = AbortSignal.timeout(1000);
      void guarded(cleanup, () => effect.cancelJob(target, cleanup)).catch(() => undefined);
    }
    return unavailable();
  }
}

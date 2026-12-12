import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, test, vi } from "vitest";
import { boundedCount } from "../vault/bigquery-count.js";
const policy = {
  issuer: "issuer",
  billingProject: "billing-example",
  dataProject: "data-example",
  dataset: "approved",
  table: "events",
  stringColumn: "kind",
  location: "US",
  cumulativeBytes: 104857600,
};
function job(x: object, bytes = "1") {
  const config = { ...x };
  for (const key of ["projectId", "location", "jobId", "dryRun"])
    Reflect.deleteProperty(config, key);
  return {
    job: {
      ...x,
      configuration: { dryRun: "dryRun" in x && x.dryRun, query: config },
      errors: [],
      statistics: { totalBytesProcessed: bytes },
    },
  };
}
test("a dry-run over the ceiling or with a different job reference cannot start a job", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    for (const reply of [
      (x: object) => job(x, "104857601"),
      (x: object) => job({ ...x, projectId: "other-project" }),
      (x: object) => job({ ...x, maximumBytesBilled: "999999999999" }),
      (x: object) => job({ ...x, query: "SELECT 1" }),
    ]) {
      const startQueryJob = vi.fn(async (x: object) => reply(x));
      await expect(
        boundedCount(
          db,
          policy,
          {
            id: "id",
            current: () => true,
            signal: new AbortController().signal,
            startQueryJob,
            getQueryResults: vi.fn(),
            cancelJob: vi.fn(),
          },
          { value: "v" },
        ),
      ).rejects.toThrow("unavailable");
      expect(startQueryJob).toHaveBeenCalledTimes(1);
    }
  } finally {
    db.close();
  }
});
test("loss of the job response reserves the entire cap across restart and grant rotation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "query-budget-"));
  let db = new DatabaseSync(join(dir, "budget"));
  try {
    const startQueryJob = vi.fn(async (x: object) =>
      "dryRun" in x && x.dryRun ? job(x) : Promise.reject(Error("private upstream detail")),
    );
    const effect = {
      id: "a",
      current: () => true,
      signal: new AbortController().signal,
      startQueryJob,
      getQueryResults: vi.fn(),
      cancelJob: vi.fn(),
    };
    await expect(boundedCount(db, policy, effect, { value: "x" })).rejects.toThrow(
      "Bounded query unavailable",
    );
    db.close();
    db = new DatabaseSync(join(dir, "budget"));
    await expect(
      boundedCount(db, policy, { ...effect, id: "b" }, { value: "y" }),
    ).rejects.toThrow();
    expect(startQueryJob.mock.calls.filter(([x]) => "dryRun" in x && !x.dryRun)).toHaveLength(1);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
test("abort during stalled readback stops waiting and cancels only the bound job", async () => {
  const db = new DatabaseSync(":memory:"),
    ac = new AbortController();
  let ref: object | undefined;
  const cancelJob = vi.fn(async (_input: object, _signal: AbortSignal) => ({}));
  try {
    const startQueryJob = async (x: object) => {
      if ("dryRun" in x && !x.dryRun) ref = x;
      return job(x);
    };
    await expect(
      boundedCount(
        db,
        policy,
        {
          id: "id",
          current: () => true,
          signal: ac.signal,
          startQueryJob,
          cancelJob,
          getQueryResults: async () => {
            ac.abort();
            return new Promise(() => {});
          },
        },
        { value: "x" },
      ),
    ).rejects.toThrow("unavailable");
    expect(cancelJob).toHaveBeenCalledTimes(1);
    const cancelled = cancelJob.mock.calls[0]![0];
    expect(Object.keys(cancelled).toSorted()).toEqual(["jobId", "location", "projectId"]);
    expect(ref).toMatchObject(cancelled);
  } finally {
    db.close();
  }
}, 1000);

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { boundedCount } from "../../../vault/bigquery-count.ts";

export async function witnessQuery(load) {
  const { googleBigQueryActionHandlers: actions } = await load(
    "providers/google_bigquery/executors.ts",
  );
  const max = 104857600,
    observations = [],
    db = new DatabaseSync(":memory:");
  const keys = new Map([101, 202].map((actor) => [randomUUID(), actor]));
  try {
    for (const [accessToken, actor] of keys) {
      const ctx = {
        accessToken,
        fetcher: async (url, init) => {
          const req = new Request(url, init),
            u = new URL(req.url);
          const actual = keys.get(req.headers.get("authorization")?.slice(7));
          assert.equal(actual, actor);
          assert.equal(u.origin, "https://bigquery.googleapis.com");
          const prefix = "/bigquery/v2/projects/billing-example/";
          if (req.method === "POST") {
            const body = await req.json();
            if (u.pathname === prefix + "queries") {
              assert.equal(body.maximumBytesBilled, undefined); // negative control for the stock simple query
              return Response.json({ jobComplete: true });
            }
            assert.equal(u.pathname, prefix + "jobs");
            const { configuration, jobReference } = body,
              q = configuration.query;
            assert.equal(q.maximumBytesBilled, String(max));
            assert.equal(q.useLegacySql, false);
            assert.deepEqual(Object.keys(q).toSorted(), [
              "maximumBytesBilled",
              "parameterMode",
              "query",
              "queryParameters",
              "useLegacySql",
            ]);
            assert.equal(
              q.query,
              `SELECT COUNT(*) AS row_count FROM \`data-example.dataset_${actual}.events\` WHERE \`key\` = @value`,
            );
            assert.equal(q.parameterMode, "NAMED");
            assert.deepEqual(q.queryParameters, [
              {
                name: "value",
                parameterType: { type: "STRING" },
                parameterValue: { value: "x'; DELETE" },
              },
            ]);
            assert.equal(jobReference.projectId, "billing-example");
            assert.equal(jobReference.location, "US");
            observations.push({ actor: actual, jobReference, dry: configuration.dryRun });
            return Response.json({
              jobReference,
              configuration,
              statistics: { totalBytesProcessed: "3" },
            });
          }
          const started = observations.find(
            (x) =>
              !x.dry &&
              x.actor === actual &&
              u.pathname === prefix + "queries/" + x.jobReference.jobId,
          );
          assert.ok(started);
          assert.equal(u.searchParams.get("maxResults"), "1");
          assert.equal(u.searchParams.get("location"), "US");
          return Response.json({
            jobComplete: true,
            jobReference: started.jobReference,
            totalRows: "1",
            totalBytesProcessed: "3",
            schema: { fields: [{ name: "row_count", type: "INTEGER" }] },
            rows: [{ f: [{ v: "42" }] }],
            debug: "private",
          });
        },
      };
      const effect = {
        id: randomUUID(),
        current: () => true,
        signal: new AbortController().signal,
        startQueryJob: (input, signal) => actions.start_query_job(input, { ...ctx, signal }),
        getQueryResults: (input, signal) => actions.get_query_results(input, { ...ctx, signal }),
        cancelJob: (input, signal) => actions.cancel_job(input, { ...ctx, signal }),
      };
      const policy = {
        issuer: "synthetic",
        billingProject: "billing-example",
        dataProject: "data-example",
        dataset: `dataset_${actor}`,
        table: "events",
        stringColumn: "key",
        location: "US",
        cumulativeBytes: max * 2,
      };
      await actions.query(
        {
          projectId: "billing-example",
          query: "SELECT @value",
          dryRun: true,
          maximumBytesBilled: String(max),
        },
        ctx,
      );
      for (const denied of [
        { sql: "DELETE" },
        { value: { query: "SELECT 1" } },
        { value: "ok", projectId: "other" },
      ])
        await assert.rejects(boundedCount(db, policy, effect, denied));
      assert.deepEqual(await boundedCount(db, policy, effect, { value: "x'; DELETE" }), {
        columns: [{ name: "row_count", type: "INT64" }],
        rows: [["42"]],
        processedBytes: "3",
        reservedBytes: max,
      });
      await assert.rejects(boundedCount(db, policy, effect, { value: "x'; DELETE" })); // same effect never starts twice
      if (actor === 202)
        await assert.rejects(
          boundedCount(db, policy, { ...effect, id: randomUUID() }, { value: "x'; DELETE" }),
        ); // both owners share billing budget
    }
    assert.deepEqual(
      observations.filter((x) => !x.dry).map((x) => x.actor),
      [101, 202],
    );
    assert.equal(new Set(observations.map((x) => x.jobReference.jobId)).size, observations.length);
  } finally {
    db.close();
  }
}

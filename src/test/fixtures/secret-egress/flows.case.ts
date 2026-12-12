import { mkdtempSync, rmSync, writeSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { test, vi } from "vitest";
import { assertClean, requireWitness, CanaryFailure, type Seed, type Capture } from "./oracle.js";
import { collector } from "./otlp.js";
const captures = vi.hoisted(() => [] as Capture[]);
vi.mock("@sentry/node", async (original) => {
  const sdk = await original<typeof import("@sentry/node")>();
  return {
    ...sdk,
    init: (opts: Parameters<typeof sdk.init>[0] = {}) =>
      sdk.init({
        ...opts,
        tracesSampleRate: 1,
        beforeSend: async (e, h) => {
          const value = await opts.beforeSend!(e, h);
          captures.push({ sink: "sentry-error", value: structuredClone(value) });
          return value;
        },
        beforeSendTransaction: async (e, h) => {
          const value = await opts.beforeSendTransaction!(e, h);
          captures.push({ sink: "sentry-transaction", value: structuredClone(value) });
          return value;
        },
        beforeBreadcrumb: (b, h) => {
          const value = opts.beforeBreadcrumb!(b, h);
          captures.push({ sink: "sentry-breadcrumb", value: structuredClone(value) });
          return value;
        },
        transport: () => ({
          send: async (envelope) => {
            captures.push({ sink: "sentry-envelope", value: structuredClone(envelope) });
            return { statusCode: 200 };
          },
          flush: async () => true,
        }),
      }),
  };
});
function scanLogs(dir: string) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) scanLogs(path);
    else if (entry.isFile() && /\.(?:jsonl|log)(?:$|\.)/.test(entry.name))
      captures.push({ sink: "office-chat", value: readFileSync(path) });
  }
}
test("exercise private boundaries", async () => {
  const marker = process.env.CANARY_CONTROL!;
  const seeds: Seed[] = [];
  let failure: string | undefined;
  const root = mkdtempSync(join(realpathSync(tmpdir()), "state-"));
  const receiver = await collector(captures);
  try {
    process.env.SENTRY_DSN = `http://public@${new URL(receiver.url).host}/1`;
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = receiver.url;
    process.env.OTEL_EXPORTER_OTLP_HEADERS = `x-correlation=${marker}`;
    await import("../../../observability/instrument.js");
    const obs = await import("../../../observability/index.js");
    const sentry = await import("@sentry/node");
    const { logInfo } = await import("../../../log.js");
    logInfo(marker);
    process.emitWarning(marker);
    const { appendOfficeLog } = await import("../../../office/log.js");
    const { createWorkspace } = await import("../../workspace-fixture.js");
    appendOfficeLog(
      createWorkspace({ root: join(root, "workspace"), stateDir: join(root, "state") }).office({
        platform: "slack",
        conversationId: "D1",
      }),
      { ts: "1", text: marker },
    );
    obs.addLifecycleEvent(marker, { correlation: marker });
    sentry.captureException(Error(marker));
    sentry.captureEvent({
      type: "transaction",
      transaction: marker,
      start_timestamp: Date.now() / 1000 - 1,
      timestamp: Date.now() / 1000,
      contexts: {
        trace: {
          trace_id: randomUUID().replaceAll("-", ""),
          span_id: randomUUID().replaceAll("-", "").slice(0, 16),
          op: "canary",
        },
      },
    });
    obs.startOperationSpan("canary.control", { correlation: marker }).end();
    obs.recordCounter("canary.control", 1, { correlation: marker });
    try {
      await (await import("./desktop.js")).desktopFlow(root, seeds);
      await (await import("./enrollment.js")).enrollmentFlow(root, seeds);
      await (await import("./slack.js")).slackFlow(root, seeds);
      await (await import("./portals.js")).portalFlow(root, seeds);
      await (await import("./connector-failures.js")).connectorFailures(root, seeds);
    } finally {
      requireWitness(await obs.shutdownObservability(5000), "telemetry shutdown");
    }
    scanLogs(root);
    assertClean(seeds, captures);
    for (const sink of [
      "sentry-error",
      "sentry-transaction",
      "sentry-envelope",
      "sentry-breadcrumb",
      "otlp-traces",
      "otlp-traces-headers",
      "otlp-traces-payload",
      "otlp-metrics",
      "otlp-metrics-headers",
      "otlp-metrics-payload",
      "office-chat",
    ])
      requireWitness(
        captures.some(
          (c) =>
            c.sink === sink &&
            (Buffer.isBuffer(c.value)
              ? c.value.includes(marker)
              : JSON.stringify(c.value).includes(marker)),
        ),
        sink,
      );
    requireWitness(
      captures.some(
        (c) =>
          c.sink === "sentry-error" &&
          JSON.stringify(Reflect.get(c.value as object, "breadcrumbs")).includes(marker),
      ),
      "nested Sentry breadcrumb",
    );
  } catch (error) {
    failure =
      error instanceof CanaryFailure
        ? error.message
        : `missing witness: child flow at ${error instanceof Error ? (error.stack?.match(/src\/(?:test|vault|runtime|office|adapters)\/[\w/-]+\.ts:\d+:\d+/)?.[0] ?? "setup") : "setup"}`;
  } finally {
    await receiver.close();
    writeSync(3, JSON.stringify({ seeds, failure }));
    rmSync(root, { force: true, recursive: true });
  }
});

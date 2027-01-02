import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";

const { argv, sentry, telemetry } = vi.hoisted(() => ({
  argv: [] as string[],
  sentry: vi.fn(),
  telemetry: vi.fn(),
}));

vi.mock("../cli/boot.js", async (original) => {
  const { resolveBoot } = await original<typeof import("../cli/boot.js")>();
  return { resolveBoot: () => resolveBoot(argv) };
});
vi.mock("@sentry/node", () => ({ init: sentry }));
vi.mock("../observability/otel.js", async (original) => {
  const { resolveOpenTelemetryConfiguration } =
    await original<typeof import("../observability/otel.js")>();
  return {
    resolveOpenTelemetryConfiguration,
    initializeOpenTelemetry: () => telemetry(resolveOpenTelemetryConfiguration()),
  };
});

afterEach(() => {
  argv.length = 0;
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  vi.resetModules();
});

test.each(["run", "help"])(
  "%s: providers see the effective environment on first import",
  async (mode) => {
    const dir = mkdtempSync(join(tmpdir(), "mikan-telemetry-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "mikan.env");
    writeFileSync(
      file,
      "OTEL_SDK_DISABLED=true\nSENTRY_ENVIRONMENT=fixture\nSENTRY_TRACES_SAMPLE_RATE=0.5\n",
    );
    vi.stubEnv("SENTRY_DSN", undefined);
    vi.stubEnv("MIKAN_SENTRY_DSN", undefined);
    vi.stubEnv("SENTRY_ENVIRONMENT", undefined);
    vi.stubEnv("MIKAN_SENTRY_ENVIRONMENT", undefined);
    vi.stubEnv("SENTRY_TRACES_SAMPLE_RATE", "0.25");
    vi.stubEnv("OTEL_SDK_DISABLED", undefined);
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "https://collector.example.com");
    vi.stubEnv("OTEL_EXPORTER_OTLP_PROTOCOL", "http/protobuf");
    for (const signal of ["TRACES", "METRICS"]) {
      vi.stubEnv(`OTEL_${signal}_EXPORTER`, "otlp");
      vi.stubEnv(`OTEL_EXPORTER_OTLP_${signal}_ENDPOINT`, undefined);
      vi.stubEnv(`OTEL_EXPORTER_OTLP_${signal}_PROTOCOL`, undefined);
    }
    argv.push("--env-file", file);
    if (mode === "help") argv.push("--help");
    await import("../observability/instrument.js");
    const run = mode === "run";
    expect(telemetry).toHaveBeenCalledExactlyOnceWith({ traces: !run, metrics: !run });
    expect(sentry).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        environment: run ? "fixture" : "production",
        tracesSampleRate: run ? 0.25 : undefined,
        skipOpenTelemetrySetup: !run,
      }),
    );
  },
);

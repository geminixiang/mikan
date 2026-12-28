import { metrics, SpanStatusCode, trace, type Span } from "@opentelemetry/api";
import { metrics as sentryMetrics } from "@sentry/node";
import {
  addSentryBreadcrumb,
  captureSentryError,
  closeSentry,
  createRunScopeAttributes,
  sanitizeValue,
  withSentryRunScope,
} from "./sentry.js";
import { isOpenTelemetryMetricsEnabled, shutdownOpenTelemetry } from "./otel.js";
import type {
  DiagnosticBreadcrumb,
  JevOutcomeReport,
  ObservabilityAttributes,
  ReportUserFacingErrorOptions,
  RunScopeContext,
} from "./types.js";

export interface ObservabilitySpan {
  end(options?: { attributes?: ObservabilityAttributes; error?: unknown }): void;
}

const tracer = trace.getTracer("@geminixiang/mikan");
const meter = metrics.getMeter("@geminixiang/mikan");

function metricInstruments<T>(create: (name: string, options?: { unit: string }) => T) {
  const instruments = new Map<string, T>();
  return (name: string, unit?: string): T => {
    const key = `${name}\0${unit ?? ""}`;
    let instrument = instruments.get(key);
    if (!instrument) {
      instrument = create(name, unit ? { unit } : undefined);
      instruments.set(key, instrument);
    }
    return instrument;
  };
}

const counterFor = metricInstruments((name) => meter.createCounter(name));

type Scalar = ObservabilityAttributes[string];
type MetricAttributes = Record<string, Scalar | undefined>;

function isScalar(value: unknown): value is Scalar {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

export function metricAttributes(attributes: MetricAttributes): ObservabilityAttributes {
  return Object.fromEntries(
    Object.entries(attributes).flatMap(([key, value]) => {
      if (value === undefined) return [];
      const sanitized = sanitizeValue(value, key);
      return isScalar(sanitized) ? [[key, sanitized] as const] : [];
    }),
  );
}

export function recordCounter(
  name: string,
  value: number,
  attributes: ObservabilityAttributes = {},
): void {
  const safeAttributes = metricAttributes(attributes);
  if (!isOpenTelemetryMetricsEnabled()) {
    sentryMetrics.count(name, value, { attributes: safeAttributes });
    return;
  }
  counterFor(name).add(value, safeAttributes);
}

interface MetricOptions {
  unit?: string;
  attributes?: ObservabilityAttributes;
}

function measurement(kind: "distribution" | "gauge") {
  const instrumentFor = metricInstruments((name, options) =>
    kind === "distribution"
      ? meter.createHistogram(name, options)
      : meter.createGauge(name, options),
  );
  return (name: string, value: number, options: MetricOptions = {}): void => {
    const attributes = metricAttributes(options.attributes ?? {});
    if (isOpenTelemetryMetricsEnabled()) {
      instrumentFor(name, options.unit).record(value, attributes);
    } else {
      sentryMetrics[kind](name, value, { unit: options.unit || undefined, attributes });
    }
  };
}

export const recordDistribution = measurement("distribution");
export const recordGauge = measurement("gauge");

export function createRunAttributionAttributes(context: RunScopeContext): ObservabilityAttributes {
  return metricAttributes({
    ...createRunScopeAttributes(context),
    "gen_ai.operation.name": "invoke_agent",
    "gen_ai.agent.name": "mikan",
    "gen_ai.conversation.id": context.sessionKey,
    "openinference.span.kind": "AGENT",
    "session.id": context.sessionKey,
  });
}

export async function withRunSpan<T>(context: RunScopeContext, body: () => Promise<T>): Promise<T> {
  const attribution = createRunAttributionAttributes(context);
  return tracer.startActiveSpan("agent.run", { attributes: attribution }, (span) =>
    withSentryRunScope(context, async () => {
      try {
        return await body();
      } catch (error) {
        span.setStatus({ code: SpanStatusCode.ERROR, message: safeErrorType(error) });
        throw error;
      } finally {
        span.end();
      }
    }),
  );
}

export function startOperationSpan(
  name: string,
  attributes: ObservabilityAttributes = {},
): ObservabilitySpan {
  const span = tracer.startSpan(name, {
    attributes: metricAttributes(attributes),
  });
  return {
    end(options = {}) {
      if (options.attributes) {
        span.setAttributes(metricAttributes(options.attributes));
      }
      if (options.error !== undefined) {
        markSpanError(span, options.error);
      }
      span.end();
    },
  };
}

export function updateActiveSpanAttribution(attributes: MetricAttributes): void {
  trace.getActiveSpan()?.setAttributes(metricAttributes(attributes));
}

export function addLifecycleEvent(name: string, attributes?: MetricAttributes): void {
  const safeAttributes = attributes ? metricAttributes(attributes) : undefined;
  trace.getActiveSpan()?.addEvent(name, safeAttributes);
  addSentryBreadcrumb(name, safeAttributes);
}

export function recordDiagnosticEvent(
  name: string,
  data: Record<string, unknown>,
  breadcrumb: DiagnosticBreadcrumb,
): void {
  const spanAttributes = metricAttributes(
    Object.fromEntries(
      Object.entries(data).filter((entry): entry is [string, Scalar] => isScalar(entry[1])),
    ),
  );
  trace.getActiveSpan()?.addEvent(name, spanAttributes);
  addSentryBreadcrumb(breadcrumb.message, data, breadcrumb);
}

export function reportUserFacingError(
  error: unknown,
  options: ReportUserFacingErrorOptions,
): string | undefined {
  if (options.expected) return undefined;
  const span = trace.getActiveSpan();
  if (span) markSpanError(span, error);
  return captureSentryError(error, options);
}

export function captureError(error: unknown): string | undefined {
  return reportUserFacingError(error, {
    domain: "mikan",
    surface: "process",
    operation: "shutdown",
    severity: "error",
  });
}

export async function shutdownObservability(timeoutMs: number): Promise<boolean> {
  let openTelemetryFailure: unknown;
  try {
    await shutdownOpenTelemetry();
  } catch (error) {
    openTelemetryFailure = error;
  }

  let sentryClosed: boolean;
  try {
    sentryClosed = await closeSentry(timeoutMs);
  } catch (error) {
    if (openTelemetryFailure !== undefined) {
      throw new AggregateError([openTelemetryFailure, error], "Observability shutdown failed", {
        cause: error,
      });
    }
    throw new Error("Sentry shutdown failed", { cause: error });
  }

  if (openTelemetryFailure !== undefined) throw openTelemetryFailure;
  return sentryClosed;
}

function markSpanError(span: Span, error: unknown): void {
  const errorType = safeErrorType(error);
  span.setAttribute("error.type", errorType);
  span.setStatus({ code: SpanStatusCode.ERROR, message: errorType });
}

function safeErrorType(error: unknown): string {
  if (error instanceof Error && /^[A-Za-z][A-Za-z0-9_.-]{0,79}$/.test(error.name))
    return error.name;
  return "Error";
}

export function recordJevOutcome(report: JevOutcomeReport): void {
  const attributes = metricAttributes({ caller: report.caller, status: report.status });
  recordCounter("agent.jev.calls", 1, attributes);
  if (report.costUsd !== undefined) {
    recordDistribution("agent.jev.cost", report.costUsd, { attributes });
  }
  if (report.durationMs !== undefined) {
    recordDistribution("agent.jev.duration", report.durationMs, {
      unit: "millisecond",
      attributes,
    });
  }
  addLifecycleEvent("agent.jev.completed", {
    caller: report.caller,
    status: report.status,
    error_type: report.errorType,
    input_tokens: report.inputTokens,
    output_tokens: report.outputTokens,
    cost_usd: report.costUsd,
    duration_ms: report.durationMs,
  });
}

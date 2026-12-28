import type { ToolExecutionResult, ToolRegistration } from "@earendil-works/pi-durable";
import { Type, type TObject } from "typebox";
import { isRecord } from "../../unknown-values.js";

export const LABEL_PARAMETER = Type.String({
  description: "Brief description of this action (shown to user)",
});

export function optionalString(description: string) {
  return Type.Optional(Type.String({ description }));
}

export function choiceParameter<T extends string>(
  [first, ...rest]: [T, ...T[]],
  description: string,
) {
  return Type.Union([Type.Literal(first), ...rest.map((value) => Type.Literal(value))], {
    description,
  });
}

export function withLabelParameter<T extends { properties?: unknown; required?: unknown }>(
  schema: T,
  presence: "required" | "optional",
): T {
  const properties = isRecord(schema.properties) ? schema.properties : {};
  if (presence === "optional") {
    return { ...schema, properties: { ...properties, label: LABEL_PARAMETER } };
  }
  const required: unknown[] = Array.isArray(schema.required) ? schema.required : [];
  return {
    ...schema,
    properties: { label: LABEL_PARAMETER, ...properties },
    required: ["label", ...required],
  };
}

export function withoutLabel<T extends Record<string, unknown>>(args: T): Omit<T, "label">;
export function withoutLabel(args: unknown): Record<string, unknown>;
export function withoutLabel(args: unknown): Record<string, unknown> {
  if (!isRecord(args)) return {};
  const { label: _label, ...rest } = args;
  return rest;
}

export function textToolResult(
  text: string,
  details?: ToolExecutionResult["details"],
): ToolExecutionResult {
  return { output: [{ type: "text", text }], details };
}

type HostExecution<TParams extends TObject> = ToolRegistration<TParams>["execute"];

export function bindHostTool<T, TParams extends TObject>(
  registration: Omit<ToolRegistration<TParams>, "execute">,
  unavailable: string,
  execute: (
    host: T,
    ...args: Parameters<HostExecution<TParams>>
  ) => ReturnType<HostExecution<TParams>>,
): { tool: ToolRegistration<TParams>; setFn: (host: T | null) => void } {
  let host: T | null = null;
  return {
    tool: {
      ...registration,
      async execute(...args) {
        if (!host) throw new Error(unavailable);
        return execute(host, ...args);
      },
    },
    setFn: (next) => {
      host = next;
    },
  };
}

type HostArgs<T extends TObject> = Omit<Parameters<HostExecution<T>>[0], "label">;

export interface HostFnTool<TFn, TParams extends TObject, Result = ToolExecutionResult> {
  name: string;
  description: string;
  parameters: TParams;
  unavailable: string;
  run: (fn: TFn, args: HostArgs<TParams>, signal?: AbortSignal) => Promise<Result>;
}

export function defineHostFnTool<TFn, TParams extends TObject>(
  definition: HostFnTool<TFn, TParams>,
) {
  const { parameters, unavailable, run, ...metadata } = definition;
  return bindHostTool<TFn, TParams>(
    { ...metadata, parameters: withLabelParameter(parameters, "required") },
    unavailable,
    (host, args, _api, { abortSignal }) => {
      abortSignal?.throwIfAborted();
      return run(host, withoutLabel(args), abortSignal);
    },
  );
}

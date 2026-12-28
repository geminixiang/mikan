import type { JsonValue } from "@earendil-works/chord/json";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import {
  ROOT_CONVERSATION_ID,
  createRegistry,
  type TaskId,
  type ToolDiagnostic,
  type ToolExecutionApi,
  type ToolExecutionResult,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { createModels } from "@earendil-works/pi-ai";
import type { TSchema } from "typebox";

export const TEST_CONTEXT = BACKGROUND_CONTEXT;

interface TestToolApi {
  api: ToolExecutionApi;
  output(): string;
  details: JsonValue[];
  diagnostics: ToolDiagnostic[];
}

function unsupported(name: string): never {
  throw new Error(`Test tool API does not support ${name}`);
}

interface TestToolOptions {
  env?: ExecutionEnv;
  callId?: string;
  taskId?: number;
  memos?: Map<string, JsonValue>;
}

function createTestToolApi(options: TestToolOptions = {}): TestToolApi {
  const chunks: string[] = [];
  const details: JsonValue[] = [];
  const diagnostics: ToolDiagnostic[] = [];
  const decoder = new TextDecoder();
  const api: ToolExecutionApi = {
    caller: "model",
    taskId: (options.taskId ?? 1) as TaskId,
    now: () => Date.now(),
    conversationId: ROOT_CONVERSATION_ID,
    callId: options.callId ?? "call-1",
    env: options.env,
    registry: createRegistry().snapshot(),
    models: createModels(),
    outputWindow: undefined,
    agent: async () => ({
      thinkingLevel: "off",
      extensions: [],
      tools: [],
      callable: [],
      deferred: [],
      sections: [],
    }),
    output: (chunk) => {
      chunks.push(typeof chunk === "string" ? chunk : decoder.decode(chunk));
    },
    retainedOutput: () => ({ text: chunks.join(""), truncated: false }),
    executeTool: async () => unsupported("executeTool"),
    diagnostic: (diagnostic) => {
      diagnostics.push(diagnostic);
    },
    details: async (value) => {
      details.push(value);
    },
    commit: async () => unsupported("commit"),
    memo: async <T extends JsonValue>(name: string, ...rest: unknown[]) => {
      const memos = options.memos ?? unsupported("memo");
      if (rest.length === 2 && !memos.has(name)) memos.set(name, rest[0] as JsonValue);
      return memos.get(name) as T;
    },
    createTask: async () => unsupported("createTask"),
    getTask: async () => unsupported("getTask"),
    waitForTask: async () => unsupported("waitForTask"),
    conversation: async () => unsupported("conversation"),
    snapshot: async () => undefined,
    snapshotAsOf: async () => undefined,
    watchDoc: async () => unsupported("watchDoc"),
    wake: undefined,
    checkpoint: undefined,
    readSignal: async () => unsupported("readSignal"),
  };
  return { api, output: () => chunks.join(""), details, diagnostics };
}

export async function runTestTool(
  tool: Pick<ToolRegistration, "execute">,
  args: unknown,
  options: TestToolOptions & { signal?: AbortSignal } = {},
): Promise<ToolExecutionResult & { content: NonNullable<ToolExecutionResult["output"]> }> {
  const { api, output } = createTestToolApi(options);
  const context = options.signal ? withAbortSignal(options.signal, TEST_CONTEXT) : TEST_CONTEXT;
  const result = await tool.execute(args, api, context);
  if ("kind" in result) throw new Error(`Test tool parked (${result.kind})`);
  return { ...result, content: result.output ?? [{ type: "text", text: output() }] };
}

export function callableTool<TParameters extends TSchema>(tool: ToolRegistration<TParameters>) {
  return {
    ...tool,
    execute: async (
      callId: string,
      args: unknown,
      signal?: AbortSignal,
      onUpdate?: (update: { content: []; details: JsonValue }) => void,
    ) => {
      const { api } = createTestToolApi({ callId });
      const context = signal ? withAbortSignal(signal, TEST_CONTEXT) : TEST_CONTEXT;
      const result = await tool.execute(
        args as Parameters<typeof tool.execute>[0],
        {
          ...api,
          details: async (value) => {
            onUpdate?.({ content: [], details: value });
          },
        },
        context,
      );
      return {
        ...result,
        content: result.output ?? [],
        terminate: result.control?.terminate,
      };
    },
  };
}

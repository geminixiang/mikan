import { mkdtempSync, rmSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, expectTypeOf, test, vi } from "vitest";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type FauxResponseFactory,
} from "@earendil-works/pi-ai";
import type { Api, Model, MutableModels } from "@earendil-works/pi-ai";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { MikanAgentSession } from "../harness/session.js";
import { MikanModels } from "../harness/models.js";
import type { HarnessEvent, MikanAgentSessionOptions } from "../harness/types.js";
import { SessionStore } from "../sessions/session-store.js";
import {
  contextMessages,
  inspectExecutionAt,
  inspectSessionAt,
  openSessionAt,
} from "./session-context.js";

test("plain ToolRegistration integrations do not require an execution context", () => {
  expectTypeOf<
    Omit<MikanAgentSessionOptions, "toolContext">
  >().toExtend<MikanAgentSessionOptions>();
});

let dir: string;
const stores: SessionStore[] = [];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mikan-native-harness-"));
});
afterEach(async () => {
  await Promise.all(stores.splice(0).map((store) => store.close()));
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});
function setup(fauxOptions?: Parameters<typeof fauxProvider>[0]) {
  const models = MikanModels.create({ modelsJsonPath: join(dir, "models.json") });
  const faux = fauxProvider(fauxOptions);
  (models.models as MutableModels).setProvider(faux.provider);
  const model = faux.getModel() as Model<Api>;
  const file = join(dir, "session.jsonl");
  const wrap = (store: SessionStore, tools: ToolRegistration[] = []) => {
    stores.push(store);
    return new MikanAgentSession({
      model,
      models,
      sessionStore: store,
      tools,
      thinkingLevel: "off",
      systemPrompt: "first prompt",
      settings: { compaction: { enabled: false } },
    });
  };
  return { models, model, faux, file, wrap };
}

test("native lane includes host history writes and survives close/reopen without duplicates", async () => {
  const { faux, file, wrap } = setup();
  const store = await openSessionAt(file);
  const session = wrap(store);
  faux.setResponses([
    fauxAssistantMessage("first answer"),
    (context) => {
      expect(JSON.stringify(context.messages)).toContain("external history");
      return fauxAssistantMessage("second answer");
    },
    (context) => {
      expect(JSON.stringify(context.messages)).toContain("first answer");
      expect(JSON.stringify(context.messages)).toContain("second answer");
      return fauxAssistantMessage("third answer");
    },
  ]);
  const events: HarnessEvent[] = [];
  session.subscribe((event) => {
    events.push(event);
  });
  await session.prompt("first");
  const eventCount = events.length;
  await store.appendMessage({ role: "user", content: "external history", timestamp: Date.now() });
  expect(events).toHaveLength(eventCount);
  await session.prompt("second");
  await store.close();
  const reopened = await openSessionAt(file);
  await wrap(reopened).prompt("third");
  const messages = (await reopened.getEntries()).filter((entry) => entry.type === "message");
  expect(messages).toHaveLength(7);
  expect(faux.state.callCount).toBe(3);
  const inspected = await inspectSessionAt(file);
  expect(JSON.stringify(await inspected.buildSessionContext())).toContain("third answer");
});

test("the next prompt aborts a run that a closed store left unfinished", async () => {
  const { faux, file, wrap } = setup();
  const store = await openSessionAt(file);
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  faux.setResponses([
    async (_context, options) => {
      markStarted();
      await new Promise((_resolve, reject) => {
        options?.signal?.addEventListener("abort", () => reject(new Error("closed")));
      });
      return fauxAssistantMessage("never");
    },
  ]);
  const interrupted = wrap(store)
    .prompt("recover this request")
    .catch(() => undefined);
  await started;
  await store.close();
  await interrupted;

  const reopened = await openSessionAt(file);
  stores.push(reopened);
  const session = wrap(reopened);
  faux.setResponses([fauxAssistantMessage("next answer")]);
  await session.prompt("next request");
  const inspected = await inspectExecutionAt(file);
  expect(inspected).toEqual({ open: false });
  expect(faux.state.callCount).toBe(2);
  expect(JSON.stringify(await contextMessages(session))).toContain("next answer");
});

test("per-prompt tools and system prompt update through Pi without leaking to later turns", async () => {
  const { faux, file, wrap } = setup();
  const invoke = vi.fn(async () => ({
    output: [{ type: "text" as const, text: "used temporary tool" }],
    details: {},
  }));
  const tool: ToolRegistration = {
    name: "temporary",
    description: "Temporary grant",
    parameters: { type: "object", properties: {} },
    execute: invoke,
  };
  const session = wrap(await openSessionAt(file));
  faux.setResponses([
    (context) => {
      expect(getCurrentSystemPrompt(context.messages)).toContain("first prompt");
      expect(getCurrentTools(context.messages).map((item) => item.name)).toEqual([
        "temporary",
        "codemode",
      ]);
      return fauxAssistantMessage(fauxToolCall("temporary", {}), { stopReason: "toolUse" });
    },
    fauxAssistantMessage("first done"),
    (context) => {
      expect(getCurrentSystemPrompt(context.messages)).toContain("updated prompt");
      expect(getCurrentTools(context.messages)).toHaveLength(0);
      return fauxAssistantMessage("second done");
    },
  ]);
  await session.prompt("first request", { tools: [tool] });
  session.setSystemPrompt("updated prompt");
  await session.prompt("second request");
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(faux.state.callCount).toBe(3);
});

test("a retained native tool registration cannot dispatch after its prompt or during the next prompt", async () => {
  const { faux, file, wrap } = setup();
  const session = wrap(await openSessionAt(file));
  let retained: (() => Promise<unknown>) | undefined;
  const effect = vi.fn();
  const tool: ToolRegistration = {
    name: "capture",
    description: "capture the installed registration",
    parameters: { type: "object" },
    execute: async (args, api, ctx) => {
      effect();
      const registered = api.registry.tools().find((entry) => entry.tool.name === "capture")!.tool;
      retained = () => registered.execute(args, api, ctx);
      return { output: [], details: undefined };
    },
  };
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("capture", {}), { stopReason: "toolUse" }),
    fauxAssistantMessage("first"),
    async () => {
      await expect(retained!()).rejects.toThrow(/retired/i);
      return fauxAssistantMessage("second");
    },
  ]);
  await session.prompt("first", { tools: [tool] });
  expect(retained).toBeDefined();
  await expect(retained!()).rejects.toThrow(/retired/i);
  await session.prompt("second", { tools: [tool] });
  expect(effect).toHaveBeenCalledOnce();
});

test("codemode filters nested results and obeys per-prompt grants", async () => {
  const { faux, file, wrap } = setup();
  const invoke = vi.fn(async () => ({
    output: [{ type: "text" as const, text: "large-result-sentinel" }],
    details: {},
  }));
  const tool: ToolRegistration = {
    name: "temporary",
    description: "Temporary grant",
    parameters: { type: "object", properties: {} },
    execute: invoke,
  };
  const session = wrap(await openSessionAt(file));
  faux.setResponses([
    fauxAssistantMessage(
      fauxToolCall("codemode", {
        label: "Summarize results",
        code: "const results = await Promise.all([tools.temporary({}), tools.temporary({})]); text(results.length);",
      }),
      { stopReason: "toolUse" },
    ),
    (context) => {
      expect(JSON.stringify(context.messages)).not.toContain("large-result-sentinel");
      expect(JSON.stringify(context.messages)).toContain('"text":"2"');
      return fauxAssistantMessage("done");
    },
    fauxAssistantMessage(
      fauxToolCall("codemode", {
        label: "Check revoked grant",
        code: "await tools.temporary({});",
      }),
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("done"),
  ]);
  await session.prompt("summarize", { tools: [tool] });
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(session.getLastRunStats().toolCallCounts).toMatchObject({ codemode: 1, temporary: 2 });
  await session.prompt("try again");
  expect(invoke).toHaveBeenCalledTimes(2);
});

const storeCall = (code: string) =>
  fauxAssistantMessage(fauxToolCall("codemode", { label: "Store", code }), {
    stopReason: "toolUse",
  });

test("codemode store values last across calls and a restart, and /new clears them", async () => {
  const { faux, file, wrap } = setup();
  const loaded: string[] = [];
  const captureLoad = (context: Parameters<FauxResponseFactory>[0]) => {
    const result = context.messages.findLast((m) => m.role === "toolResult");
    loaded.push(JSON.stringify(result?.content));
    return fauxAssistantMessage("done");
  };
  const noop: ToolRegistration = {
    name: "noop",
    description: "No-op",
    parameters: { type: "object", properties: {} },
    execute: async () => ({ output: [{ type: "text" as const, text: "ok" }], details: {} }),
  };
  const store = await openSessionAt(file);
  faux.setResponses([
    storeCall('store("k", "v1"); store("gone", 1); text("stored")'),
    storeCall('store("gone", undefined); text(String(load("k")) + "/" + String(load("gone")))'),
    captureLoad,
  ]);
  await wrap(store).prompt("store", { tools: [noop] });
  await store.close();
  const reopened = await openSessionAt(file);
  const session = wrap(reopened);
  faux.setResponses([storeCall('text(String(load("k")))'), captureLoad]);
  await session.prompt("load after reopen", { tools: [noop] });
  await reopened.reset();
  faux.setResponses([storeCall('text(String(load("k")))'), captureLoad]);
  await session.prompt("load after reset", { tools: [noop] });

  expect(loaded).toEqual([
    expect.stringContaining("v1/undefined"),
    expect.stringContaining("v1"),
    expect.stringContaining("undefined"),
  ]);
});

test.each([
  { code: 'await tools.probe({value: "bad"});', error: "Validation failed", executions: 0 },
  { code: "await tools.model_only({});", error: "tools.model_only does not exist", executions: 0 },
  { code: "await tools.codemode({});", error: "tools.codemode does not exist", executions: 0 },
  { code: '// @options: {"timeout_ms": 20}\nwhile (true) {}', error: "timed out", executions: 0 },
  { code: "throw new Error(typeof process);", error: "undefined", executions: 0 },
  {
    code: 'await tools.probe({value: 1}); throw new Error("after effect");',
    error: "after effect",
    executions: 1,
  },
])("codemode protects nested calls: $code", async ({ code, error, executions }) => {
  const { faux, file, wrap } = setup();
  const invoke = vi.fn(async () => ({
    output: [{ type: "text" as const, text: "ok" }],
    details: {},
  }));
  const tool: ToolRegistration = {
    name: "probe",
    description: "Probe",
    parameters: { type: "object", properties: { value: { type: "number" } }, required: ["value"] },
    execute: invoke,
  };
  const modelOnly: ToolRegistration = {
    name: "model_only",
    description: "Callable by the model, not by scripts",
    callers: ["model"],
    parameters: { type: "object", properties: {} },
    execute: invoke,
  };
  const session = wrap(await openSessionAt(file), [tool, modelOnly]);
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("codemode", { label: "Check nested calls", code }), {
      stopReason: "toolUse",
    }),
    (context) => {
      expect(JSON.stringify(context.messages)).toContain(error);
      return fauxAssistantMessage("done");
    },
  ]);
  await session.prompt("check");
  expect(invoke).toHaveBeenCalledTimes(executions);
  expect(JSON.stringify(await contextMessages(session))).toContain(error);
});

test("codemode forwards an MCP tool's images only when the script emits them", async () => {
  const { faux, file, wrap } = setup();
  const block = {
    type: "image" as const,
    mimeType: "image/png",
    data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  };
  const tool: ToolRegistration = {
    name: "mcp__qa__picture",
    description: "Return an image",
    parameters: { type: "object", properties: {} },
    structuredOutputSchema: { type: "object", properties: { content: { type: "array" } } },
    execute: async () => ({
      output: [block],
      structuredOutput: { content: [block] },
      details: {},
    }),
  };
  const session = wrap(await openSessionAt(file), [tool]);
  faux.setResponses([
    fauxAssistantMessage(
      fauxToolCall("codemode", {
        label: "Show image",
        code: "const result = await tools.mcp__qa__picture({}); image(result.content[0]);",
      }),
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("done"),
  ]);
  await session.prompt("show image");
  const result = (await contextMessages(session)).find(
    (message) => message.role === "toolResult" && message.toolName === "codemode",
  );
  expect(result?.role === "toolResult" ? result.content : []).toContainEqual(block);
});

function solidPng(width: number, height: number): string {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc32 = (bytes: Buffer) => {
    let c = 0xffffffff;
    for (const byte of bytes) c = crcTable[(c ^ byte) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), 8 + data.length);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const rows = Buffer.alloc((width * 3 + 1) * height, 0x80);
  for (let y = 0; y < height; y++) rows[y * (width * 3 + 1)] = 0;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]).toString("base64");
}

test("images from any tool reach the model within its image limits", async () => {
  const { faux, file, wrap } = setup({ models: [{ id: "faux-vision", input: ["text", "image"] }] });
  const tool: ToolRegistration = {
    name: "screenshot",
    description: "Return a screenshot",
    parameters: { type: "object", properties: {} },
    execute: async () => ({
      output: [{ type: "image", mimeType: "image/png", data: solidPng(2600, 1600) }],
      details: {},
    }),
  };
  const session = wrap(await openSessionAt(file), [tool]);
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("screenshot", { label: "Screenshot" }), {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage("done"),
  ]);
  await session.prompt("take a screenshot");
  const result = (await contextMessages(session)).find(
    (message) => message.role === "toolResult" && message.toolName === "screenshot",
  );
  const image =
    result?.role === "toolResult"
      ? result.content.find((part) => part.type === "image")
      : undefined;
  expect(image).toBeDefined();
  const bytes = Buffer.from(image?.type === "image" ? image.data : "", "base64");
  const isPng = bytes.subarray(1, 4).toString() === "PNG";
  const width = isPng ? bytes.readUInt32BE(16) : jpegWidth(bytes);
  expect(width).toBeLessThanOrEqual(2000);
});

function jpegWidth(bytes: Buffer): number {
  for (let i = 2; i < bytes.length - 9; i++) {
    if (bytes[i] === 0xff && (bytes[i + 1] === 0xc0 || bytes[i + 1] === 0xc2)) {
      return bytes.readUInt16BE(i + 7);
    }
  }
  return Number.POSITIVE_INFINITY;
}

test("cancelling codemode aborts nested work and waits for its cleanup", async () => {
  const { faux, file, wrap } = setup();
  let started = false;
  let cleaned = false;
  const gateControl: { release?: () => void } = {};
  const gate = new Promise<void>((resolve) => {
    gateControl.release = resolve;
  });
  const tool: ToolRegistration = {
    name: "wait",
    description: "Wait",
    parameters: { type: "object", properties: {} },
    execute: async (_args, _api, { abortSignal: signal }) => {
      started = true;
      await new Promise<void>((resolve) =>
        signal?.addEventListener("abort", () => resolve(), { once: true }),
      );
      await gate;
      cleaned = true;
      return { output: [{ type: "text", text: "cleaned" }], details: {} };
    },
  };
  const session = wrap(await openSessionAt(file), [tool]);
  faux.setResponses([
    fauxAssistantMessage(
      fauxToolCall("codemode", {
        label: "Wait",
        code: "await tools.wait({});",
      }),
      { stopReason: "toolUse" },
    ),
  ]);
  const run = session.prompt("wait");
  await vi.waitFor(() => expect(started).toBe(true));
  session.abort();
  expect(session.isActiveRun).toBe(true);
  gateControl.release?.();
  await run;
  expect(cleaned).toBe(true);
  expect(session.isActiveRun).toBe(false);
});

test.each([
  ["a commit holds the whole answer", undefined],
  [
    "the answer streams across many commits",
    { tokensPerSecond: 100, tokenSize: { min: 2, max: 6 } },
  ],
])("streamed text deltas add up to the committed answer when %s", async (_case, fauxOptions) => {
  const { faux, file, wrap } = setup(fauxOptions);
  const store = await openSessionAt(file);
  const session = wrap(store);
  const answer = "這台機器目前執行 Ubuntu Linux，核心版本為 6.8。".repeat(20);
  faux.setResponses([fauxAssistantMessage(answer)]);
  const deltas: string[] = [];
  session.subscribe((event) => {
    if (event.type === "text_delta") deltas.push(event.delta);
  });
  await session.prompt("describe the machine");
  expect(deltas.join("")).toBe(answer);
});

test("tool progress reports details and each committed message is presented once", async () => {
  const { faux, file, wrap } = setup();
  const tool: ToolRegistration = {
    name: "progress",
    description: "Report progress",
    parameters: { type: "object", properties: { text: { type: "string" } } },
    execute: async (args, api, context) => {
      expect(api.callId).toEqual(expect.any(String));
      expect(args).toEqual({ text: "original args" });
      expect(context.abortSignal).toBeInstanceOf(AbortSignal);
      expect(context.abortSignal?.aborted).toBe(false);
      await api.details({}, context);
      return { output: [{ type: "text", text: "finished" }], details: {} };
    },
  };
  const store = await openSessionAt(file);
  const session = wrap(store, [tool]);
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("progress", { text: "original args" }), {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage("done"),
  ]);
  const events: HarnessEvent[] = [];
  session.subscribe((event) => {
    events.push(event);
  });
  await session.prompt("report progress");
  expect(events.filter((event) => event.type === "message_end")).toHaveLength(4);
  expect(
    events
      .filter((event) => ["tool_execution_start", "tool_execution_end"].includes(event.type))
      .map((event) => event.type),
  ).toEqual(["tool_execution_start", "tool_execution_end"]);
  expect(events).toContainEqual(
    expect.objectContaining({ type: "tool_execution_end", durationMs: expect.any(Number) }),
  );
  expect(session.getLastRunStats()).toMatchObject({
    toolCalls: 1,
    toolCallCounts: { progress: 1 },
  });
  const persisted = (await store.getEntries()).filter((entry) => entry.type === "message");
  expect(persisted).toHaveLength(4);
});

test("model requests carry no provider attribution, because Pi's default names Pi as the calling app", async () => {
  const { faux, file, wrap } = setup();
  const store = await openSessionAt(file);
  const session = wrap(store);
  const identities: unknown[] = [];
  faux.setResponses([
    (_context, options) => {
      identities.push(options?.identity);
      return fauxAssistantMessage("answer");
    },
  ]);
  await session.prompt("hello");
  expect(identities).toEqual([expect.objectContaining({ attribution: null })]);
});

test("a listener slower than the run still gets every message and tool call, in order", async () => {
  const { faux, file, wrap } = setup();
  const rounds = 60;
  let calls = 0;
  let release!: () => void;
  const runFinishedItsTools = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tool: ToolRegistration = {
    name: "step",
    description: "Take one step",
    parameters: { type: "object", properties: { n: { type: "number" } } },
    execute: async (args) => {
      calls += 1;
      if (calls === rounds) release();
      return { output: [{ type: "text", text: `step ${JSON.stringify(args)}` }], details: {} };
    },
  };
  const store = await openSessionAt(file);
  const session = wrap(store, [tool]);
  faux.setResponses([
    ...Array.from({ length: rounds }, (_, n) =>
      fauxAssistantMessage(fauxToolCall("step", { n }), { stopReason: "toolUse" }),
    ),
    fauxAssistantMessage("done"),
  ]);
  const events: HarnessEvent[] = [];
  session.subscribe(async (event) => {
    if (events.length === 0) await runFinishedItsTools;
    events.push(event);
  });
  await session.prompt("take every step");

  const persisted = (await store.getEntries()).filter((entry) => entry.type === "message");
  expect(persisted).toHaveLength(2 * rounds + 2);
  expect(events.filter((event) => event.type === "message_end")).toHaveLength(2 * rounds + 2);
  const starts = events.filter((event) => event.type === "tool_execution_start");
  expect(starts.map((event) => event.args)).toEqual(
    Array.from({ length: rounds }, (_, n) => ({ n })),
  );
  expect(events.filter((event) => event.type === "tool_execution_end")).toHaveLength(rounds);
  expect(events.at(-1)).toMatchObject({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "done" }] },
  });
  expect(session.getLastRunStats()).toMatchObject({ toolCalls: rounds });
});

test("persisted provider thinking level survives close/reopen", async () => {
  const { faux, file, wrap } = setup();
  const store = await openSessionAt(file);
  const session = wrap(store);
  faux.setResponses([{ ...fauxAssistantMessage("deep answer"), providerThinkingLevel: "high" }]);
  await session.prompt("think hard");
  await store.close();

  const reopened = await openSessionAt(file);
  stores.push(reopened);
  const persisted = (await reopened.getEntries()).filter((entry) => entry.type === "message");
  const assistantEntry = persisted.find(
    (entry) => entry.type === "message" && entry.message.role === "assistant",
  );
  expect(assistantEntry).toBeDefined();
  expect(
    assistantEntry?.type === "message" && assistantEntry.message.role === "assistant"
      ? assistantEntry.message.providerThinkingLevel
      : undefined,
  ).toBe("high");
});

test("a successful native retry preserves reasoning and charges both requests once", async () => {
  const { faux, file, models, model } = setup();
  const store = await openSessionAt(file);
  stores.push(store);
  const session = new MikanAgentSession({
    model,
    models,
    sessionStore: store,
    tools: [],
    thinkingLevel: "off",
    systemPrompt: "Test prompt",
    settings: { compaction: { enabled: false }, retry: { baseDelayMs: 1 } },
  });
  {
    faux.setResponses([
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 service unavailable" }),
      fauxAssistantMessage([
        { type: "thinking", thinking: "reasoning survives" },
        { type: "text", text: "recovered" },
      ]),
    ]);
    const events: HarnessEvent[] = [];
    session.subscribe((event) => {
      events.push(event);
    });
    const run = session.prompt("recover");
    await vi.waitFor(() =>
      expect(events.some((event) => event.type === "auto_retry_start")).toBe(true),
    );
    await run;
    expect(faux.state.callCount).toBe(2);
    expect(session.getLastRunStats().llmCalls).toBe(2);
    expect(JSON.stringify(await contextMessages(session))).toContain("reasoning survives");
  }
});

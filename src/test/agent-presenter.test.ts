import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { ConversationResponder } from "../runtime/types.js";
import {
  activateRunPresentation,
  attachSessionEventHandlers,
  createRunState,
} from "../harness/presenter.js";
import type { MikanAgentSession } from "../harness/session.js";
import type {
  PlatformToolRoles,
  HarnessEvent,
  HarnessEventListener,
  RunEvent,
} from "../harness/types.js";
import { startOperationSpan } from "../observability/index.js";
import * as log from "../log.js";

vi.mock("../observability/index.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../observability/index.js")>();
  return { ...original, startOperationSpan: vi.fn(original.startOperationSpan) };
});

const NO_PLATFORM_TOOLS: PlatformToolRoles = {
  platformTools: new Set(),
  finalResponseTools: new Set(),
};

function makeResponder(): ConversationResponder & {
  attachBytes(): Promise<void>;
  replaceResponse: ReturnType<typeof vi.fn>;
  respond: ReturnType<typeof vi.fn>;
  respondDiagnostic: ReturnType<typeof vi.fn>;
} {
  return {
    showsPartialAnswer: true,
    replaceResponse: vi.fn().mockResolvedValue(undefined),
    respond: vi.fn().mockResolvedValue(undefined),
    respondDiagnostic: vi.fn().mockResolvedValue(undefined),
    setTyping: vi.fn().mockResolvedValue(undefined),
    setWorking: vi.fn().mockResolvedValue(undefined),
    attachBytes: async () => {},
    uploadFile: vi.fn().mockResolvedValue(undefined),
    deleteResponse: vi.fn().mockResolvedValue(undefined),
    react: vi.fn().mockResolvedValue(undefined),
  };
}

function resettableRunState(state = createRunState()) {
  const {
    responder: _responder,
    logCtx: _logCtx,
    queue: _queue,
    triggerAttribution: _triggerAttribution,
    ...resettable
  } = state;
  return resettable;
}

function attachPresenter(
  platformToolRoles = NO_PLATFORM_TOOLS,
  publishRunEvent?: (event: RunEvent) => void,
) {
  let listener: HarnessEventListener | undefined;
  const session = {
    subscribe(next: HarnessEventListener) {
      listener = next;
      return () => undefined;
    },
  } as MikanAgentSession;
  const responder = makeResponder();
  const runState = createRunState();
  const runQueue = activateRunPresentation(runState, {
    responder,
    sessionConversation: "C1",
    userName: "alice",
    sessionUuid: "session-1",
    triggerAttribution: "@alice",
    publishRunEvent,
  });
  const model = fauxProvider().getModel();

  attachSessionEventHandlers({
    session,
    runState,
    model,
    agentConfig: { provider: "faux", model: model.id, thinkingLevel: "off" },
    platformToolRoles,
  });

  async function emit(event: HarnessEvent): Promise<void> {
    if (!listener) throw new Error("presenter listener was not attached");
    await listener(event);
  }

  return { emit, responder, runQueue, runState, session };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("Slack DM text-only receipt", () => {
  async function reply({
    liveSlackDm = true,
    status = "completed",
    toolCalls = 0,
    priorCall = false,
    failedTool = false,
    cancelled = false,
    text = "I've sent the login card.",
  } = {}) {
    const { responder, runState, runQueue, emit, session } = attachPresenter();
    runQueue.dispose();
    const presentation = activateRunPresentation(runState, {
      responder,
      liveSlackDm,
      sessionConversation: "D1",
      userName: "alice",
      sessionUuid: "session-1",
      triggerAttribution: undefined,
      signal: cancelled ? AbortSignal.abort() : undefined,
    });
    const answer = fauxAssistantMessage(text);
    Object.assign(session, {
      model: fauxProvider().getModel(),
      sessionStore: { getContextTokens: async () => 0 },
      getLastRunStats: () => ({ status, toolCalls, usage: answer.usage }),
      lastRunMessages: priorCall
        ? [fauxAssistantMessage(fauxToolCall("request_github_login", {})), answer]
        : [answer],
    });
    try {
      if (failedTool) {
        const tool = { toolName: "request_login", toolCallId: "opaque" };
        await emit({ type: "tool_execution_start", ...tool, args: {} });
        await emit({ type: "tool_execution_end", ...tool, result: { content: [] }, isError: true });
      }
      await emit({ type: "text_delta", delta: text });
      await emit({ type: "message_end", message: answer });
      await presentation.finish(session, {
        name: "slack",
        formattingGuide: "",
        users: [],
        channels: [],
      });
      return responder.replaceResponse.mock.calls;
    } finally {
      presentation.dispose();
    }
  }

  test("only the final replacement distinguishes a promise from action, preserving suggestions", async () => {
    const text = "I've sent the login card.\n↳ Try again";
    expect(await reply({ text })).toEqual([
      [text, { final: false }],
      [
        "_Text only · No tools called_\n\nI've sent the login card.",
        { final: true, suggestions: ["Try again"] },
      ],
    ]);
  });

  test("never forces a continuation for an answer that already fills one Slack message", async () => {
    const text = "x".repeat(35000);
    expect((await reply({ text })).at(-1)?.[0]).toBe(text);
  });

  test.each([
    { liveSlackDm: false },
    { status: "failed" },
    { status: "aborted" },
    { cancelled: true },
    { toolCalls: 1 },
    { priorCall: true },
    { failedTool: true },
  ])("does not assert zero tools for %j", async (options) => {
    const calls = await reply(options);
    expect(calls.at(-1)?.[0]).toContain("I've sent the login card.");
    expect(calls.at(-1)?.[0]).not.toContain("Text only");
  });
});

describe("presenter event routing", () => {
  test.each(["read", "slack_blockkit"])(
    "tool execution logs only metadata for %s",
    async (toolName) => {
      const stdout = vi.spyOn(console, "log").mockImplementation(() => {});
      const { emit, runQueue } = attachPresenter({
        platformTools: new Set(["slack_blockkit"]),
        finalResponseTools: new Set(),
      });
      for (const isError of [false, true]) {
        const toolCallId = isError ? "failed" : "succeeded";
        await emit({
          type: "tool_execution_start",
          toolName,
          toolCallId,
          args: { label: "oct_FIXTURE_LABEL", text: "oct_FIXTURE_INPUT" },
        });
        await emit({
          type: "tool_execution_end",
          toolName,
          toolCallId,
          isError,
          durationMs: 500,
          result: {
            content: [{ type: "text", text: isError ? "oct_FIXTURE_ERROR" : "oct_FIXTURE_RESULT" }],
          },
        });
      }
      await runQueue.wait();
      const logged = stdout.mock.calls.flat().join("\n");
      for (const field of ["LABEL", "INPUT", "RESULT", "ERROR"])
        expect.soft(logged).not.toContain(`oct_FIXTURE_${field}`);
      for (const status of [`↳ ${toolName}`, `✓ ${toolName} (0.5s)`, `✗ ${toolName} (0.5s)`])
        expect(logged).toContain(status);
    },
  );

  test("completed answers log their length without printing answer text or credentials", async () => {
    const stdout = vi.spyOn(console, "log").mockImplementation(() => {});
    const { emit, runQueue } = attachPresenter();
    const answer = "Private example sentence.\noct_SYNTHETIC_ONLY";
    await emit({ type: "message_end", message: fauxAssistantMessage(answer) });
    await runQueue.wait();
    const logged = stdout.mock.calls.flat().join("\n");
    expect.soft(logged).not.toContain("Private example sentence.");
    expect.soft(logged).not.toContain("oct_SYNTHETIC_ONLY");
    expect(logged).toContain(`Response (${answer.length} chars)`);
  });

  test("disposal ignores events until reactivation", async () => {
    const { emit, responder, runQueue, runState } = attachPresenter();
    runQueue.dispose();
    await emit({ type: "text_delta", delta: "ignored" });
    await runQueue.wait();
    expect(responder.replaceResponse).not.toHaveBeenCalled();

    const nextResponder = makeResponder();
    const next = activateRunPresentation(runState, {
      responder: nextResponder,
      sessionConversation: "C1",
      userName: "bob",
      sessionUuid: "session-1",
      triggerAttribution: undefined,
    });
    try {
      await emit({ type: "text_delta", delta: "next run" });
      await next.wait();
      expect(nextResponder.replaceResponse.mock.calls).toEqual([["next run", { final: false }]]);
      expect(responder.replaceResponse).not.toHaveBeenCalled();
    } finally {
      next.dispose();
    }
  });

  test("wait includes delayed output and disposal does not cancel already queued output", async () => {
    const { emit, responder, runQueue } = attachPresenter();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    responder.replaceResponse.mockImplementation(() => gate);
    await emit({ type: "text_delta", delta: "queued answer" });
    let settled = false;
    const waiting = runQueue.wait().then(() => {
      settled = true;
    });
    try {
      runQueue.dispose();
      await Promise.resolve();
      expect(responder.replaceResponse).toHaveBeenCalledWith("queued answer", { final: false });
      expect(settled).toBe(false);
    } finally {
      release();
      await waiting;
    }
    expect(settled).toBe(true);
  });

  test("routes the assistant start, delta, and end sequence", async () => {
    const { emit, responder, runQueue, runState } = attachPresenter();
    const partial = fauxAssistantMessage("Hel");
    const complete = fauxAssistantMessage("Hello");

    await emit({ type: "message_start", message: partial });
    await emit({ type: "text_delta", delta: "Hel" });
    await emit({ type: "message_end", message: complete });
    await runQueue.wait();

    expect(runState.llmCallCount).toBe(1);
    expect(runState.assistantMessageCount).toBe(1);
    expect(runState.outputCharacters).toBe(5);
    expect(runState.responseModel).toBe(complete.model);
    expect(runState.firstTokenLatencyMs).toBeTypeOf("number");
    expect(runState.stopReason).toBe("stop");
    expect(responder.replaceResponse.mock.calls).toEqual([["Hel", { final: false }]]);
  });

  test("keeps the tool checklist above the final answer while the answer streams", async () => {
    const presenter = attachPresenter();
    const { responder, runQueue } = presenter;
    const emit = async (event: HarnessEvent) => {
      await presenter.emit(event);
      await runQueue.wait();
    };
    const partial = fauxAssistantMessage("Done");

    await emit({
      type: "tool_execution_start",
      toolCallId: "tool-1",
      toolName: "read",
      args: { label: "Inspect file" },
    });
    await emit({
      type: "tool_execution_end",
      toolCallId: "tool-1",
      toolName: "read",
      isError: false,
      result: { content: [{ type: "text", text: "ok" }] },
    });
    await emit({ type: "message_start", message: partial });
    for (const delta of ["Do", "ne"]) {
      await emit({ type: "text_delta", delta });
    }
    await runQueue.wait();

    expect(responder.replaceResponse.mock.calls.map(([view]) => view)).toEqual([
      "• Inspect file",
      "✓ Inspect file",
      "✓ Inspect file\n\nDo",
      "✓ Inspect file\n\nDone",
    ]);
  });

  test("keeps the text written before a tool call until the next answer replaces it", async () => {
    const presenter = attachPresenter();
    const { responder, runQueue } = presenter;
    const emit = async (event: HarnessEvent) => {
      await presenter.emit(event);
      await runQueue.wait();
    };
    const streamDelta = (delta: string) => emit({ type: "text_delta", delta });

    await streamDelta("Checking");
    await emit({
      type: "tool_execution_start",
      toolCallId: "tool-1",
      toolName: "read",
      args: { label: "Inspect file" },
    });
    await emit({
      type: "tool_execution_end",
      toolCallId: "tool-1",
      toolName: "read",
      isError: false,
      result: { content: [{ type: "text", text: "ok" }] },
    });
    await streamDelta("Done");
    await runQueue.wait();

    expect(responder.replaceResponse.mock.calls.map(([view]) => view)).toEqual([
      "Checking",
      "• Inspect file\n\nChecking",
      "✓ Inspect file\n\nChecking",
      "✓ Inspect file\n\nDone",
    ]);
  });

  test("publishes each run event to the run's observer alongside the responder", async () => {
    const published: RunEvent[] = [];
    const { emit, runQueue, responder } = attachPresenter(NO_PLATFORM_TOOLS, (event) =>
      published.push(event),
    );

    await emit({
      type: "tool_execution_start",
      toolCallId: "tool-1",
      toolName: "read",
      args: { label: "Inspect file" },
    });
    await emit({ type: "message_start", message: fauxAssistantMessage("x") });
    await runQueue.wait();

    expect(published).toEqual([
      {
        type: "tool_started",
        toolCallId: "tool-1",
        toolName: "read",
        label: "Inspect file",
      },
    ]);
    expect(responder.replaceResponse).toHaveBeenCalledWith("• Inspect file", { final: false });
  });

  test("acknowledges the user's message once when the run starts its first work tool", async () => {
    const { emit, responder, runQueue } = attachPresenter();
    const start = (toolCallId: string, toolName: string) =>
      emit({ type: "tool_execution_start", toolCallId, toolName, args: { label: toolName } });

    await start("t0", "react");
    expect(responder.react).not.toHaveBeenCalled();
    await start("t1", "bash");
    await start("t2", "read");
    await runQueue.wait();

    expect(responder.react).toHaveBeenCalledTimes(1);
    expect(responder.react).toHaveBeenCalledWith("saluting_face");
  });

  test("a failed acknowledgement reaction does not surface as a chat error", async () => {
    const { emit, responder, runQueue } = attachPresenter();
    responder.react = vi.fn().mockRejectedValue(new Error("reaction not allowed"));

    await emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: {} });
    await runQueue.wait();

    expect(responder.respondDiagnostic).not.toHaveBeenCalled();
  });

  test("routes tool start and end while keeping pending state in sync", async () => {
    const { emit, responder, runQueue, runState } = attachPresenter();

    await emit({
      type: "tool_execution_start",
      toolCallId: "tool-1",
      toolName: "read",
      args: { label: "Inspect file" },
    });
    expect(runState.pendingTools.has("tool-1")).toBe(true);

    await emit({
      type: "tool_execution_end",
      toolCallId: "tool-1",
      toolName: "read",
      result: { content: [{ type: "text", text: "contents" }] },
      isError: false,
    });
    await runQueue.wait();

    expect(runState.pendingTools.has("tool-1")).toBe(false);
    expect(runState.toolCallCount).toBe(1);
    expect(runState.toolErrorCount).toBe(0);
    expect(runState.toolInputCharacters).toBeGreaterThan(0);
    expect(runState.toolOutputCharacters).toBe(
      JSON.stringify({ content: [{ type: "text", text: "contents" }] }).length,
    );
    expect(runState.toolProgress.get("tool-1")).toEqual({
      label: "Inspect file",
      status: "done",
    });
    expect(responder.replaceResponse.mock.calls.map(([text]) => text)).toEqual([
      "• Inspect file",
      "✓ Inspect file",
    ]);
  });

  test("a successful call to a declared final-response tool suppresses the assistant's final text", async () => {
    const { emit, responder, runQueue, runState } = attachPresenter({
      platformTools: new Set(["post_card"]),
      finalResponseTools: new Set(["post_card"]),
    });

    await emit({
      type: "tool_execution_start",
      toolCallId: "card-1",
      toolName: "post_card",
      args: { label: "Post card" },
    });
    await emit({
      type: "tool_execution_end",
      toolCallId: "card-1",
      toolName: "post_card",
      result: { content: [{ type: "text", text: "posted" }] },
      isError: false,
    });
    await emit({ type: "message_end", message: fauxAssistantMessage("do not post this") });
    await runQueue.wait();

    expect(runState.finalResponseHandledByTool).toBe(true);
    expect(JSON.stringify(responder.replaceResponse.mock.calls)).not.toContain("do not post this");
  });

  test("a failed or undeclared tool call does not claim the final response", async () => {
    const { emit, runState } = attachPresenter({
      platformTools: new Set(["post_card"]),
      finalResponseTools: new Set(["post_card"]),
    });

    await emit({
      type: "tool_execution_end",
      toolCallId: "card-1",
      toolName: "post_card",
      result: { content: [{ type: "text", text: "failed" }] },
      isError: true,
    });
    await emit({
      type: "tool_execution_end",
      toolCallId: "other-1",
      toolName: "slack_blockkit",
      result: { content: [{ type: "text", text: "posted" }] },
      isError: false,
    });

    expect(runState.finalResponseHandledByTool).toBe(false);
  });

  test("categorizes declared platform tools as platform tools", async () => {
    const { emit } = attachPresenter({
      platformTools: new Set(["post_card"]),
      finalResponseTools: new Set(),
    });
    const startSpan = vi.mocked(startOperationSpan);
    startSpan.mockClear();

    await emit({
      type: "tool_execution_start",
      toolCallId: "card-1",
      toolName: "post_card",
      args: { label: "Post card" },
    });
    await emit({
      type: "tool_execution_start",
      toolCallId: "blockkit-1",
      toolName: "slack_blockkit",
      args: { label: "Post blocks" },
    });

    expect(startSpan.mock.calls.map(([, attrs]) => attrs?.["mikan.tool.category"])).toEqual([
      "platform",
      "function",
    ]);
  });

  test("prefixes jev progress labels so users can tell which steps came from it", async () => {
    const { emit, runState } = attachPresenter();

    await emit({
      type: "tool_execution_start",
      toolCallId: "tool-jev",
      toolName: "jev",
      args: { label: "Classify urgency" },
    });
    expect(runState.toolProgress.get("tool-jev")).toEqual({
      label: "jev · Classify urgency",
      status: "running",
    });
  });

  test("does not double the tool name when jev is called without a label", async () => {
    const { emit, runState } = attachPresenter();

    await emit({
      type: "tool_execution_start",
      toolCallId: "tool-jev-nolabel",
      toolName: "jev",
      args: {},
    });
    expect(runState.toolProgress.get("tool-jev-nolabel")).toEqual({
      label: "jev",
      status: "running",
    });
  });

  test("retains completed progress in start order while parallel tools settle out of order", async () => {
    const { emit, responder, runQueue, runState } = attachPresenter();
    try {
      for (const id of ["first", "second"]) {
        await emit({
          type: "tool_execution_start",
          toolCallId: id,
          toolName: "read",
          args: { label: id },
        });
      }
      await runQueue.wait();
      expect([...runState.pendingTools.keys()]).toEqual(["first", "second"]);

      await emit({
        type: "tool_execution_end",
        toolCallId: "second",
        toolName: "read",
        result: { content: [{ type: "text", text: "failed" }] },
        isError: true,
      });
      await runQueue.wait();
      expect([...runState.pendingTools.keys()]).toEqual(["first"]);
      expect(responder.replaceResponse).toHaveBeenLastCalledWith("• first\n✗ second", {
        final: false,
      });

      await emit({
        type: "tool_execution_end",
        toolCallId: "first",
        toolName: "read",
        result: { content: [{ type: "text", text: "contents" }] },
        isError: false,
      });
      await runQueue.wait();
      expect(runState.pendingTools.size).toBe(0);
      expect([...runState.toolProgress.keys()]).toEqual(["first", "second"]);
      expect(responder.replaceResponse).toHaveBeenLastCalledWith("✓ first\n✗ second", {
        final: false,
      });

      await emit({ type: "text_delta", delta: "answer" });
      await runQueue.wait();
      expect(responder.replaceResponse).toHaveBeenLastCalledWith("✓ first\n✗ second\n\nanswer", {
        final: false,
      });
    } finally {
      runQueue.dispose();
    }
  });

  test("routes compaction, retry, and budget lifecycle diagnostics", async () => {
    const { emit, responder, runQueue, runState } = attachPresenter();

    await emit({ type: "compaction_start", reason: "threshold" });
    await emit({
      type: "auto_retry_start",
      attempt: 1,
      maxAttempts: 3,
      delayMs: 10,
      errorMessage: "temporary failure",
    });
    await emit({
      type: "budget_exceeded",
      reason: "call limit",
      tokens: 100,
      costUsd: 0.1,
      llmCalls: 2,
      durationMs: 500,
    });
    await runQueue.wait();

    expect(responder.replaceResponse.mock.calls.map(([text]) => text)).toEqual([
      "_Compacting context..._",
      "_Retrying (1/3)..._",
    ]);
    expect(responder.respondDiagnostic).toHaveBeenCalledWith(
      "Stopped: run budget exceeded (call limit)\nRan 1s: 2 model calls, no tool calls.",
      { style: "error" },
    );
    expect(runState.compactionCount).toBe(1);
    expect(runState.retryCount).toBe(1);
    expect(runState.budgetExceeded).toBe(true);
  });

  test("a budget stop reports where the run spent its time", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 0 });
    const { emit, responder, runQueue } = attachPresenter();
    const tool = async (id: string, label: string, from: number, to?: number, isError = false) => {
      vi.setSystemTime(from);
      await emit({
        type: "tool_execution_start",
        toolCallId: id,
        toolName: "bash",
        args: { label },
      });
      if (to === undefined) return;
      vi.setSystemTime(to);
      await emit({
        type: "tool_execution_end",
        toolCallId: id,
        toolName: "bash",
        result: { content: [] },
        isError,
      });
    };
    try {
      await tool("t1", "Read the query notes", 1_000, 1_400);
      await tool("t2", "Query six weeks", 10_000, 138_000, true);
      await tool("t3", "Retry six weeks", 150_000, 277_000);
      await tool("t4", "Query one day", 300_000, 313_000);
      await tool("t5", "Query one week", 552_000);
      vi.setSystemTime(600_001);
      await emit({
        type: "budget_exceeded",
        reason: "600001ms >= 600000ms limit",
        tokens: 100,
        costUsd: 0.1,
        llmCalls: 9,
        durationMs: 600_001,
      });
      await runQueue.wait();
    } finally {
      vi.useRealTimers();
    }

    expect(responder.respondDiagnostic).toHaveBeenCalledWith(
      [
        "Stopped: run budget exceeded (600001ms >= 600000ms limit)",
        "Ran 10m 0s: 9 model calls, 5 tool calls (1 failed) that took 5m 16s in total.",
        "Slowest steps:",
        "• Query six weeks (bash): 2m 8s, failed",
        "• Retry six weeks (bash): 2m 7s",
        "• Query one day (bash): 13s",
        "Still running when stopped: Query one week (bash), 48s",
      ].join("\n"),
      { style: "error" },
    );
  });

  test("a budget stop reports Pi's execution time of a finished step", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 0 });
    const { emit, responder, runQueue } = attachPresenter();
    try {
      await emit({
        type: "tool_execution_start",
        toolCallId: "t1",
        toolName: "bash",
        args: { label: "Query six weeks" },
      });
      vi.setSystemTime(140_000);
      await emit({
        type: "tool_execution_end",
        toolCallId: "t1",
        toolName: "bash",
        result: { content: [] },
        isError: false,
        durationMs: 128_000,
      });
      await emit({
        type: "budget_exceeded",
        reason: "call limit",
        tokens: 100,
        costUsd: 0.1,
        llmCalls: 2,
        durationMs: 140_000,
      });
      await runQueue.wait();
    } finally {
      vi.useRealTimers();
    }

    expect(responder.respondDiagnostic).toHaveBeenCalledWith(
      [
        "Stopped: run budget exceeded (call limit)",
        "Ran 2m 20s: 2 model calls, 1 tool calls that took 2m 8s in total.",
        "Slowest steps:",
        "• Query six weeks (bash): 2m 8s",
      ].join("\n"),
      { style: "error" },
    );
  });

  test("reactivation clears completed tool progress and attribution", async () => {
    const { emit, responder, runQueue, runState } = attachPresenter();
    try {
      await emit({
        type: "tool_execution_start",
        toolCallId: "tool-1",
        toolName: "read",
        args: { label: "Inspect file" },
      });
      await emit({
        type: "tool_execution_end",
        toolCallId: "tool-1",
        toolName: "read",
        result: { content: [{ type: "text", text: "contents" }] },
        isError: false,
      });
      await emit({ type: "text_delta", delta: "first answer" });
      await runQueue.wait();
      expect(responder.replaceResponse).toHaveBeenLastCalledWith("✓ Inspect file\n\nfirst answer", {
        final: false,
      });

      await emit({
        type: "tool_execution_start",
        toolCallId: "tool-2",
        toolName: "read",
        args: { label: "Inspect code" },
      });
      await emit({
        type: "tool_execution_end",
        toolCallId: "tool-2",
        toolName: "read",
        result: { content: [{ type: "text", text: "done" }] },
        isError: false,
      });
      await runQueue.wait();
      expect(responder.replaceResponse).toHaveBeenLastCalledWith(
        expect.stringContaining("Inspect code"),
        { final: false },
      );
      expect(runState.toolProgress.size).toBe(2);
    } finally {
      runQueue.dispose();
    }

    const nextResponder = makeResponder();
    const next = activateRunPresentation(runState, {
      responder: nextResponder,
      sessionConversation: "C1",
      userName: "bob",
      sessionUuid: "session-1",
      triggerAttribution: undefined,
    });
    try {
      expect(resettableRunState(runState)).toEqual(resettableRunState());
      expect(runState.triggerAttribution).toBeUndefined();
      const previousCalls = responder.replaceResponse.mock.calls.length;
      await emit({ type: "text_delta", delta: "second answer" });
      await next.wait();
      expect(nextResponder.replaceResponse.mock.calls).toEqual([
        ["second answer", { final: false }],
      ]);
      expect(responder.replaceResponse).toHaveBeenCalledTimes(previousCalls);
    } finally {
      next.dispose();
    }
  });
});

test.each([
  ["while the turn is live", false, 1],
  ["after the turn was cancelled", true, 0],
])("a failed progress update %s", async (_label, cancelled, reports) => {
  const responder = makeResponder();
  responder.replaceResponse.mockRejectedValue(new Error("update refused"));
  const cancellation = new AbortController();
  const warning = vi.spyOn(log, "logWarning").mockImplementation(() => {});
  if (cancelled) cancellation.abort();
  const runState = createRunState();
  const presentation = activateRunPresentation(runState, {
    responder,
    sessionConversation: "C1",
    userName: "alice",
    sessionUuid: "session-1",
    triggerAttribution: undefined,
    signal: cancellation.signal,
  });
  runState.queue?.enqueue(() => responder.replaceResponse("progress"), "tool progress update");
  await presentation.wait();

  expect(warning.mock.calls.filter(([text]) => text.startsWith("API error"))).toHaveLength(reports);
  expect(responder.respondDiagnostic).toHaveBeenCalledTimes(reports);
});

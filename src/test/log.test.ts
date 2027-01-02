import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as log from "../log.js";
import type { LogContext } from "../log.js";

const ANSI = /\x1b\[[0-9;]*m/g;

function captureConsole() {
  const lines: string[] = [];
  const spy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    lines.push(
      args
        .map((a) => String(a))
        .join(" ")
        .replace(ANSI, ""),
    );
  });
  return { lines, spy, output: () => lines.join("\n") };
}

describe("log context formatting", () => {
  let cap: ReturnType<typeof captureConsole>;

  beforeEach(() => {
    cap = captureConsole();
  });

  afterEach(() => {
    cap.spy.mockRestore();
  });

  test("formats DM conversations using the user name", () => {
    const ctx: LogContext = { conversationId: "D123", userName: "alice" };
    log.logResponse(ctx, 8);
    expect(cap.output()).toContain("[DM:alice]");
    expect(cap.output()).toContain("Response (8 chars)");
  });

  test("falls back to the conversation id for DMs without a user name", () => {
    log.logResponse({ conversationId: "D999" }, 4);
    expect(cap.output()).toContain("[DM:D999]");
  });

  test("prefixes channel names with # and includes the session id", () => {
    const ctx: LogContext = {
      conversationId: "C1",
      conversationName: "general",
      userName: "bob",
      sessionId: "s7",
    };
    log.logResponse(ctx, 5);
    expect(cap.output()).toContain("[#general:bob:s7]");
  });

  test("does not double-prefix a conversation name already starting with #", () => {
    log.logResponse({ conversationId: "C1", conversationName: "#ops", userName: "bob" }, 1);
    expect(cap.output()).toContain("[#ops:bob]");
    expect(cap.output()).not.toContain("##ops");
  });

  test("uses 'unknown' for a channel message without a user name", () => {
    log.logResponse({ conversationId: "C1", conversationName: "general" }, 1);
    expect(cap.output()).toContain("[#general:unknown]");
  });
});

describe("log tool + response output", () => {
  let cap: ReturnType<typeof captureConsole>;
  const ctx: LogContext = { conversationId: "C1", conversationName: "general", userName: "bob" };

  beforeEach(() => {
    cap = captureConsole();
  });

  afterEach(() => {
    cap.spy.mockRestore();
  });

  test("logs only the tool lifecycle and duration", () => {
    log.logToolStart(ctx, "read");
    log.logToolSuccess(ctx, "read", 1500);
    log.logToolError(ctx, "read", 500);
    expect(cap.lines).toEqual([
      expect.stringMatching(/↳ read$/),
      expect.stringMatching(/✓ read \(1\.5s\)$/),
      expect.stringMatching(/✗ read \(0\.5s\)$/),
    ]);
  });

  test("logs the thinking part length without its content", () => {
    log.logThinking(ctx, 18);
    const out = cap.output();
    expect(out).not.toContain("oct_SYNTHETIC_ONLY");
    expect(out).toContain("💭 Thinking (18 chars)");
  });

  test("shows the model display name only when it differs from the model id", () => {
    log.logAgentRunStart(ctx, "anthropic", "claude-x", "Claude X");
    log.logAgentRunStart(ctx, "anthropic", "claude-y", "claude-y");
    const [withName, withoutName] = cap.lines;
    expect(withName).toContain("anthropic/claude-x (Claude X)");
    expect(withoutName).toContain("anthropic/claude-y");
    expect(withoutName).not.toContain("(claude-y)");
  });
});

describe("log usage summary", () => {
  let cap: ReturnType<typeof captureConsole>;
  const ctx: LogContext = { conversationId: "C1", conversationName: "general", userName: "bob" };
  const usage = {
    input: 1200,
    output: 3400,
    cacheRead: 800,
    cacheWrite: 0,
    cost: { input: 0.01, output: 0.02, cacheRead: 0.005, cacheWrite: 0, total: 0.035 },
  };

  beforeEach(() => {
    cap = captureConsole();
  });

  afterEach(() => {
    cap.spy.mockRestore();
  });

  test("returns a markdown summary and computes the cache-hit percentage", () => {
    const summary = log.logUsageSummary(ctx, usage);
    expect(summary).toContain("_Usage Summary_");
    expect(summary).toContain("Input: 1,200 tokens");
    expect(summary).toContain("Output: 3,400 tokens");
    expect(summary).toContain("CH 40.0%");
    expect(summary).toContain("Cost: *$0.0350*");
    expect(summary).not.toContain("Context:");
  });

  test("cache writes are included and a provider total need not equal the catalog estimate", () => {
    const summary = log.logUsageSummary(ctx, {
      ...usage,
      cacheWrite: 50,
      cost: { ...usage.cost, cacheWrite: 0.004, total: 0.03, totalFromProvider: true },
    });
    expect(summary).toContain("$0.0040 cache write");
    expect(summary).toContain("Cost: *$0.0300*");
    expect(summary).not.toContain("= *$0.0300*");
  });

  test("console line shows cache hits next to fresh input, and omits them when zero", () => {
    log.logUsageSummary(ctx, usage);
    expect(cap.output()).toContain("in 1,200 (+800 cached) → out 3,400 = $0.0350");

    cap.lines.length = 0;
    log.logUsageSummary(ctx, { ...usage, cacheRead: 0 });
    expect(cap.output()).toContain("in 1,200 → out 3,400");
    expect(cap.output()).not.toContain("cached");
  });

  test("reports 0.0% cache hit when there is no cacheable input", () => {
    const summary = log.logUsageSummary(ctx, {
      ...usage,
      input: 0,
      cacheRead: 0,
      cacheWrite: 0,
    });
    expect(summary).toContain("CH 0.0%");
  });

  test("includes a context line with human-friendly token counts when provided", () => {
    const summary = log.logUsageSummary(ctx, usage, 5_000, 200_000);
    expect(summary).toContain("Context: 5.0k / 200k (2.5%)");
  });

  test("formats sub-thousand context counts without a suffix", () => {
    const summary = log.logUsageSummary(ctx, usage, 500, 1_000_000);
    expect(summary).toContain("Context: 500 / 1.0M");
  });
});

describe("log system + startup messages", () => {
  let cap: ReturnType<typeof captureConsole>;

  beforeEach(() => {
    cap = captureConsole();
  });

  afterEach(() => {
    cap.spy.mockRestore();
  });

  test("logInfo and logWarning emit system-tagged lines", () => {
    log.logInfo("booted");
    log.logWarning("careful", "extra detail");
    const out = cap.output();
    expect(out).toContain("[system] booted");
    expect(out).toContain("⚠ careful");
    expect(out).toContain("extra detail");
  });

  test("logWarning omits the detail block when no details are given", () => {
    log.logWarning("just a warning");
    expect(cap.lines.length).toBe(1);
  });

  test("startup, connect and backfill lines render", () => {
    log.logStartup("/work", "host");
    log.logConnected("slack");
    log.logBackfillStart(3);
    log.logBackfillChannel("general", 42);
    log.logBackfillComplete(100, 2500);
    const out = cap.output();
    expect(out).toContain("Working directory: /work");
    expect(out).toContain("Sandbox: host");
    expect(out).toContain("connected to slack");
    expect(out).toContain("Backfilling 3 channels");
    expect(out).toContain("#general: 42 messages");
    expect(out).toContain("Backfill complete: 100 messages in 2.5s");
  });
});

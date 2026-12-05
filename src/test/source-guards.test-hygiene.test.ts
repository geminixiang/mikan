import ts from "typescript";
import { describe, expect, test } from "vitest";
import { collectNodes, describeLocation, parseSource, scanSourceTree } from "./source-scan.js";

interface Budget {
  count: number;
  reason: string;
}

const testSources = scanSourceTree().filter((source) => source.file.startsWith("src/test/"));
const minimumTestFiles = 150;

const fixedSleepBudget: Record<string, Budget> = {
  "src/test/session-runtime.test.ts": {
    count: 1,
    reason: "shows a second run has not started while the first holds the session",
  },
  "src/test/slack-bot.test.ts": {
    count: 3,
    reason: "two windows show a redelivery and a history read start nothing more; one loop yields",
  },
  "src/test/slack-input-pipeline.test.ts": {
    count: 3,
    reason: "windows after the expected runs show that no further run starts",
  },
};

const globalReplacementBudget: Record<string, Budget> = {
  "src/test/generate-image-tool.test.ts": {
    count: 3,
    reason: "the tool calls global fetch and takes no client",
  },
  "src/test/harness-http.test.ts": {
    count: 2,
    reason: "the subject is configureHttpDispatcher, which installs global fetch",
  },
  "src/test/harness-jev.test.ts": {
    count: 2,
    reason: "pi-ai's provider transport calls global fetch",
  },
  "src/test/link-server.test.ts": {
    count: 2,
    reason: "the OAuth token exchange calls global fetch",
  },
  "src/test/oauth-link-server.test.ts": {
    count: 2,
    reason: "the OAuth token exchange calls global fetch",
  },
};

function fixedSleepPositions(source: ts.SourceFile): number[] {
  return collectNodes(source, (node) => {
    if (!ts.isNewExpression(node) || node.expression.getText(source) !== "Promise") return false;
    const executor = node.arguments?.[0];
    if (!executor || !(ts.isArrowFunction(executor) || ts.isFunctionExpression(executor))) {
      return false;
    }
    const resolve = executor.parameters[0]?.name.getText(source);
    return (
      collectNodes(
        executor.body,
        (inner) =>
          ts.isCallExpression(inner) &&
          /(^|\.)setTimeout$/.test(inner.expression.getText(source)) &&
          inner.arguments[0]?.getText(source) === resolve,
      ).length > 0
    );
  }).map((node) => node.getStart(source));
}

function globalReplacementPositions(source: ts.SourceFile): number[] {
  return collectNodes(source, (node) => {
    if (ts.isCallExpression(node)) return node.expression.getText(source) === "vi.stubGlobal";
    return (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      /^(globalThis|global)\.\w+$/.test(node.left.getText(source))
    );
  }).map((node) => node.getStart(source));
}

function counts(find: (source: ts.SourceFile) => number[]): Record<string, number> {
  return Object.fromEntries(
    testSources
      .map(({ file, ast }) => [file, find(ast).length] as const)
      .filter(([, count]) => count > 0),
  );
}

function overBudget(
  find: (source: ts.SourceFile) => number[],
  budget: Record<string, Budget>,
): string[] {
  return testSources.flatMap(({ file, ast }) =>
    find(ast)
      .slice(budget[file]?.count ?? 0)
      .map((position) => describeLocation(ast, position)),
  );
}

function budgetCounts(budget: Record<string, Budget>): Record<string, number> {
  return Object.fromEntries(Object.entries(budget).map(([file, { count }]) => [file, count]));
}

describe("test hygiene guard patterns", () => {
  test("scans the test tree and every budget carries a reason", () => {
    expect(testSources.length).toBeGreaterThanOrEqual(minimumTestFiles);
    const unexplained = [fixedSleepBudget, globalReplacementBudget].flatMap((budget) =>
      Object.entries(budget)
        .filter(([, { reason }]) => reason.trim() === "")
        .map(([file]) => file),
    );
    expect(unexplained).toEqual([]);
  });

  test("recognizes a fixed sleep, not a deferred gate or a timeout that rejects", () => {
    const count = (code: string) => fixedSleepPositions(parseSource("x.test.ts", code)).length;
    expect(count("await new Promise((resolve) => setTimeout(resolve, 20));")).toBe(1);
    expect(count("await new Promise<void>((r) => { setTimeout(r, 0); });")).toBe(1);
    expect(count("await new Promise(function (done) { globalThis.setTimeout(done, 5); });")).toBe(
      1,
    );
    expect(count("const gate = new Promise<void>((resolve) => { release = resolve; });")).toBe(0);
    expect(
      count('await new Promise((_, reject) => setTimeout(() => reject(new Error("late")), 1000));'),
    ).toBe(0);
    expect(count("await vi.waitFor(() => expect(spy).toHaveBeenCalled());")).toBe(0);
  });

  test("recognizes a replaced process global, not a read or a local", () => {
    const count = (code: string) =>
      globalReplacementPositions(parseSource("x.test.ts", code)).length;
    expect(count("globalThis.fetch = fetchMock;")).toBe(1);
    expect(count("global.fetch = originalFetch;")).toBe(1);
    expect(count('vi.stubGlobal("fetch", fetchMock);')).toBe(1);
    expect(count("const original = globalThis.fetch;")).toBe(0);
    expect(count("const tool = createTool({ fetch: fetchMock });")).toBe(0);
    expect(count("options.fetch = fetchMock;")).toBe(0);
  });
});

describe("fixed-sleep ratchet", () => {
  test("a test awaits the outcome it asserts; a fixed sleep stays within its file's budget", () => {
    expect(
      overBudget(fixedSleepPositions, fixedSleepBudget),
      "A sleep passes or fails with machine load. Await the outcome with vi.waitFor or a deferred gate; use elapsed time only when timing is under test.",
    ).toEqual([]);
  });

  test("lowers each per-file budget as soon as its sleeps are removed", () => {
    expect(counts(fixedSleepPositions)).toEqual(budgetCounts(fixedSleepBudget));
  });
});

describe("process-global replacement ratchet", () => {
  test("a test injects its client; a replaced global stays within its file's budget", () => {
    expect(
      overBudget(globalReplacementPositions, globalReplacementBudget),
      "A replaced process global leaks into other tests. Inject the client into the operation that owns it and keep the production default.",
    ).toEqual([]);
  });

  test("lowers each per-file budget as soon as its replacements are removed", () => {
    expect(counts(globalReplacementPositions)).toEqual(budgetCounts(globalReplacementBudget));
  });
});

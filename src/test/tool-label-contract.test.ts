import { createEventTool } from "../harness/tools/event.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import { describe, expect, test, vi } from "vitest";
import { createMikanTools, platformToolBindings } from "../harness/tools/index.js";
import { createGithubToolPack } from "../adapters/github/tool-pack.js";
import type { PlatformGithubOps } from "../adapters/github/types.js";
import type { EventStore } from "../events/types.js";
import { createOfficeAddress } from "../office/index.js";
import { isRecord } from "../unknown-values.js";
import { createWorkspace } from "./workspace-fixture.js";

const address = createOfficeAddress("slack", "C1");
const workspace = createWorkspace({
  root: join(tmpdir(), "mikan-label-contract"),
  stateDir: join(tmpdir(), "mikan-label-contract-state"),
});

function mockGithubOps(): PlatformGithubOps {
  return {
    createPullRequest: vi.fn(),
    getChecks: vi.fn(),
    getJobLog: vi.fn(),
    replyToReviewThread: vi.fn(),
    readGithub: vi.fn(),
    manageIssue: vi.fn(),
  };
}

function mockEventStore(): EventStore {
  return {
    address: createOfficeAddress("slack", "C1"),
    create: vi.fn(),
    list: vi.fn().mockResolvedValue([]),
    read: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  };
}

const EXEMPT_TOOL_NAMES = new Set(["event", "read", "write", "edit", "bash"]);

function assembledTools() {
  return createMikanTools(
    { env: () => undefined },
    createEventTool(mockEventStore()),
    {},
    platformToolBindings([
      (invocation) =>
        createGithubToolPack(mockGithubOps(), new Set(["triage", "push"]), invocation),
    ]),
  ).tools;
}

function rootProblem(schema: unknown): string | undefined {
  if (!isRecord(schema)) return "is not a schema object";
  const combinator = ["anyOf", "oneOf", "allOf", "not", "enum"].find((key) => key in schema);
  if (combinator) return `has ${combinator} at its root`;
  return schema.type === "object" ? undefined : `has root type ${String(schema.type)}`;
}

describe("every provider-facing tool schema has an object root", () => {
  test("recognizes unions and non-objects at the root, not inside it", () => {
    const one = Type.Object({ mode: Type.Literal("one") });
    const two = Type.Object({ mode: Type.Literal("two") });
    expect(rootProblem(Type.Union([one, two]))).toBe("has anyOf at its root");
    expect(rootProblem(Type.Intersect([one, two]))).toBe("has allOf at its root");
    expect(rootProblem(Type.Array(Type.String()))).toBe("has root type array");
    expect(rootProblem(Type.Object({ mode: Type.Union([Type.String(), Type.Number()]) }))).toBe(
      undefined,
    );
  });

  test("across the full assembled tool list, because OpenAI rejects a top-level union", () => {
    const tools = assembledTools();
    const problems = tools.flatMap((tool) => {
      const problem = rootProblem(tool.parameters);
      return problem ? [`${tool.name} ${problem}; validate alternate modes inside the object`] : [];
    });
    expect(problems).toEqual([]);
    expect(tools.length).toBeGreaterThan(10);
  });
});

describe("tools that need a host capability", () => {
  test("a runner cannot expose a guest-file launcher even when supplied a legacy job sink", () => {
    const { tools } = Reflect.apply(createMikanTools, undefined, [
      { env: () => undefined },
      createEventTool(mockEventStore()),
      {},
      platformToolBindings(),
      undefined,
      { sink: { register: vi.fn(), forget: vi.fn() }, office: workspace.office(address) },
    ]);
    expect(tools.map((tool: { name: string }) => tool.name)).not.toContain("bash_background");
    expect(assembledTools().map((tool) => tool.name)).not.toContain("bash_background");
  });
});

describe("every agent-facing tool requires a label parameter", () => {
  test("across the full assembled tool list, including the GitHub platform pack", () => {
    const tools = assembledTools();
    expect(tools.map((tool) => tool.name)).not.toContain("start_job");

    const missing: string[] = [];
    for (const tool of tools) {
      if (EXEMPT_TOOL_NAMES.has(tool.name)) continue;
      const schema = tool.parameters as { required?: string[] };
      if (!schema.required?.includes("label")) missing.push(tool.name);
    }

    expect(
      missing,
      "The system prompt promises a label on every tool and the presenter shows it as the run's current step; the TypeScript type does not carry the JSON Schema required list, so a missing label compiles. Use defineHostFnTool, which injects it.",
    ).toEqual([]);
    expect(tools.length).toBeGreaterThan(10);
  });
});

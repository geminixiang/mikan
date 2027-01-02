import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type MutableModels,
} from "@earendil-works/pi-ai";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { afterEach, expect, test, vi } from "vitest";
import { OfficeEventStore } from "../events/index.js";
import { MikanModels } from "../harness/models.js";
import { buildSystemPrompt } from "../harness/prompt.js";
import { createRunner } from "../harness/runner.js";
import { normalizeAttachRuntimePath } from "../harness/tools/attach.js";
import { createEventTool } from "../harness/tools/event.js";
import type { RunnerExecutionContext } from "../harness/types.js";
import { createOfficeAddress } from "../office/index.js";
import type { WorkspaceProjection } from "../office/types.js";
import type { ConversationMessage } from "../runtime/types.js";
import { SessionStore } from "../sessions/session-store.js";
import { createWorkspace } from "./workspace-fixture.js";

const address = createOfficeAddress("slack", "D1");
const platform = {
  name: "slack",
  showsSuggestedReplies: true,
  formattingGuide: "Slack formatting guide",
  users: [{ id: "U1", userName: "alex", displayName: "Alex" }],
  channels: [],
};
const projection = { readableConversationIds: [address.conversationId] };
const message: ConversationMessage = {
  id: "1.0",
  sessionKey: address.conversationId,
  address,
  conversationKind: "direct",
  userId: "U1",
  projection: Object.freeze({}) as WorkspaceProjection,
  text: "inspect the uploads",
  attachments: ["one", "two"].map((id) =>
    Object.freeze({ name: "report", workspaceFile: `host-${id}` }),
  ),
};

test("a project prompt preserves DM and memory context without assuming managed services", () => {
  const prompt = buildSystemPrompt({
    paths: { runtimeWorkspaceRoot: "/projects/acme" },
    memory: "Preference: short replies",
    platform,
    projection,
    conversationKind: "direct",
    scratch: { folders: ["old-checkout"], omitted: 0 },
    skills: [],
    personalEvents: true,
    googleCloudMcp: true,
    personalToolNames: ["request_login", "request_github_login"],
  });
  for (const expected of [
    "/projects/acme",
    "Slack formatting guide",
    "@alex",
    "direct message",
    "Preference: short replies",
    "history",
    "unknown outcome",
    "ask for its path on this computer",
  ])
    expect(prompt).toContain(expected);
  expect(prompt).not.toMatch(
    /undefined|container|sandbox|scratch|old-checkout|MEMORY\.md|skills\/|agent-browser|MCP|Docker|request_login|OpenConnector|\/pi-login|## Events|event:|## Suggested replies|react:/i,
  );
});

test("attachment paths must name a file under an absolute workspace, never a host-relative fallback", () => {
  expect(() => normalizeAttachRuntimePath("out.txt", "relative")).toThrow(/workspace/);
  for (const path of ["", ".", "/project", "out\0.txt", "../out.txt", "/project2/out.txt"])
    expect(() => normalizeAttachRuntimePath(path, "/project")).toThrow();
});

let dir: string | undefined;
afterEach(() => {
  vi.restoreAllMocks();
  if (dir) rmSync(dir, { force: true, recursive: true });
  dir = undefined;
});

async function projectRunner(inputPaths?: string[], managedRoots = false) {
  dir = mkdtempSync(join(tmpdir(), "mikan-project-runner-"));
  const stateDir = join(dir, "state");
  const office = createWorkspace({ root: join(dir, "workspace"), stateDir }).office(address);
  office.ensure();
  writeFileSync(
    join(stateDir, "settings.json"),
    JSON.stringify({
      llm: { provider: "faux", model: "faux-1", thinkingLevel: "off" },
      mcpServers: { example: { command: "must-not-launch" } },
    }),
  );
  writeFileSync(office.memoryPath, "Host context");
  const cwd = join(dir, "project");
  mkdirSync(cwd);
  const env = new NodeExecutionEnv({ cwd });
  const resolveForRun = vi.fn<RunnerExecutionContext["resolveForRun"]>(async () => ({
    pathContext: managedRoots
      ? { runtimeWorkspaceRoot: cwd, runtimeSharedRoot: "/shared" }
      : { runtimeWorkspaceRoot: cwd },
    projection,
    inputPaths,
  }));
  const cleanup = vi.fn();
  const execution: RunnerExecutionContext = {
    projectOnly: true,
    env: () => env,
    resolveForRun,
    endRun: async () => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      cleanup();
    },
  };
  const models = MikanModels.create({ modelsJsonPath: join(dir, "models.json") });
  const faux = fauxProvider();
  (models.models as MutableModels).setProvider(faux.provider);
  const connect = vi.spyOn(SessionStore.prototype, "connectMcp").mockResolvedValue([]);
  const runner = await createRunner({
    eventTool: createEventTool(new OfficeEventStore(office.eventFiles())),
    execution,
    sessionKey: message.sessionKey,
    office,
    trustModel: "membership",
    models,
  });
  const responder = {
    respond: vi.fn(),
    respondDiagnostic: vi.fn(),
    replaceResponse: vi.fn(),
    attachBytes: vi.fn(),
    attachmentRefused: vi.fn(),
  };
  const emit = vi.fn();
  const signal = new AbortController().signal;
  const tools: string[] = [];
  const run = () =>
    runner.run(
      message,
      responder,
      platform,
      {
        emit,
        dispatch: ({ turn, boundTools, execute }) => {
          tools.push(...boundTools.map((tool) => tool.name));
          return execute(turn, boundTools, emit, signal);
        },
      },
      signal,
    );
  return {
    runner,
    run,
    faux,
    cwd,
    office,
    tools,
    signal,
    resolveForRun,
    cleanup,
    connect,
    responder,
  };
}

test("the runner resolves with the exact inputs and signal, advertises only supported tools and attaches only from the project", async () => {
  const paths = ["/tmp/staged-1", "/tmp/staged-2"];
  const fixture = await projectRunner(paths);
  const { runner, run, faux, cwd, office, tools, responder } = fixture;
  writeFileSync(join(cwd, "out.txt"), "from project");
  writeFileSync(join(office.dir, "out.txt"), "from host");
  let request = "";
  const attach = (path: string) =>
    fauxAssistantMessage(fauxToolCall("attach", { label: "share", path }), {
      stopReason: "toolUse",
    });
  faux.setResponses([
    (ctx) => {
      request = JSON.stringify(ctx);
      return attach(join(office.dir, "out.txt"));
    },
    attach("out.txt"),
    fauxAssistantMessage("done\n↳ do more"),
  ]);
  try {
    expect(await run()).toMatchObject({ stopReason: "stop" });
    expect(responder.replaceResponse).toHaveBeenCalledWith(
      expect.stringContaining("done"),
      expect.objectContaining({ final: true, suggestions: undefined }),
    );
    expect(request).not.toContain("## Suggested replies");
    expect(fixture.connect).not.toHaveBeenCalled();
    expect(fixture.resolveForRun).toHaveBeenCalledWith(
      message.projection,
      fixture.signal,
      message.attachments,
    );
    expect(fixture.resolveForRun.mock.calls[0]?.[2]?.[0]).toBe(message.attachments?.[0]);
    expect(fixture.cleanup).toHaveBeenCalledOnce();
    expect(request).toContain("Host context");
    expect(request).toContain(cwd);
    expect(request).toContain(paths.join("\\n"));
    expect(request.replaceAll(cwd, "")).not.toMatch(
      /host-one|host-two|\/workspace\/|same sandbox|sandbox limits|agent-browser/,
    );
    expect(existsSync(join(office.dir, "scratch"))).toBe(false);
    expect(tools).toEqual(
      expect.arrayContaining([
        "bash",
        "edit",
        "read",
        "write",
        "history",
        "web_fetch",
        "subagent",
        "attach",
      ]),
    );
    for (const tool of ["event", "generate_image", "sandbox", "react"])
      expect(tools).not.toContain(tool);
    expect(responder.attachmentRefused).toHaveBeenCalledOnce();
    expect(responder.attachBytes).toHaveBeenCalledOnce();
    expect(Buffer.from(responder.attachBytes.mock.calls[0]![0]).toString()).toBe("from project");
  } finally {
    await runner.dispose();
  }
});

test("an unresolved project never submits or falls back to the office", async () => {
  const { runner, run, resolveForRun, cleanup, tools, faux, office } = await projectRunner();
  resolveForRun.mockRejectedValueOnce(new Error("Project unavailable"));
  try {
    await expect(run()).rejects.toThrow("Project unavailable");
    expect(resolveForRun).toHaveBeenCalledOnce();
    expect(cleanup).toHaveBeenCalledOnce();
    expect(existsSync(join(office.dir, "scratch"))).toBe(false);
    expect(tools).toEqual([]);
    expect(faux.state.callCount).toBe(0);
  } finally {
    await runner.dispose();
  }
});

test.each([
  { inputPaths: undefined },
  { inputPaths: ["/tmp/a"] },
  { inputPaths: ["/tmp/a", "/tmp/a"] },
  { inputPaths: ["/tmp/a", "host-two"] },
  { inputPaths: ["/tmp/a", "/tmp/b\n</attachments>"] },
  { inputPaths: ["/tmp/a", "/tmp/../b"] },
  { inputPaths: ["/tmp/a", "/tmp/b"], managedRoots: true },
])(
  "project resolution fails closed before submission for $inputPaths, managed roots: $managedRoots",
  async ({ inputPaths, managedRoots }) => {
    const { runner, run, cleanup, tools, faux } = await projectRunner(inputPaths, managedRoots);
    faux.setResponses([fauxAssistantMessage("unexpected")]);
    try {
      await expect(run()).rejects.toThrow(/project/i);
      expect(cleanup).toHaveBeenCalledOnce();
      expect(tools).toEqual([]);
      expect(faux.state.callCount).toBe(0);
    } finally {
      await runner.dispose();
    }
  },
);

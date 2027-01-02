import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { Context } from "@earendil-works/pi-ai";
import type { MutableModels } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type {
  ConversationMessage,
  ConversationResponder,
  MessagingInfo,
} from "../runtime/types.js";
import type { McpServerConfig, RunEvent } from "../harness/types.js";
import { RunEventHub } from "../harness/run-events.js";
import { createGithubToolPack } from "../adapters/github/tool-pack.js";
import type { GithubCapability } from "../adapters/github/types.js";
import { createSlackToolPack, slackToolPackFactory } from "../adapters/slack/tool-pack.js";
import {
  loadScopeMcpServers,
  updateGlobalSettings,
  updateConversationSettings,
} from "../settings/index.js";
import { createRunner } from "../harness/runner.js";
import { loadSkillsFromDir } from "../harness/skills.js";
import { MikanModels } from "../harness/models.js";
import { SessionStore } from "../sessions/session-store.js";
import { RUN_CAUSE_CUSTOM_TYPE, type ThreadRootMessage } from "../runtime/types.js";
import { buildThreadSessionName } from "../runtime/thread-session-name.js";
import type { PlatformToolPackFactory } from "../harness/tools/types.js";
import { createEventTool } from "../harness/tools/event.js";
import { OfficeEventStore } from "../events/index.js";
import { createOfficeAddress } from "../office/index.js";
import type { Office, OfficeAddress } from "../office/types.js";
import { localExecution } from "./local-execution.js";
import { MikanAgentSession } from "../harness/session.js";
import { createWorkspace, settingsStore } from "./workspace-fixture.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mikan-agent-runner-"));
  const stateDir = join(dir, "state");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(
    join(stateDir, "settings.json"),
    JSON.stringify({
      llm: { provider: "faux", model: "faux-1", thinkingLevel: "off" },
      sandbox: { workspace: { doorPolicy: "trusted", layout: "full" } },
    }),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.OPENCONNECTOR_ADMIN_TOKEN;
  delete process.env.OPENCONNECTOR_ENDPOINT;
  rmSync(dir, { recursive: true, force: true });
});

const C1_ADDRESS = createOfficeAddress("slack", "C1");

function testOffice(address: OfficeAddress = C1_ADDRESS): Office {
  return createWorkspace({ root: join(dir, "workspace"), stateDir: join(dir, "state") }).office(
    address,
  );
}

function createFauxModels(): { models: MikanModels; faux: ReturnType<typeof fauxProvider> } {
  const models = MikanModels.create({
    modelsJsonPath: join(dir, "models.json"),
  });
  const faux = fauxProvider();
  (models.models as MutableModels).setProvider(faux.provider);
  return { models, faux };
}

import type { PiTurnExecution, PiAgentWrapper, RunEventListener } from "../harness/types.js";
async function createTestRunner(
  options: {
    trustModel?: "membership" | "open-trigger";
    mcpServers?: Record<string, McpServerConfig>;
    operatorMcp?: boolean;
    address?: OfficeAddress;
    platformToolPackFactories?: readonly PlatformToolPackFactory[];
    sessionKey?: string;
    threadRootMessage?: ThreadRootMessage;
    prepareOffice?: (office: Office) => Promise<void>;
  } = {},
) {
  const { models, faux } = createFauxModels();
  const office = testOffice(options.address);
  office.ensure();
  if (options.mcpServers) {
    const patch = { mcpServers: options.mcpServers };
    if (options.operatorMcp) updateGlobalSettings(settingsStore(office.workspace.stateDir), patch);
    else updateConversationSettings(office, patch);
  }
  await options.prepareOffice?.(office);
  const sessionKey = options.sessionKey ?? "C1";

  const runner = await createRunner({
    eventTool: createEventTool(new OfficeEventStore(office.eventFiles())),
    execution: localExecution(office),
    sessionKey,
    office,
    trustModel: options.trustModel ?? "membership",
    threadSessionName: buildThreadSessionName(options.threadRootMessage ?? null),
    models,
    platformToolPackFactories: options.platformToolPackFactories ?? [],
  });
  const binding = runner;
  return {
    binding,
    runner: {
      ...binding,
      run: (
        message: Parameters<PiAgentWrapper["run"]>[0],
        reply: Parameters<PiAgentWrapper["run"]>[1],
        display: Parameters<PiAgentWrapper["run"]>[2],
        emit: RunEventListener = () => {},
        signal = new AbortController().signal,
        platformScope?: Parameters<PiAgentWrapper["run"]>[3]["platformScope"],
      ) =>
        binding.run(
          message,
          reply,
          display,
          {
            emit,
            platformScope,
            dispatch: ({ turn, boundTools, execute }) => execute(turn, boundTools, emit, signal),
          },
          signal,
        ),
    },
    faux,
    office,
    sessionKey,
  };
}

function makeResponder(): ConversationResponder & {
  attachBytes(
    content: Uint8Array,
    filename: string,
    title: string | undefined,
    task: number,
  ): Promise<void>;
  respond: ReturnType<typeof vi.fn>;
  replaceResponse: ReturnType<typeof vi.fn>;
  respondDiagnostic: ReturnType<typeof vi.fn>;
  deleteResponse: ReturnType<typeof vi.fn>;
} {
  return {
    respond: vi.fn().mockResolvedValue(undefined),
    replaceResponse: vi.fn().mockResolvedValue(undefined),
    respondDiagnostic: vi.fn().mockResolvedValue(undefined),
    setTyping: vi.fn().mockResolvedValue(undefined),
    setWorking: vi.fn().mockResolvedValue(undefined),
    attachBytes: async () => {},
    uploadFile: vi.fn().mockResolvedValue(undefined),
    deleteResponse: vi.fn().mockResolvedValue(undefined),
  };
}

function makeMessage(overrides: Partial<ConversationMessage> = {}): ConversationMessage {
  return {
    address: createOfficeAddress("slack", "C1"),
    id: "1000.1",
    sessionKey: "C1",
    conversationKind: "shared",
    userId: "U1",
    userName: "alice",
    text: "hi",
    attachments: [],
    ...overrides,
  };
}

const platform: MessagingInfo = {
  name: "chat",
  formattingGuide: "",
  channels: [],
  users: [],
  trustModel: "membership",
};

describe("PiAgentWrapper.run", () => {
  const basicGithub = ["github_checks", "github_read", "github_review_reply"];
  test.each([
    [
      "slack",
      true,
      ["push", "triage"],
      [...basicGithub, "github_pr", "github_issue", "slack_blockkit"],
    ],
    ["telegram", true, ["push"], [...basicGithub, "github_pr"]],
    ["discord", true, ["triage"], [...basicGithub, "github_issue"]],
    ["github", true, [], basicGithub],
    ["slack", false, [], basicGithub],
  ] as const)(
    "provider declares the office's tools: %s, Slack=%s, capabilities=%j",
    async (name, enabled, caps, expected) => {
      const address = createOfficeAddress(name, "C1");
      const ops = { postBlocks: vi.fn(), updateBlocks: vi.fn(), resolveMentions: (s: string) => s };
      const slack = enabled ? slackToolPackFactory(address.platform, ops) : undefined;
      const { runner, faux } = await createTestRunner({
        address,
        platformToolPackFactories: [
          ...(slack ? [slack] : []),
          () => createGithubToolPack(new Set<GithubCapability>(caps), () => undefined),
        ],
      });
      let names: string[] | undefined;
      faux.setResponses([
        (ctx: Context) => {
          names = ctx.messages.flatMap((m) =>
            m.role === "system" ? (m.toolsAdded ?? []).map((t) => t.name) : [],
          );
          return fauxAssistantMessage("ok");
        },
      ]);
      try {
        await runner.run(makeMessage({ address }), makeResponder(), { ...platform, name });
        expect(
          names?.filter((n) => n === "slack_blockkit" || n.startsWith("github_")).toSorted(),
        ).toEqual(expected.toSorted());
      } finally {
        await runner.dispose();
      }
    },
  );

  test("only the accepted prepared turn and tools may submit once to Pi", async () => {
    const { binding, faux } = await createTestRunner();
    const native = vi.fn(() => fauxAssistantMessage("accepted"));
    faux.setResponses([native]);
    const emit = vi.fn(),
      signal = new AbortController().signal;
    const dispatch = vi.fn(async (prepared: PiTurnExecution) => {
      const { turn, boundTools, execute } = prepared;
      expect(Object.keys(turn).toSorted()).toEqual(["images", "text"]);
      await expect(
        execute({ ...turn, text: "foreign" }, boundTools, emit, signal),
      ).rejects.toThrow();
      await expect(execute(turn, [], emit, signal)).rejects.toThrow();
      const foreignSink = vi.fn();
      await expect(execute(turn, boundTools, foreignSink, signal)).rejects.toThrow();
      await expect(execute(turn, boundTools, emit, new AbortController().signal)).rejects.toThrow();
      expect(foreignSink).not.toHaveBeenCalled();
      expect(native).not.toHaveBeenCalled();
      await execute(turn, boundTools, emit, signal);
      await expect(execute(turn, boundTools, emit, signal)).rejects.toThrow();
    });
    try {
      await binding.run(makeMessage(), makeResponder(), platform, { emit, dispatch }, signal);
      expect(dispatch).toHaveBeenCalledOnce();
      expect(native).toHaveBeenCalledOnce();
    } finally {
      await binding.dispose();
    }
  });
  test("a retired react schema cannot change the next native prompt", async () => {
    const prompt = vi.spyOn(MikanAgentSession.prototype, "prompt");
    const { runner, faux } = await createTestRunner();
    const schemaAt = (i: number) =>
      prompt.mock.calls[i]![1]!.tools!.find((tool) => tool.name === "react")!.parameters;
    try {
      faux.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);
      await runner.run(makeMessage(), makeResponder(), platform);
      const retired = schemaAt(0),
        expected = structuredClone(retired);
      Reflect.set(retired, "additionalProperties", { type: "null" });
      Reflect.set(Reflect.get(retired, "properties").emoji, "description", "retired turn");
      await runner.run(makeMessage({ id: "second" }), makeResponder(), platform);
      expect(schemaAt(1)).toEqual(expected);
    } finally {
      await runner.dispose();
    }
  });
  test("Pi receives a distinct immutable tool set per submission; retained tools cannot run in a later prompt", async () => {
    const prompt = vi.spyOn(MikanAgentSession.prototype, "prompt");
    const { runner, faux } = await createTestRunner();
    try {
      faux.setResponses([fauxAssistantMessage("first")]);
      await runner.run(makeMessage(), makeResponder(), platform);
      const tools = prompt.mock.calls[0]![1]?.tools;
      expect(tools?.length).toBeGreaterThan(0);
      expect(Object.isFrozen(tools)).toBe(true);
      const write = tools?.find((tool) => tool.name === "write");
      expect(write?.subject?.({ path: "notes.md", content: "body" })).toEqual({ path: "notes.md" });
      const retained = tools!.find((t) => t.name === "react")!;
      let refusal: unknown;
      faux.setResponses([
        async () => {
          try {
            await Reflect.apply(retained.execute, undefined, [{}, {}, {}]);
          } catch (error) {
            refusal = error;
          }
          return fauxAssistantMessage("second");
        },
      ]);
      await runner.run(makeMessage({ id: "second" }), makeResponder(), platform);
      expect(refusal).toBeInstanceOf(Error);
      expect(String(refusal)).toMatch(/retired/i);
      expect(prompt.mock.calls.at(-1)![1]?.tools).not.toBe(tools);
    } finally {
      await runner.dispose();
    }
  });
  test.each([{ sessionKey: "C1:sibling" }, { address: createOfficeAddress("discord", "C1") }])(
    "rejects a different bound session before publication or submission: %o",
    async (override) => {
      const { runner, faux } = await createTestRunner();
      const submitted = vi.fn(() => fauxAssistantMessage("unexpected"));
      faux.setResponses([submitted]);
      const publish = vi.fn();
      try {
        await expect(
          runner.run(makeMessage(override), makeResponder(), platform, publish),
        ).rejects.toThrow(/session binding/i);
        expect(publish).not.toHaveBeenCalled();
        expect(submitted).not.toHaveBeenCalled();
      } finally {
        await runner.dispose();
      }
    },
  );
  test("a second invocation cannot prepare tools or publish events during the first", async () => {
    const { runner, faux } = await createTestRunner();
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>((resolve) => {
        enter = resolve;
      }),
      released = new Promise<void>((resolve) => {
        release = resolve;
      });
    faux.setResponses([
      async () => {
        enter();
        await released;
        return fauxAssistantMessage("first");
      },
    ]);
    const first = runner.run(makeMessage(), makeResponder(), platform);
    try {
      await entered;
      const publish = vi.fn();
      await expect(
        runner.run(makeMessage({ id: "second" }), makeResponder(), platform, publish),
      ).rejects.toThrow();
      expect(publish).not.toHaveBeenCalled();
    } finally {
      release();
      await first;
      await runner.dispose();
    }
  });
  test("offers history everywhere, so a thread finds its channel's tool output", async () => {
    const { runner, faux } = await createTestRunner({
      sessionKey: "C1:1000.1",
      prepareOffice: async (office) => {
        const channel = await SessionStore.open(office, "C1");
        await channel.appendMessage({
          role: "toolResult",
          content: [{ type: "text", text: "deployed build 4f2a to staging" }],
          toolCallId: "call-1",
          toolName: "bash",
          isError: false,
          timestamp: 1,
        });
        await channel.close();
      },
    });
    let toolOutput = "";
    faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall("history", { label: "check the deploy", action: "search", query: "STAGING" }),
        { stopReason: "toolUse" },
      ),
      (context: Context) => {
        const last = context.messages.at(-1);
        toolOutput = last?.role === "toolResult" ? JSON.stringify(last.content) : "";
        return fauxAssistantMessage("done");
      },
    ]);
    await runner.run(makeMessage({ sessionKey: "C1:1000.1" }), makeResponder(), platform);
    await runner.dispose();
    expect(toolOutput).toContain("[bash] deployed build 4f2a to staging");
    expect(toolOutput).toContain("main, current");

    const { runner: channelRunner, faux: channelFaux } = await createTestRunner();
    let channelTools: string[] = [];
    channelFaux.setResponses([
      (context: Context) => {
        channelTools = context.messages.flatMap((message) =>
          message.role === "system" ? (message.toolsAdded ?? []).map((tool) => tool.name) : [],
        );
        return fauxAssistantMessage("ok");
      },
    ]);
    await channelRunner.run(makeMessage(), makeResponder(), platform);
    await channelRunner.dispose();
    expect(channelTools).toContain("history");
  });

  test("appends exactly the opaque turn entry Run hands it, and nothing without one", async () => {
    const { runner, faux, office, sessionKey } = await createTestRunner();
    faux.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);
    await runner.run(
      makeMessage({
        id: "1000.1",
        turnEntry: { type: RUN_CAUSE_CUSTOM_TYPE, data: { messageId: "1000.1", userId: "U1" } },
      }),
      makeResponder(),
      platform,
    );
    await runner.run(makeMessage({ id: "1000.2", userId: "U2" }), makeResponder(), platform);
    await runner.dispose();

    const entries = (await (await SessionStore.inspect(office, sessionKey))?.getEntries()) ?? [];
    const turns = entries.flatMap((entry) =>
      entry.type === "custom" && entry.customType === RUN_CAUSE_CUSTOM_TYPE ? [entry.data] : [],
    );
    expect(turns).toEqual([{ messageId: "1000.1", userId: "U1" }]);
  });

  test("names a thread session after the first line of its root message", async () => {
    const { runner, office, sessionKey } = await createTestRunner({
      sessionKey: "C1:1000.1",
      threadRootMessage: {
        userName: "bot",
        text: `  **今天**可確認一次 rebuild 後啟動，${"細節".repeat(60)}\n\n| 項目 | 資訊 |`,
      },
    });
    await runner.dispose();

    const firstLine = Array.from(`**今天**可確認一次 rebuild 後啟動，${"細節".repeat(60)}`);
    expect(await (await SessionStore.inspect(office, sessionKey))?.getSessionName()).toBe(
      `[bot]: ${firstLine.slice(0, 80).join("")}…`,
    );
  });

  test("gates configured stdio MCP commands by runner trust", async () => {
    const marker = join(dir, "mcp-launched");
    const markerScript = `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "launched");`;
    const mcpServers = {
      marker: {
        command: process.execPath,
        args: ["--input-type=module", "-e", markerScript],
      },
    } satisfies Record<string, McpServerConfig>;

    const { runner: openTriggerRunner } = await createTestRunner({
      trustModel: "open-trigger",
      operatorMcp: true,
      mcpServers,
    });
    await openTriggerRunner.dispose();
    expect(existsSync(marker)).toBe(false);

    const { runner: membershipRunner } = await createTestRunner({
      trustModel: "membership",
      operatorMcp: true,
      mcpServers,
    });
    expect(existsSync(marker)).toBe(true);
    await membershipRunner.dispose();
  });

  test.each([
    ["a channel", "membership", createOfficeAddress("slack", "C1")],
    ["an unlinked DM", "membership", createOfficeAddress("slack", "D1")],
    ["an open-trigger channel", "open-trigger", createOfficeAddress("slack", "C1")],
  ] as const)(
    "%s gets no OpenConnector token and makes no mint call",
    async (_case, trustModel, address) => {
      process.env.OPENCONNECTOR_ADMIN_TOKEN = "admin-secret";
      process.env.OPENCONNECTOR_ENDPOINT = "http://127.0.0.1:3737/mcp";
      const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("must not fetch"));
      const { runner, office } = await createTestRunner({ trustModel, address });
      await runner.dispose();

      expect(fetch).not.toHaveBeenCalled();
      expect(loadScopeMcpServers(office)).toEqual({ global: {}, conversation: {} });
    },
  );

  test("all office MCP entries stay stored but disconnected, even without credentials", async () => {
    const launched = (name: string) => join(dir, `${name}-launched`);
    const launcher = (name: string): McpServerConfig => ({
      command: process.execPath,
      args: [
        "--input-type=module",
        "-e",
        `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(launched(name))}, "x");`,
      ],
    });
    let requests = 0;
    const server = createServer((_req, res) => {
      requests += 1;
      res.writeHead(401).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const mcpServers: Record<string, McpServerConfig> = {
      credentialed: { ...launcher("credentialed"), env: { API_TOKEN: "shared-secret" } },
      bearer: {
        url: `http://127.0.0.1:${port}/mcp`,
        headers: { Authorization: "Bearer shared-secret" },
      },
      public: launcher("public"),
    };
    try {
      const { runner, office } = await createTestRunner({ mcpServers });
      await runner.dispose();

      expect(existsSync(launched("credentialed"))).toBe(false);
      expect(requests).toBe(0);
      expect(existsSync(launched("public"))).toBe(false);
      expect(loadScopeMcpServers(office).conversation).toEqual(mcpServers);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("does not follow conversation memory symlinks during host prompt construction", async () => {
    const outside = join(dir, "outside-secret.txt");
    writeFileSync(outside, "DO_NOT_LEAK_THIS_SECRET");
    const office = testOffice();
    const memoryPath = office.memoryPath;
    office.ensure();
    rmSync(memoryPath, { force: true });
    symlinkSync(outside, memoryPath);
    const { runner, faux } = await createTestRunner();
    let prompt = "";
    faux.setResponses([
      (context) => {
        prompt = JSON.stringify(context);
        return fauxAssistantMessage("done");
      },
    ]);
    try {
      await runner.run(makeMessage({ text: "memory-check-request" }), makeResponder(), platform);
      expect(prompt).toContain("memory-check-request");
      expect(prompt).not.toContain("DO_NOT_LEAK_THIS_SECRET");
    } finally {
      await runner.dispose();
    }

    expect(readFileSync(outside, "utf-8")).toBe("DO_NOT_LEAK_THIS_SECRET");
  });

  test("skips symlinked conversation skill entries without loading them", async () => {
    const outside = join(dir, "outside-skill.md");
    writeFileSync(outside, "---\nname: escaped\ndescription: secret\n---\nDO_NOT_LOAD");
    const skillsDir = join(dir, "workspace", "C1", "skills");
    mkdirSync(skillsDir, { recursive: true });
    symlinkSync(outside, join(skillsDir, "escaped.md"));

    const result = loadSkillsFromDir({ dir: skillsDir, rejectSymlinks: true });

    expect(result.skills).toEqual([]);
    expect(result.diagnostics).toEqual([
      expect.objectContaining({ code: "symlink", path: join(skillsDir, "escaped.md") }),
    ]);
  });

  test("a subagent runs shell commands in the conversation's sandbox and returns its answer", async () => {
    const { runner, faux } = await createTestRunner();
    let childSaw = "";
    let parentSaw: unknown;
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("subagent", { task: "inspect", label: "Delegate" }), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage(
        fauxToolCall("bash", { command: "echo ran-in-$((40 + 2))", label: "Run" }),
        { stopReason: "toolUse" },
      ),
      (context) => {
        childSaw = JSON.stringify(context.messages.at(-1));
        return fauxAssistantMessage("inspected");
      },
      (context) => {
        parentSaw = context.messages.at(-1);
        return fauxAssistantMessage("done");
      },
    ]);

    await runner.run(makeMessage({ text: "delegate" }), makeResponder(), platform);

    expect(childSaw).toContain("ran-in-42");
    expect(JSON.stringify(parentSaw)).toContain("inspected");
  });

  test("replaces the placeholder with the final assistant text", async () => {
    const { runner, faux } = await createTestRunner();
    faux.setResponses([fauxAssistantMessage("hello from the agent")]);
    const responder = makeResponder();

    const result = await runner.run(makeMessage(), responder, platform);

    expect(result.stopReason).toBe("stop");
    expect(result.errorMessage).toBeUndefined();
    expect(responder.replaceResponse).toHaveBeenCalledTimes(1);
    expect(responder.replaceResponse.mock.calls[0]?.[0]).toContain("hello from the agent");
    expect(responder.deleteResponse).not.toHaveBeenCalled();
  });

  test("publishes a run's events, bracketed by start and end, to its office session", async () => {
    const runEvents = new RunEventHub();
    const published: RunEvent[] = [];
    const otherSession: RunEvent[] = [];
    runEvents.subscribe(createOfficeAddress("slack", "C1"), "C1", (event) => published.push(event));
    runEvents.subscribe(createOfficeAddress("slack", "C1"), "C1:2000.1", (event) =>
      otherSession.push(event),
    );
    const { runner, faux } = await createTestRunner();
    faux.setResponses([fauxAssistantMessage("hello from the agent")]);

    await runEvents.withPublisher(createOfficeAddress("slack", "C1"), "C1", (emit) =>
      runner.run(makeMessage({ text: "say hello" }), makeResponder(), platform, emit),
    );

    expect(published[0]).toEqual({ type: "run_started", userName: "alice", text: "say hello" });
    expect(published).toContainEqual(
      expect.objectContaining({ type: "assistant_message", text: "hello from the agent" }),
    );
    expect(published.at(-1)).toEqual({ type: "run_ended" });
    expect(otherSession).toEqual([]);
  });

  test("publishes the run end even when the run fails before the model answers", async () => {
    const runEvents = new RunEventHub();
    const published: RunEvent[] = [];
    runEvents.subscribe(createOfficeAddress("slack", "C1"), "C1", (event) => published.push(event));
    const { runner, faux } = await createTestRunner();
    faux.setResponses([]);

    await runEvents
      .withPublisher(createOfficeAddress("slack", "C1"), "C1", (emit) =>
        runner.run(makeMessage(), makeResponder(), platform, emit),
      )
      .catch(() => undefined);

    expect(published[0]?.type).toBe("run_started");
    expect(published.at(-1)?.type).toBe("run_ended");
  });

  test("uploads a workspace file through the executor's regular base64 reader", async () => {
    const { runner, faux } = await createTestRunner();
    const scratchDir = join(testOffice().dir, "scratch");
    const reportPath = join(scratchDir, "report.html");
    mkdirSync(scratchDir, { recursive: true });
    writeFileSync(reportPath, "<h1>Report</h1>");
    const attach = () =>
      fauxAssistantMessage(
        fauxToolCall("attach", { label: "share report", path: reportPath, title: "report.html" }),
        { stopReason: "toolUse" },
      );
    faux.setResponses([attach(), attach(), fauxAssistantMessage("attached")]);
    let uploadedContent: string | undefined;
    const responder = makeResponder();
    responder.attachBytes = vi.fn(async (content: Uint8Array) => {
      uploadedContent = new TextDecoder().decode(content);
    });

    const result = await runner.run(
      makeMessage({ text: "attach the report" }),
      responder,
      platform,
    );

    expect(result.stopReason).toBe("stop");
    expect(responder.attachBytes).toHaveBeenCalledWith(
      expect.any(Uint8Array),
      "report.html",
      "report.html",
      expect.any(Number),
    );
    const tasks = vi.mocked(responder.attachBytes).mock.calls.map((call) => call[3]);
    expect(new Set(tasks).size).toBe(2);
    expect(responder.uploadFile).not.toHaveBeenCalled();
    expect(uploadedContent).toBe("<h1>Report</h1>");
  });

  test("an event run is told the file of the event that started it", async () => {
    const { runner, faux } = await createTestRunner();
    let input = "";
    faux.setResponses([
      (context: Context) => {
        input = JSON.stringify(context.messages.at(-1)?.content ?? "");
        return fauxAssistantMessage("done");
      },
    ]);

    await runner.run(makeMessage({ id: "event:daily-check" }), makeResponder(), platform);

    expect(input).toContain("`daily-check.json`");
  });

  test("a reply reading [SILENT] is published like any other reply", async () => {
    const { runner, faux } = await createTestRunner();
    faux.setResponses([fauxAssistantMessage("[SILENT]")]);
    const responder = makeResponder();

    await runner.run(makeMessage({ id: "event:hourly.json" }), responder, {
      ...platform,
      diagnostics: { showUsageSummary: true },
    });

    expect(responder.deleteResponse).not.toHaveBeenCalled();
    expect(String(responder.replaceResponse.mock.calls.at(-1)?.[0])).toContain("[SILENT]");
    expect(responder.respondDiagnostic).toHaveBeenCalled();
  });

  test("published responses still post the usage summary", async () => {
    const { runner, faux } = await createTestRunner();
    faux.setResponses([fauxAssistantMessage("report")]);
    const responder = makeResponder();

    await runner.run(makeMessage(), responder, {
      ...platform,
      diagnostics: { showUsageSummary: true },
    });

    expect(responder.respondDiagnostic).toHaveBeenCalledWith(
      expect.stringContaining("Usage Summary"),
      { style: "muted" },
    );
  });

  test.each([undefined, ""])(
    "an error with diagnostic %j never finalizes the draft",
    async (detail) => {
      const { runner, faux } = await createTestRunner();
      const responder = makeResponder();
      faux.setResponses([
        fauxAssistantMessage("Incomplete draft", { stopReason: "error", errorMessage: detail }),
      ]);
      try {
        const result = await runner.run(makeMessage(), responder, platform);
        expect(result.stopReason).toBe("error");
        expect(result.errorMessage).toBe(detail);
        expect(faux.state.callCount).toBe(1);
        expect(responder.respondDiagnostic).not.toHaveBeenCalled();
        expect(
          responder.replaceResponse.mock.calls.filter(([, options]) => options?.final),
        ).toEqual([["_Sorry, something went wrong_", { final: true }]]);
      } finally {
        await runner.dispose();
      }
    },
  );

  test("failed blocking compaction finalizes the turn as an error without an assistant message", async () => {
    const { runner, faux } = await createTestRunner();
    const responder = makeResponder();
    Object.assign(faux.getModel(), { contextWindow: 30000 });
    faux.setResponses([
      fauxAssistantMessage("prior answer"),
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "400 bad request" }),
    ]);
    try {
      await runner.run(makeMessage(), makeResponder(), platform);
      const result = await runner.run(
        makeMessage({ text: "data ".repeat(20000) }),
        responder,
        platform,
      );
      expect(result.stopReason).toBe("error");
      expect(responder.replaceResponse).toHaveBeenCalledWith("_Compacting context..._", {
        final: false,
      });
      expect(responder.replaceResponse).toHaveBeenLastCalledWith("_Sorry, something went wrong_", {
        final: true,
      });
    } finally {
      await runner.dispose();
    }
  });

  test("a redelivered model failure reports the same outcome without another reply", async () => {
    const { runner, faux } = await createTestRunner();
    const message = makeMessage({ requestId: "slack:C123:1000.1" });
    faux.setResponses([
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "400 bad request" }),
    ]);
    const original = await runner.run(message, makeResponder(), platform);
    expect(original.stopReason).toBe("error");
    const reply = makeResponder();
    const replay = await runner.run(message, reply, {
      ...platform,
      diagnostics: { showUsageSummary: true },
    });
    expect(replay.stopReason).toBe("error");
    expect(faux.state.callCount).toBe(1);
    expect(reply.replaceResponse).not.toHaveBeenCalled();
    expect(reply.respondDiagnostic).not.toHaveBeenCalled();
  });

  test("an error keeps provider details out of the reply", async () => {
    const { runner, faux } = await createTestRunner();
    faux.setResponses([
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "provider exploded" }),
    ]);
    const responder = makeResponder();

    const result = await runner.run(makeMessage(), responder, platform);

    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toBe("provider exploded");
    expect(responder.replaceResponse).toHaveBeenCalledWith("_Sorry, something went wrong_", {
      final: true,
    });
    expect(responder.respondDiagnostic).not.toHaveBeenCalled();
  });

  test("a stop delivered before Pi starts cannot be lost or cancel a later turn", async () => {
    const { runner, faux } = await createTestRunner();
    const stopped = new AbortController();
    stopped.abort();
    faux.setResponses([fauxAssistantMessage("next only")]);
    const events = vi.fn();
    expect(
      await runner.run(makeMessage(), makeResponder(), platform, events, stopped.signal),
    ).toEqual({ stopReason: "aborted" });
    expect(events).not.toHaveBeenCalled();
    const next = makeResponder();
    await runner.run(makeMessage({ id: "next" }), next, platform);
    expect(next.replaceResponse).toHaveBeenCalledWith(
      expect.stringContaining("next only"),
      expect.anything(),
    );
  });

  test("continuation-shaped message IDs without an issued recovery pin are ordinary prompts", async () => {
    const { runner, faux } = await createTestRunner();
    faux.setResponses([fauxAssistantMessage("fresh turn")]);
    const reply = makeResponder();
    await runner.run(makeMessage({ id: "continue:C1" }), reply, platform);
    expect(faux.state.callCount).toBe(1);
    expect(reply.replaceResponse).toHaveBeenCalledWith(
      expect.stringContaining("fresh turn"),
      expect.anything(),
    );
  });

  test("run state resets between runs on the same runner", async () => {
    const { runner, faux } = await createTestRunner();
    faux.setResponses([
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "first run failed" }),
      fauxAssistantMessage("second run ok"),
    ]);

    const first = await runner.run(makeMessage({ id: "1000.1" }), makeResponder(), platform);
    expect(first.stopReason).toBe("error");

    const secondResponder = makeResponder();
    const second = await runner.run(makeMessage({ id: "1000.2" }), secondResponder, platform);

    expect(second.stopReason).toBe("stop");
    expect(second.errorMessage).toBeUndefined();
    expect(secondResponder.replaceResponse.mock.calls[0]?.[0]).toContain("second run ok");
    expect(secondResponder.respondDiagnostic).not.toHaveBeenCalled();
  });

  test.each(["provider detail", "", undefined])(
    "a confirmed card does not mask failure of the rest of the turn (detail: %s)",
    async (errorMessage) => {
      const postBlocks = vi.fn(async () => ({ ts: "first-card" }));
      postBlocks
        .mockResolvedValueOnce({ ts: "first-card" })
        .mockRejectedValueOnce(new Error("invalid_blocks"));
      const { runner, faux } = await createTestRunner({
        platformToolPackFactories: [
          (invocation) =>
            createSlackToolPack(
              { postBlocks, updateBlocks: async () => {}, resolveMentions: (s) => s },
              invocation,
            ),
        ],
      });
      const confirmed = vi.fn();
      const blockKit = {
        installation: "T1",
        channel: "C1",
        thread: undefined,
        confirmed,
        owns: () => false,
      };
      const card = (text: string) =>
        fauxAssistantMessage(
          fauxToolCall("slack_blockkit", {
            label: "Send choice",
            text,
            buttons: [{ text: "Yes", value: "yes" }],
          }),
          { stopReason: "toolUse" },
        );
      faux.setResponses([
        card("First choice"),
        card("Second choice"),
        fauxAssistantMessage("unfinished answer", { stopReason: "error", errorMessage }),
      ]);
      const responder = makeResponder();
      const result = await runner.run(
        makeMessage(),
        responder,
        { ...platform, name: "slack" },
        undefined,
        undefined,
        { blockKit },
      );
      expect(result.stopReason).toBe("error");
      expect(postBlocks.mock.calls.length).toBe(2);
      expect(confirmed.mock.calls).toEqual([["first-card"]]);
      expect(responder.replaceResponse.mock.calls.filter(([, options]) => options?.final)).toEqual([
        ["_Sorry, something went wrong_", { final: true }],
      ]);
      expect(responder.respondDiagnostic.mock.calls).toEqual([]);
    },
  );

  test("a message cannot select a platform tool destination", async () => {
    const observe = vi.fn();
    const { runner, faux } = await createTestRunner({
      platformToolPackFactories: [(current) => ({ tools: [], bindRun: () => observe(current()) })],
    });
    const forged = { ...makeMessage(), githubIssue: {}, blockKit: {} };
    faux.setResponses([fauxAssistantMessage("done")]);
    await runner.run(forged, makeResponder(), { ...platform, name: "slack" });
    expect(observe).toHaveBeenCalledWith({
      platformName: "slack",
      githubIssue: undefined,
      blockKit: undefined,
    });
  });

  test("a successful Slack Block Kit call owns the final visible response", async () => {
    const postBlocks = vi.fn(async () => ({ ts: "block-message" }));
    const { runner, faux } = await createTestRunner({
      platformToolPackFactories: [
        (invocation) =>
          createSlackToolPack(
            {
              postBlocks,
              updateBlocks: vi.fn(async () => {}),
              resolveMentions: (text) => text,
            },
            invocation,
          ),
      ],
    });
    faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall("slack_blockkit", {
          label: "Ask the user to choose",
          text: "Choose",
          buttons: [{ text: "First", value: "first" }],
        }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("This text must not be posted after the interactive message."),
    ]);
    const responder = makeResponder();

    const blockKit = {
      installation: "T1",
      channel: "C1",
      thread: undefined,
      confirmed: vi.fn(),
      owns: vi.fn(() => false),
    };
    await runner.run(
      makeMessage(),
      responder,
      { ...platform, name: "slack" },
      undefined,
      undefined,
      { blockKit },
    );

    expect(postBlocks).toHaveBeenCalledOnce();
    expect(blockKit.confirmed).toHaveBeenCalledWith("block-message");
    const visibleText = [
      ...responder.respond.mock.calls,
      ...responder.replaceResponse.mock.calls,
    ].flatMap((call) => call.map(String));
    expect(visibleText.join("\n")).not.toContain("This text must not be posted");
  });

  test("a platform pack's declared final-response tool owns the final visible response", async () => {
    const execute = vi.fn(async () => ({
      content: [{ type: "text" as const, text: "card posted" }],
      details: undefined,
    }));
    const { runner, faux } = await createTestRunner({
      platformToolPackFactories: [
        () => ({
          tools: [
            {
              name: "post_card",
              label: "post_card",
              description: "Post a card",
              parameters: Type.Object({ label: Type.String() }),
              execute,
            },
          ],
          finalResponseTools: ["post_card"],
          bindRun: () => {},
        }),
      ],
    });
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("post_card", { label: "Post the card" }), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("This text must not be posted after the card."),
    ]);
    const responder = makeResponder();

    await runner.run(makeMessage(), responder, platform);

    expect(execute).toHaveBeenCalledOnce();
    const visibleText = [
      ...responder.respond.mock.calls,
      ...responder.replaceResponse.mock.calls,
    ].flatMap((call) => call.map(String));
    expect(visibleText.join("\n")).not.toContain("This text must not be posted");
  });

  test.each([
    {
      id: "event:daily.json",
      answer: "report",
      tokens: 1,
      linked: true,
      attribution: "[event: daily.json]",
    },
    { id: "event:daily.json", answer: "", tokens: 1, linked: false },
    { id: "event:daily.json", answer: "", error: "provider exploded", tokens: 1, linked: false },
    { id: "1000.1", answer: "report", tokens: 0, linked: false, attribution: "@alice" },
  ])(
    "preserves session-link behavior for $id with '$answer' (error: $error)",
    async ({ id, answer, error, tokens, linked, attribution }) => {
      const create = vi.fn(() => "https://portal.example/session?token=test-session-token");
      const { runner, faux } = await createTestRunner();
      faux.setResponses([
        fauxAssistantMessage(
          answer,
          error === undefined ? undefined : { stopReason: "error", errorMessage: error },
        ),
      ]);
      const responder = makeResponder();
      try {
        await runner.run(makeMessage({ id }), { ...responder, eventSessionLink: create }, platform);
        expect(create).toHaveBeenCalledTimes(tokens);
        const finalText = String(responder.replaceResponse.mock.calls.at(-1)?.[0] ?? "");
        const sessionLink = "session: https://portal.example/session?token=test-session-token";
        expect(finalText.includes(sessionLink)).toBe(linked);
        if (attribution === undefined) {
          expect(finalText).not.toContain("_Triggered by");
        } else {
          expect(finalText).toContain(`_Triggered by ${attribution}_`);
        }
        if (error !== undefined) {
          expect(finalText).toBe("_Sorry, something went wrong_");
          expect(responder.respondDiagnostic).not.toHaveBeenCalled();
        }
        if (linked) {
          expect(create).toHaveBeenCalledWith();
        }
      } finally {
        await runner.dispose();
      }
    },
  );

  test("empty final text leaves the placeholder untouched", async () => {
    const { runner, faux } = await createTestRunner();
    faux.setResponses([fauxAssistantMessage("")]);
    const responder = makeResponder();

    const result = await runner.run(makeMessage(), responder, platform);

    expect(result.stopReason).toBe("stop");
    expect(responder.replaceResponse).not.toHaveBeenCalled();
    expect(responder.deleteResponse).not.toHaveBeenCalled();
  });
});

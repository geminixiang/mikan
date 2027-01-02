import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  contentText,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  getCurrentSystemPrompt,
  getCurrentTools,
  type Context,
  type MutableModels,
} from "@earendil-works/pi-ai";
import { Connection, localDaemon, sshConnection } from "@earendil-works/pi-env";
import { expect, onTestFinished, test, vi } from "vitest";
import { listenSlackReceipts } from "../adapters/slack/live-receipts.js";
import type { SlackSocketEventArgs } from "../adapters/slack/types.js";
import { OfficeEventStore } from "../events/index.js";
import { MikanModels } from "../harness/models.js";
import { createRunner } from "../harness/runner.js";
import { createEventTool } from "../harness/tools/event.js";
import { createIdentity } from "../identity/index.js";
import { officeInstallations } from "../office/installations.js";
import { createConversationRuntime } from "../runtime/conversation-runtime.js";
import { verifiedComputerAdmission } from "../runtime/live-receipts.js";
import { startTurnJournal } from "../runtime/turn-journal.js";
import type { ConversationRuntime } from "../runtime/types.js";
import { sshProject } from "../sandbox/ssh-project.js";
import { installSessionStorage } from "../sessions/session-store.js";
import { runtimeServices } from "./runtime-services.js";
import { createWorkspace } from "./workspace-fixture.js";

vi.mock(import("@earendil-works/pi-env"), async (original) => ({
  ...(await original()),
  sshConnection: vi.fn(),
}));
vi.mock("../sandbox/ssh-projects.js", () => ({
  verifySshProject: vi.fn(() => "fixture public-pin"),
}));

const address = { platform: "slack", conversationId: "D1" } as const;

async function slack(installIntake: ReturnType<typeof officeInstallations>["installSlackIntake"]) {
  const replies: string[] = [];
  let receive!: (args: SlackSocketEventArgs) => unknown;
  const native = await listenSlackReceipts({
    installIntake,
    current: () => true,
    download: async (_, dest) => writeFileSync(dest, "receipt sample"),
    socket: {
      on: (_, listener) => {
        receive = listener;
      },
    },
    web: {
      auth: { test: async () => ({ ok: true, team_id: "T1", user_id: "bot" }) },
      users: {
        info: async () => ({
          ok: true,
          user: { id: "U1", team_id: "T1", is_bot: false, is_app_user: false },
        }),
      },
      conversations: {
        info: async () => ({ ok: true, channel: { id: "D1", is_im: true, user: "U1" } }),
      },
      chat: {
        postMessage: async (message) => {
          replies.push("text" in message ? String(message.text) : "");
          return { ok: true, channel: "D1", ts: `8.${replies.length}` };
        },
      },
    },
  });
  const queue: (() => Promise<void>)[] = [];
  async function send(ts: string, text: string, upload?: "message" | "file_share") {
    const event = {
      type: "message",
      channel: "D1",
      channel_type: "im",
      user: "U1",
      ts,
      text,
      subtype: upload === "file_share" ? upload : undefined,
      files: upload
        ? [{ id: `F${ts}`, name: "note.txt", url_private_download: "https://example.com/note" }]
        : [],
    };
    await receive({
      body: { type: "event_callback", team_id: "T1", event },
      event,
      ack: async () => {},
    });
    expect(queue).toHaveLength(1);
    await queue.shift()!();
  }
  return { native, queue, send, replies };
}

async function fixture(user = "U1") {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "mikan-project-journey-")));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const cwd = join(dir, "project");
  mkdirSync(cwd);
  const selected = {
    stateDir: dir,
    cwd,
    office: "D1",
    user,
    installation: "T1",
    id: "revision-1",
    target: {
      host: "dev.example.com",
      port: 22,
      user: "dev",
      identityFile: "/unused/key",
      knownHostsFile: "/unused/pins",
      hostKeyAlias: "dev",
    },
  };
  const project = ({ platform, conversationId }: { platform: string; conversationId: string }) =>
    platform === "slack" && conversationId === selected.office;
  vi.mocked(sshConnection)
    .mockClear()
    .mockImplementation(() => ({
      connection: new Connection({
        command: [
          "/usr/bin/env",
          "-i",
          "PATH=/usr/bin:/bin",
          `HOME=${dir}`,
          `TMPDIR=${dir}`,
          localDaemon(),
        ],
      }),
      remote: () => undefined,
    }));
  const stateDir = join(dir, "state");
  const workspace = createWorkspace({ root: join(dir, "workspace"), stateDir });
  const office = workspace.office(address);
  office.ensure();
  writeFileSync(
    join(stateDir, "settings.json"),
    JSON.stringify({ llm: { provider: "faux", model: "faux-1", thinkingLevel: "off" } }),
  );
  const models = MikanModels.create({ modelsJsonPath: join(dir, "models.json") });
  const faux = fauxProvider();
  (models.models as MutableModels).setProvider(faux.provider);
  const snapshots = officeInstallations(workspace, installSessionStorage, project);
  const journal = startTurnJournal(
    join(stateDir, "turns.sqlite"),
    snapshots.officeRecords,
    undefined,
    undefined,
    {
      projectRevision: (a) => (project(a) ? selected.id : undefined),
    },
  );
  onTestFinished(() => journal.close());
  const { native, queue, send, replies } = await slack(snapshots.installSlackIntake);
  const source = { ...native, evidence: snapshots.nativeIngress(native.evidence) };
  const blocked = vi.fn((): never => {
    throw Error("Unexpected managed service");
  });
  const execution = sshProject(selected, (handle) => verifiedComputerAdmission(journal, handle));
  const resolve = vi.spyOn(execution, "resolveForRun");
  const runtime = createConversationRuntime(
    {
      ...runtimeServices(stateDir),
      models,
      project,
      personalContext: blocked,
      personalTools: blocked,
      openOwnerMcp: blocked,
      teamTools: blocked,
      portalBaseUrl: "https://example.com",
      openDesktop: blocked,
      runnerFactory: ({ address: target, ...input }) => {
        if (!project(target)) throw Error("Unexpected office");
        return createRunner({
          ...input,
          office,
          models,
          eventTool: createEventTool(new OfficeEventStore(office.eventFiles())),
          execution,
          platformToolPackFactories: [],
        });
      },
    },
    {
      source,
      journal,
      ...createIdentity({ evidence: source.evidence, hostRecords: journal.facts, clock: Date.now }),
      queue: (commit) => queue.push(commit),
    },
  );
  onTestFinished(async () => {
    await runtime.shutdown();
  });
  return { runtime, send, replies, faux, dir, cwd, office, resolve, blocked };
}

async function requestDesktop(runtime: ConversationRuntime) {
  const message = { address, conversationKind: "direct", text: "/pi-desktop" } as const;
  const respondDiagnostic = vi.fn();
  await runtime.handleEvent(
    { ...message, user: "U1", type: "message", ts: "4.1" },
    {
      start: vi.fn(),
      stop: vi.fn(),
      postMessage: vi.fn(),
      updateMessage: vi.fn(),
      conversationKindOf: () => "direct",
      getMessagingInfo: vi.fn(),
    },
    {
      address,
      message: { ...message, userId: "U1", id: "4.1", sessionKey: "D1" },
      platform: { name: "slack", formattingGuide: "", users: [], channels: [] },
      responder: {
        respond: vi.fn(),
        replaceResponse: vi.fn(),
        respondDiagnostic,
        setTyping: vi.fn(),
        setWorking: vi.fn(),
        uploadFile: vi.fn(),
        deleteResponse: vi.fn(),
      },
    },
  );
  expect(respondDiagnostic.mock.calls[0]?.[0]).toContain("desktop is not configured");
}

function tool(name: string, args: Record<string, unknown>) {
  return fauxAssistantMessage(fauxToolCall(name, { label: "Inspect", ...args }), {
    stopReason: "toolUse",
  });
}

function report({ messages }: Context) {
  const result = messages.at(-1);
  return fauxAssistantMessage(
    result?.role === "toolResult" ? contentText(result.content) : "missing tool result",
  );
}

test("a verified Slack DM and its subagent share one Pi project, not the host office", async () => {
  const { send, replies, faux, dir, cwd, office, resolve, blocked } = await fixture();
  writeFileSync(join(cwd, "sample.txt"), "project sample");
  writeFileSync(join(office.dir, "sample.txt"), "office sample");
  let staged = "",
    receipt = "",
    prompt = "";
  let tools: string[] = [],
    childTools: string[] = [];
  faux.setResponses([
    ({ messages }) => {
      prompt = getCurrentSystemPrompt(messages);
      tools = getCurrentTools(messages).map((t) => t.name);
      const input = messages.at(-1);
      const text = input?.role === "user" ? contentText(input.content) : "";
      const relative = text.match(/mikan-input-[a-zA-Z0-9]+\/0-note\.txt/)?.[0];
      if (relative && text.includes(join(dir, relative))) staged = join(dir, relative);
      return tool("read", { path: staged });
    },
    ({ messages }) => {
      const result = messages.at(-1);
      if (result?.role === "toolResult") receipt = contentText(result.content);
      return tool("edit", {
        path: "sample.txt",
        edits: [{ oldText: "project sample", newText: "updated sample" }],
      });
    },
    tool("subagent", { task: "Write a check note and return both files" }),
    ({ messages }) => {
      childTools = getCurrentTools(messages).map((t) => t.name);
      return tool("write", { path: "check.txt", content: "child checked" });
    },
    tool("bash", { command: "cat sample.txt check.txt" }),
    report,
    report,
    tool("read", { path: "sample.txt" }),
    report,
  ]);
  await send("1.1", "Read the upload, edit the sample and delegate verification", "message");
  expect(sshConnection).toHaveBeenCalledOnce();
  expect(resolve).toHaveBeenCalledOnce();
  expect(receipt).toContain("receipt sample");
  expect(prompt).toContain(cwd);
  expect(childTools.toSorted()).toEqual(["bash", "edit", "read", "write"]);
  expect(tools).toContain("subagent");
  for (const name of ["event", "sandbox", "generate_image", "request_login", "start_job", "react"])
    expect(tools).not.toContain(name);
  expect(existsSync(dirname(staged))).toBe(false);
  expect(readFileSync(join(office.dir, "sample.txt"), "utf8")).toBe("office sample");
  expect(readdirSync(office.dir)).toEqual(["sample.txt"]);
  expect(replies.at(-1)).toContain("updated sample");
  expect(replies.at(-1)).toContain("child checked");
  expect(readFileSync(join(cwd, "check.txt"), "utf8")).toBe("child checked");
  await send("2.1", "Read sample.txt again");
  expect(replies.at(-1)).toContain("updated sample");
  expect(replies.at(-1)).not.toContain("child checked");
  expect(resolve).toHaveBeenCalledTimes(2);
  expect(sshConnection).toHaveBeenCalledTimes(2);
  expect(blocked).not.toHaveBeenCalled();
});

test("Slack file_share and desktop requests cannot open the project or managed services", async () => {
  const { runtime, send, replies, faux, resolve, blocked } = await fixture();
  await send("3.1", "Inspect this upload", "file_share");
  expect(replies.at(-1)).toContain("upload did not start");
  await requestDesktop(runtime);
  expect(resolve).not.toHaveBeenCalled();
  expect(sshConnection).not.toHaveBeenCalled();
  expect(blocked).not.toHaveBeenCalled();
  expect(faux.state.callCount).toBe(0);
});

test("a verified DM for someone other than the configured user never opens a computer", async () => {
  const { send, replies, faux, resolve, blocked } = await fixture("U2");
  faux.setResponses([fauxAssistantMessage("unexpected")]);
  await expect(send("5.1", "Read sample.txt")).rejects.toThrow("SSH project");
  expect(replies.at(-1)).toContain("didn't switch computers");
  expect(resolve).toHaveBeenCalledOnce();
  expect(sshConnection).not.toHaveBeenCalled();
  expect(blocked).not.toHaveBeenCalled();
  expect(faux.state.callCount).toBe(0);
});

import type { TurnSubmission } from "../harness/types.js";
import { registeredSlackAddresses } from "../office/index.js";
import type { BindNoticeTarget } from "../runtime/types.js";
import { interruptedTranscripts } from "../sessions/session-store.js";
import { publicTo } from "./public-fixture.js";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  appendFileSync,
  existsSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { once } from "node:events";
import { disclosePrivateReply } from "../harness/tools/secret-redaction.js";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { beforeEach, afterEach, type TestContext, test, expect, vi } from "vitest";
import { Type, type TSchema } from "typebox";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  defineDoc,
  defineExtension,
  defineTask,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import {
  fauxProvider,
  fauxAssistantMessage,
  fauxToolCall,
  type MutableModels,
} from "@earendil-works/pi-ai";
import { createOfficeAddress } from "../office/index.js";
import { createGlobalSettingsFile } from "../settings/index.js";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { MikanModels } from "../harness/models.js";
import { createConversationRuntime } from "../runtime/conversation-runtime.js";
import { MessagingQueueMap } from "../adapters/shared.js";
import { SlackMessagingBot } from "../adapters/slack/bot.js";
import { listenSlackReceipts } from "../adapters/slack/live-receipts.js";
import { SessionStore } from "../sessions/session-store.js";
import { RUN_CAUSE_CUSTOM_TYPE, type ConversationMessage } from "../runtime/types.js";
import { slackTestIntake } from "./fixtures/slack-intake.js";
import { installSessionStorage } from "../sessions/session-store.js";
import { storedOfficeRecords } from "../office/scope.js";
import { startTurnJournal } from "../runtime/turn-journal.js";
import { officeInstallations } from "../office/installations.js";
import type { PublicConnection, ConnectNativeSource } from "../adapters/types.js";
import type { Cause } from "../identity/types.js";
import { createIdentity } from "../identity/index.js";
import type { EdgeFacts, Identity, VerifiedInteraction } from "../identity/types.js";
import { MikanAgentSession } from "../harness/session.js";
import type {
  SlackSocketConnection,
  SlackSocketEventArgs,
  SlackWebApi,
} from "../adapters/slack/types.js";
import { runtimeServices } from "./runtime-services.js";
import { localRunnerFactory } from "./local-execution.js";
import { createWorkspace, settingsStore, slackReceiptJournal } from "./workspace-fixture.js";

const beforePromptPayload = vi.fn(async () => {});
vi.mock("../harness/prompt.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../harness/prompt.js")>();
  return {
    ...actual,
    buildPromptPayload: async (...args: Parameters<typeof actual.buildPromptPayload>) => {
      await beforePromptPayload();
      return actual.buildPromptPayload(...args);
    },
  };
});

class FakeSlackSocket implements SlackSocketConnection {
  private readonly listeners = new Map<string, Array<(args: SlackSocketEventArgs) => unknown>>();

  on(event: string, listener: (args: SlackSocketEventArgs) => unknown): this {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
    return this;
  }

  async start(): Promise<void> {}

  async disconnect(): Promise<void> {}

  async deliver(event: string, payload: unknown): Promise<void> {
    const message = { type: "message", ...(typeof payload === "object" ? payload : {}) };
    const args: SlackSocketEventArgs = {
      body: { type: "event_callback", team_id: "T1", event: message },
      event: message,
      ack: async () => {},
    };
    await Promise.all((this.listeners.get(event) ?? []).map((listener) => listener(args)));
  }
}

const ok = async () => ({ ok: true });

function fakeSlackWebApi(installation = "T1", peer = "U1"): SlackWebApi {
  return {
    auth: { test: async () => ({ ok: true, user_id: "BOT", team_id: installation }) },
    chat: { postMessage: ok, postEphemeral: ok, update: ok, delete: ok },
    conversations: {
      open: ok,
      history: async () => ({ ok: true, messages: [] }),
      replies: async () => ({ ok: true, messages: [] }),
      list: async () => ({ ok: true, channels: [] }),
      info: async ({ channel }: { channel: string }) => ({
        ok: true,
        channel: { id: channel, is_im: true, user: peer },
      }),
    },
    users: {
      list: async () => ({ ok: true, members: [] }),
      info: async () => ({
        ok: true,
        user: { id: peer, team_id: installation, is_bot: false, is_app_user: false },
      }),
    },
    reactions: { add: ok },
    files: { uploadV2: async () => ({ ok: true, files: [] }) },
    apiCall: ok,
  };
}

async function startAfterEpoch(slack: SlackMessagingBot): Promise<void> {
  const now = vi.spyOn(Date, "now").mockReturnValue(0);
  try {
    await slack.start();
  } finally {
    now.mockRestore();
  }
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
let dir: string;
let models: MikanModels;
let faux: ReturnType<typeof fauxProvider>;
let workspace: ReturnType<typeof createWorkspace>;
let slackStartupReady: () => Promise<void>;
let slackStartupInspect: Parameters<BindNoticeTarget>[0] | undefined;
let slackStartupTarget: ReturnType<BindNoticeTarget> | undefined;
let runtime: ReturnType<typeof createConversationRuntime>;
let identity: Identity;
let services: ReturnType<typeof runtimeServices>;
let ranMessages: ConversationMessage[];
const testInteractions = new Map<VerifiedInteraction, EdgeFacts>();
let bot: SlackMessagingBot;
let socket: FakeSlackSocket;
let hold: ReturnType<typeof deferred>;
let started: ReturnType<typeof deferred>;
let aborted: boolean;
let trace: string[];
let id: number;
const address = createOfficeAddress("slack", "C123");
const eventTs = () => `${Math.floor(Date.now() / 1000)}.${String(++id).padStart(6, "0")}`;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "mikan-task-simulation-"));
  const stateDir = join(dir, "state");
  mkdirSync(stateDir);
  createGlobalSettingsFile(settingsStore(stateDir));
  writeFileSync(
    join(stateDir, "settings.json"),
    JSON.stringify({
      llm: { provider: "faux", model: "faux-1", thinkingLevel: "off" },
      sandbox: { workspace: { doorPolicy: "trusted", layout: "full" } },
    }),
  );
  workspace = createWorkspace({ root: dir, stateDir });
  workspace.office(address).ensure();
  models = MikanModels.create({ modelsJsonPath: join(stateDir, "models.json") });
  faux = fauxProvider();
  (models.models as MutableModels).setProvider(faux.provider);
  hold = deferred();
  started = deferred();
  aborted = false;
  trace = [];
  id = 0;
  const tool: ToolRegistration<TSchema> = {
    name: "hold",
    description: "Controlled long-running operation",
    parameters: Type.Object({}),
    execute: async (_args, _api, { abortSignal: signal }) => {
      trace.push("tool:start");
      started.resolve();
      const cancel = () => {
        aborted = true;
        trace.push("tool:abort");
        hold.resolve();
      };
      signal?.addEventListener("abort", cancel, { once: true });
      try {
        await hold.promise;
      } finally {
        signal?.removeEventListener("abort", cancel);
      }
      trace.push("tool:end");
      return { output: [{ type: "text", text: "operation finished" }], details: {} };
    },
  };
  ranMessages = [];
  identity = createIdentity({
    evidence: (handle) => testInteractions.get(handle),
    hostRecords: () => undefined,
    clock: () => Date.now(),
  });
  services = runtimeServices(workspace.stateDir);
  slackStartupReady = async () => {};
  slackStartupInspect = undefined;
  slackStartupTarget = undefined;
  runtime = createConversationRuntime({
    models,
    ...services,
    portalBaseUrl: "https://example.com",
    startupTranscripts: registeredSlackAddresses(
      workspace,
      interruptedTranscripts,
      storedOfficeRecords(workspace.stateDir, installSessionStorage, workspace),
    ),
    slackStartup: {
      bind: (inspect) => {
        slackStartupInspect = inspect;
        return (actual) => slackStartupTarget?.(actual);
      },
      install: (ready) => {
        slackStartupReady = ready;
      },
      admit: (_id, offer) => offer(),
    },
    runnerFactory: async (options) => {
      const runner = await localRunnerFactory(workspace, models, [
        () => ({ tools: [tool], bindRun: () => {} }),
      ])(options);
      const run = runner.run.bind(runner);
      runner.run = (message, ...rest) => {
        ranMessages.push(message);
        return run(message, ...rest);
      };
      return runner;
    },
  });
  socket = new FakeSlackSocket();
  bot = new SlackMessagingBot(runtime, {
    connectPublic: publicTo(runtime),
    appToken: "test",
    botToken: "test",
    installIntake: slackTestIntake(workspace),
    receiptJournal: slackReceiptJournal(workspace.stateDir),
    webApi: fakeSlackWebApi(),
    fetch: async () => {
      throw Error("Unexpected Slack request");
    },
    socket,
  });
  await startAfterEpoch(bot);
  vi.spyOn(bot, "postMessage").mockImplementation(async (_c, text, thread) => {
    trace.push(`post:${thread ?? "channel"}:${text}`);
    return eventTs();
  });
  vi.spyOn(bot, "updateMessage").mockImplementation(async (_c, ts, text) => {
    trace.push(`update:${ts}:${text}`);
  });
  vi.spyOn(bot, "setAssistantStatus").mockResolvedValue(undefined);
  vi.spyOn(bot, "tryReserveStreamStart").mockReturnValue(false);
});
const sseBody = Symbol("Slack SSE fixture");
type SseContext = TestContext & { [sseBody]?: () => Promise<void> };

afterEach(async (ctx: SseContext) => {
  let canRemove = true;
  try {
    if (ctx[sseBody]) await ctx[sseBody]();
  } catch (error) {
    canRemove = false;
    ctx.onTestFinished(() => {
      throw error;
    });
  }
  hold.resolve();
  await bot.stop();
  await runtime.shutdown();

  vi.restoreAllMocks();
  beforePromptPayload.mockReset();
  if (canRemove) rmSync(dir, { recursive: true, force: true });
});
const callHold = () => fauxAssistantMessage(fauxToolCall("hold", {}), { stopReason: "toolUse" });

test.each([undefined, "100.1"])(
  "a verified Slack file_share with a bare session caption is ordinary input in thread %s",
  async (thread) => {
    const snapshots = officeInstallations(workspace, installSessionStorage);
    const path = join(dir, "shared.sqlite");
    let journal = startTurnJournal(path, snapshots.officeRecords);
    const finished = deferred();
    let connectPublic!: PublicConnection;
    const run = createConversationRuntime(
      {
        ...services,
        models,
        portalBaseUrl: "https://example.com",
        runnerFactory: async (options) => {
          const runner = await localRunnerFactory(workspace, models)(options);
          const invoke = runner.run.bind(runner);
          runner.run = (message, ...args) => {
            ranMessages.push(message);
            return invoke(message, ...args);
          };
          return runner;
        },
      },
      undefined,
      (install) => {
        connectPublic = (source) => {
          const bind = install(
            snapshots.nativeIngress(source.lookup),
            journal.claimPublic,
            snapshots.officeRecords,
            journal.publicFailure,
          );
          return (actual) => {
            const commit = bind(actual);
            return async () => {
              await commit();
              finished.resolve();
            };
          };
        };
      },
    );
    const transport = new FakeSlackSocket();
    const web = fakeSlackWebApi();
    web.users.info = async ({ user }) => ({
      ok: true,
      user: {
        id: user === "U2" ? "U1" : user,
        team_id: user === "foreign" ? "T2" : "T1",
        is_bot: user === "bot",
        is_app_user: user === "app" ? true : user === "unknown" ? undefined : false,
      },
    });
    const download = vi.fn(async (_url: Parameters<typeof fetch>[0]) => new Response("data"));
    const privateReceipt = vi.fn(async () => {
      throw Error("Unexpected private receipt");
    });
    const listener = new SlackMessagingBot(run, {
      connectPublic,
      connectLive: (source) => source.install(privateReceipt),
      appToken: "fixture",
      botToken: "fixture",
      installIntake: slackTestIntake(workspace),
      receiptJournal: slackReceiptJournal(workspace.stateDir),
      webApi: web,
      socket: transport,
      fetch: download,
    });
    const diagnostic = vi.spyOn(listener, "postPrivateDiagnostic");
    const ephemeral = vi.spyOn(web.chat, "postEphemeral");
    const posts = vi.spyOn(web.chat, "postMessage");
    const updates = vi.spyOn(web.chat, "update");
    const sessionLink = vi.spyOn(services.sessionViewTokenStore, "create");
    const adminLink = vi.spyOn(services.adminTokenStore, "create");
    const stop = vi.spyOn(run, "handleStop");
    try {
      await startAfterEpoch(listener);
      faux.setResponses([fauxAssistantMessage("done")]);
      const ts = eventTs();
      const upload = {
        subtype: "file_share",
        channel: "C123",
        channel_type: "channel",
        user: "U1",
        text: "<@BOT> session notes",
        ts,
        thread_ts: thread,
        actions: [{ type: "button", action_id: "mikan:confirm", value: "a".repeat(32) }],
        files: [{ id: "F1", name: "a.txt", url_private: "https://files.slack.com/a.txt" }],
      };
      for (const forged of [
        { bot_id: "B1" },
        { app_id: "A1" },
        { webhook_id: "W1" },
        { user: "U2" },
        { user: "foreign" },
        { user: "unknown" },
        { user: "bot" },
        { user: "app" },
        { user_team: "T2" },
        { text: "<@BOT> /admin" },
        { text: "<@BOT> /new" },
        { text: "<@BOT> /pi-new" },
        { text: "<@BOT> /login github" },
        { text: "<@BOT> stop" },
      ])
        await transport.deliver("message", { ...upload, ...forged, ts: eventTs() });
      await transport.deliver("message", upload);
      await finished.promise;
      await transport.deliver("message", upload);
      expect(diagnostic).not.toHaveBeenCalled();
      expect(ephemeral).not.toHaveBeenCalled();
      expect(sessionLink).not.toHaveBeenCalled();
      expect(adminLink).not.toHaveBeenCalled();
      expect(stop).not.toHaveBeenCalled();
      expect(privateReceipt).not.toHaveBeenCalled();
      expect(JSON.stringify([...posts.mock.calls, ...updates.mock.calls])).not.toMatch(
        /button|\/login|\/admin|\/(?:pi-)?new|token=|reset|\[Slack action\]/i,
      );
      expect(ranMessages).toHaveLength(1);
      const [message] = ranMessages;
      expect(message?.text).toBe("session notes");
      expect(message?.attachments).toEqual([
        { name: "a.txt", workspaceFile: expect.stringMatching(/^attachment-[\da-f-]+-0-a\.txt$/) },
      ]);
      const sessionKey = thread ? `C123:${thread}` : "C123";
      expect(message?.sessionKey).toBe(sessionKey);
      expect(
        await SessionStore.hasRequest(workspace.office(address), sessionKey, `slack:C123:${ts}`),
      ).toBe(true);
      expect(
        download.mock.calls.filter(([url]) => String(url) === "https://files.slack.com/a.txt"),
      ).toHaveLength(1);
      expect(
        readFileSync(
          join(workspace.office(address).dir, message!.attachments![0]!.workspaceFile),
          "utf8",
        ),
      ).toBe("data");
      await transport.deliver("message", {
        channel: upload.channel,
        channel_type: upload.channel_type,
        user: upload.user,
        text: upload.text,
        thread_ts: thread,
        ts: eventTs(),
      });
      await vi.waitFor(() => expect(diagnostic).toHaveBeenCalledTimes(1));
      expect(ranMessages).toHaveLength(1);
      await listener.stop();
      journal.close();
      journal = startTurnJournal(path, snapshots.officeRecords);
      const deliverSharedFailure = vi.fn(async () => {});
      await journal
        .connectOutbox({
          platform: "slack",
          installation: "T1",
          locate: vi.fn(),
          deliverSharedFailure,
        })
        .retry();
      expect(deliverSharedFailure).not.toHaveBeenCalled();
    } finally {
      await listener.stop();
      await run.shutdown();
      journal.close();
    }
  },
);

async function dm(text: string, thread_ts?: string) {
  await socket.deliver("message", {
    text,
    channel: "D123",
    user: "U1",
    ts: eventTs(),
    thread_ts,
    channel_type: "im",
  });
}
const sseDeliveries = ["accepted", "unconfirmed", "before an answer"] as const;
test.for(sseDeliveries)(
  "top-level Slack DM native status and message-end SSE thinking: %s",
  async (delivery, ctx: SseContext) => {
    const resources = new AsyncDisposableStack();
    const finished = deferred();
    using testScope = new DisposableStack();
    testScope.defer(finished.resolve);
    ctx[sseBody] = async () => {
      await finished.promise;
      await resources.disposeAsync();
    };
    const report = (error: unknown) =>
      ctx.onTestFinished(() => {
        throw error;
      });
    const channel = "D123",
      ts = eventTs(),
      answerTs = "100.123456";
    const output = vi.spyOn(console, "log").mockImplementation(() => {});
    ctx.onTestFinished(() => output.mockRestore());
    const parts = ["First display. ", "Second display. ", "Third display oct_SYNTHETIC_ONLY."];
    const chunks = Array.from(
      { length: 10 },
      (_, i) => `Paragraph ${i + 1}: ${"public answer ".repeat(27)}\n`,
    );
    const writes: { text?: string; thread_ts?: string; blocks?: unknown }[] = [];
    const statuses: { thread_ts: string; status: string }[] = [];
    const firstAnswer = deferred(),
      lastEdit = deferred(),
      releaseEdit = deferred();
    const release = () => {
      firstAnswer.resolve();
      lastEdit.resolve();
      releaseEdit.resolve();
    };
    ctx.signal.addEventListener("abort", release, { once: true });
    resources.defer(() => ctx.signal.removeEventListener("abort", release));
    const provider = createServer(async (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const chunk = (delta: object, finish_reason: string | null = null) =>
        res.write(
          `data: ${JSON.stringify({ id: "fixture", model: "fixture", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
        );
      chunk({ role: "assistant", content: "" });
      for (const reasoning_content of parts) chunk({ reasoning_content });
      if (delivery !== "before an answer") {
        chunk({ content: chunks[0] });
        await firstAnswer.promise;
        for (const content of chunks.slice(1)) chunk({ content });
      }
      chunk({}, "stop");
      res.end("data: [DONE]\n\n");
    });
    provider.listen(0, "127.0.0.1");
    await once(provider, "listening").catch((error: unknown) => {
      if (ctx.signal.aborted) report(error);
      throw error;
    });
    resources.defer(async () => {
      const closed = once(provider, "close");
      provider.close();
      provider.closeAllConnections();
      await closed;
    });
    ctx.signal.throwIfAborted();
    const addr = provider.address();
    if (!addr || typeof addr === "string") throw Error("Missing fixture port");
    const modelPath = join(workspace.stateDir, "models.json");
    writeFileSync(
      modelPath,
      JSON.stringify({
        providers: {
          fixture: {
            api: "openai-completions",
            apiKey: "fixture",
            baseUrl: `http://127.0.0.1:${addr.port}/v1`,
            models: [{ id: "fixture", reasoning: true, contextWindow: 128000, maxTokens: 8192 }],
          },
        },
      }),
    );
    writeFileSync(
      join(workspace.stateDir, "settings.json"),
      JSON.stringify({ llm: { provider: "fixture", model: "fixture", thinkingLevel: "medium" } }),
    );
    const registry = MikanModels.create({ modelsJsonPath: modelPath });
    const journal = startTurnJournal(
      join(dir, "row2.sqlite"),
      storedOfficeRecords(workspace.stateDir, installSessionStorage, workspace),
      undefined,
      undefined,
      { disclosePrivateReply, planPrivateReply: (_platform, text) => [text] },
    );
    resources.defer(() => journal.close());
    let connectLive!: ConnectNativeSource, turn: Promise<unknown> | undefined;
    const actual = createConversationRuntime<VerifiedInteraction, Cause>(
      { ...services, models: registry, runnerFactory: localRunnerFactory(workspace, registry) },
      (install) => {
        connectLive = (source) => {
          const issuer = createIdentity({
            evidence: source.evidence,
            hostRecords: () => undefined,
            clock: Date.now,
          });
          install({
            source,
            journal,
            attestDM: issuer.attestDM,
            bindAdmission: issuer.bindAdmission,
            causeOwner: issuer.causeOwner,
            persistenceFor: issuer.persistenceFor,
            queue: (work) => {
              turn = work();
              void turn.catch(() => undefined);
            },
          });
        };
      },
    );
    resources.defer(() => actual.shutdown());
    const transport = new FakeSlackSocket(),
      web = fakeSlackWebApi();
    let answerEditConfirmed = false;
    const diagnosticAfterEdit: boolean[] = [];
    web.chat.postMessage = async (msg) => {
      if (msg.thread_ts) diagnosticAfterEdit.push(answerEditConfirmed);
      writes.push(msg);
      if (msg.thread_ts && delivery === "unconfirmed")
        throw Error("First display. oct_SYNTHETIC_ONLY");
      if ("text" in msg && msg.text?.includes("Paragraph 1:")) firstAnswer.resolve();
      return { ok: true, channel, ts: msg.thread_ts ? "101.200001" : answerTs };
    };
    const edits: string[] = [];
    web.chat.update = async (msg) => {
      const text = "text" in msg ? (msg.text ?? "") : "";
      edits.push(text);
      if (text.includes("Paragraph 1:")) firstAnswer.resolve();
      if (text.includes("Paragraph 10:")) {
        lastEdit.resolve();
        await releaseEdit.promise;
        answerEditConfirmed = true;
      }
      return { ok: true, channel, ts: msg.ts };
    };
    const listener = new SlackMessagingBot(actual, {
      connectLive,
      connectPublic: publicTo(actual),
      installIntake: slackTestIntake(workspace),
      receiptJournal: slackReceiptJournal(workspace.stateDir),
      webApi: web,
      socket: transport,
      botToken: "fixture",
      appToken: "fixture",
      fetch: async (url, init) => {
        if (!String(url).endsWith("/assistant.threads.setStatus"))
          throw Error("Unexpected Slack endpoint");
        const body = new URLSearchParams(String(init?.body));
        statuses.push({ status: body.get("status") ?? "", thread_ts: body.get("thread_ts") ?? "" });
        return Response.json({ ok: true });
      },
    });
    resources.defer(() => listener.stop());
    let bodyError: unknown;
    try {
      await startAfterEpoch(listener);
      ctx.signal.throwIfAborted();
      await transport.deliver("message", {
        channel,
        channel_type: "im",
        user: "U1",
        ts,
        text: "Show the fixture answer",
      });
      ctx.signal.throwIfAborted();
      if (!turn) throw Error("Expected a local SSE turn");
      if (delivery !== "before an answer") {
        await Promise.race([
          lastEdit.promise,
          turn.then(() => {
            throw Error("SSE turn ended before the last edit");
          }),
        ]);
        ctx.signal.throwIfAborted();
        expect(diagnosticAfterEdit).toEqual([]);
        releaseEdit.resolve();
      }
      await turn;
      ctx.signal.throwIfAborted();
      expect.soft(statuses).toContainEqual({ status: "Thinking", thread_ts: ts });
      expect.soft(writes.some((w) => w.text?.includes("Thinking…"))).toBe(false);
      const logged = output.mock.calls.flat().join("\n");
      expect(
        logged.includes("Private diagnostic not confirmed: platform did not confirm the post"),
      ).toBe(delivery === "unconfirmed");
      expect(logged).not.toContain("First display.");
      expect(logged).not.toContain("oct_SYNTHETIC_ONLY");
      expect(JSON.stringify({ writes, edits })).not.toContain("oct_SYNTHETIC_ONLY");
      if (delivery === "before an answer") {
        expect(writes[0]).toMatchObject({ channel, thread_ts: ts });
        expect(JSON.stringify(writes[0]?.blocks)).toContain(
          "_First display. Second display. Third display [REDACTED]._",
        );
        expect(writes.filter((w) => w.thread_ts)).toHaveLength(1);
        return;
      }
      expect(diagnosticAfterEdit).toEqual([true]);
      expect
        .soft(writes.filter((w) => w.thread_ts === answerTs).map((w) => JSON.stringify(w.blocks)))
        .toEqual([
          expect.stringContaining("_First display. Second display. Third display [REDACTED]._"),
        ]);
      expect(edits.at(-1)).toContain("Paragraph 10:");
      expect(edits.at(-1)?.includes("couldn't confirm delivery of the thinking text")).toBe(
        delivery === "unconfirmed",
      );
    } catch (error) {
      bodyError = error;
      if (ctx.signal.aborted && error !== ctx.signal.reason) report(error);
      throw error;
    } finally {
      release();
      try {
        await turn;
      } catch (error) {
        if (error !== bodyError) report(error);
      }
    }
  },
);
test("only a Slack DM waiting behind another turn gets a queued hourglass on its own message", async () => {
  const journal = startTurnJournal(
    join(dir, "queue.sqlite"),
    storedOfficeRecords(workspace.stateDir, installSessionStorage, workspace),
  );
  const turns: Promise<void>[] = [];
  let connectLive!: ConnectNativeSource;
  const actual = createConversationRuntime<VerifiedInteraction, Cause>(
    { ...services, models, runnerFactory: localRunnerFactory(workspace, models) },
    (install) => {
      connectLive = (source) => {
        const issuer = createIdentity({
          evidence: source.evidence,
          hostRecords: () => undefined,
          clock: Date.now,
        });
        install({
          source,
          journal,
          attestDM: issuer.attestDM,
          bindAdmission: issuer.bindAdmission,
          causeOwner: issuer.causeOwner,
          persistenceFor: issuer.persistenceFor,
          queue: (work) => {
            turns.push(work());
          },
        });
      };
    },
  );
  const web = fakeSlackWebApi(),
    transport = new FakeSlackSocket(),
    react = vi.spyOn(web.reactions, "add");
  const listener = new SlackMessagingBot(actual, {
    connectLive,
    connectPublic: publicTo(actual),
    installIntake: slackTestIntake(workspace),
    receiptJournal: slackReceiptJournal(workspace.stateDir),
    socket: transport,
    webApi: web,
    botToken: "fixture",
    appToken: "fixture",
    fetch: async () => Response.json({ ok: true }),
  });
  const channel = "D123",
    first = { channel, channel_type: "im", user: "U1", ts: eventTs(), text: "first" },
    second = { ...first, ts: eventTs(), text: "second" };
  faux.setResponses([fauxAssistantMessage("First answer"), fauxAssistantMessage("Second answer")]);
  beforePromptPayload.mockImplementationOnce(async () => {
    started.resolve();
    await hold.promise;
  });
  try {
    await startAfterEpoch(listener);
    await transport.deliver("message", first);
    await started.promise;
    expect(react).not.toHaveBeenCalled();
    await transport.deliver("message", second);
    await transport.deliver("message", second);
    await vi.waitFor(() =>
      expect(react).toHaveBeenCalledWith({
        channel,
        timestamp: second.ts,
        name: "hourglass_flowing_sand",
      }),
    );
    hold.resolve();
    await Promise.all(turns);
    expect(react).toHaveBeenCalledTimes(1);
  } finally {
    hold.resolve();
    await Promise.all(turns);
    await listener.stop();
    await actual.shutdown();
    journal.close();
  }
});
test.each(["lost ACK", "confirmed ACK"])("presents attachment follow-up after %s", async (ack) => {
  const channel = "D123";
  const thread = "100.1";
  const office = workspace.office(createOfficeAddress("slack", channel));
  office.ensure();
  writeFileSync(join(office.dir, "report.txt"), "fixture report\n");

  const attachmentSocket = new FakeSlackSocket();
  const web = fakeSlackWebApi();
  const upload = vi.fn<SlackWebApi["files"]["uploadV2"]>(async () => {
    if (ack === "lost ACK") throw Error("lost upload ACK");
    return { ok: true, files: [{ ok: true, files: [{ id: "F1" }] }] };
  });
  web.files.uploadV2 = upload;
  const writes: string[] = [];
  web.chat.postMessage = async (msg) => {
    writes.push("text" in msg ? (msg.text ?? "") : "");
    return { ok: true, channel: msg.channel, ts: "100.2" };
  };
  web.chat.update = async (msg) => {
    writes.push("text" in msg ? (msg.text ?? "") : "");
    return { ok: true, channel: msg.channel, ts: msg.ts };
  };
  const source = await listenSlackReceipts({
    socket: attachmentSocket,
    web: { ...web, users: { info: web.users.info! } },
  });
  const journal = startTurnJournal(
    join(dir, "attachment-preview.sqlite"),
    storedOfficeRecords(workspace.stateDir, installSessionStorage, workspace),
    undefined,
    undefined,
    { disclosePrivateReply },
  );
  const queue = vi.fn<(commit: () => Promise<void>) => void>();
  const actual = createConversationRuntime(
    { ...services, models, runnerFactory: localRunnerFactory(workspace, models) },
    {
      source,
      journal,
      queue,
      ...createIdentity({ evidence: source.evidence, hostRecords: journal.facts, clock: Date.now }),
    },
  );
  const draft = "The upload has completed.";
  const answer = "The report is attached.";
  const observe = vi.fn();
  faux.setResponses([
    fauxAssistantMessage(
      fauxToolCall("attach", { label: "Attach the report", path: "report.txt" }),
      {
        stopReason: "toolUse",
      },
    ),
    ({ messages }) => {
      observe(messages.findLast((message) => message.role === "toolResult"));
      return fauxAssistantMessage(
        [
          { type: "text", text: draft },
          fauxToolCall("read", { label: "Read the report", path: "report.txt" }),
        ],
        { stopReason: "toolUse" },
      );
    },
    ({ messages }) => {
      observe(messages.findLast((message) => message.role === "toolResult"));
      return fauxAssistantMessage(answer);
    },
  ]);
  try {
    await attachmentSocket.deliver("message", {
      channel,
      channel_type: "im",
      user: "U1",
      ts: eventTs(),
      thread_ts: thread,
      text: "Attach and inspect the saved report.",
    });
    expect(queue).toHaveBeenCalledOnce();
    await queue.mock.calls[0]![0]();

    expect(upload).toHaveBeenCalledOnce();
    expect(observe.mock.calls).toEqual([
      [expect.objectContaining({ toolName: "attach", isError: ack === "lost ACK" })],
      [expect.objectContaining({ toolName: "read", isError: false })],
    ]);
    expect(writes.slice(0, -1)).toContainEqual(expect.stringContaining("✓ Read the report"));
    if (ack === "lost ACK") {
      expect(writes.join("\n")).not.toContain(draft);
      expect(writes.join("\n")).not.toContain(answer);
      expect(writes.at(-1)).toBe(
        "File delivery is unconfirmed. Check the original conversation before deciding whether to resend.",
      );
    } else {
      expect(writes.at(-1)).toContain(answer);
    }
  } finally {
    await actual.shutdown();
    journal.close();
  }
});

test("admin link issuance distinguishes an actual human DM from app-attributed DM text", async () => {
  const journal = startTurnJournal(
    join(dir, "journal.sqlite"),
    storedOfficeRecords(workspace.stateDir, installSessionStorage, workspace),
  );
  let connectLive!: ConnectNativeSource;
  const secure = createConversationRuntime<VerifiedInteraction, Cause>(
    {
      models,
      ...services,
      runnerFactory: localRunnerFactory(workspace, models),
      portalBaseUrl: "https://example.com",
    },
    (install) => {
      connectLive = (source) => {
        const issuer = createIdentity({
          evidence: source.evidence,
          hostRecords: () => undefined,
          clock: Date.now,
        });
        install({
          source,
          journal,
          attestDM: issuer.attestDM,
          bindAdmission: issuer.bindAdmission,
          causeOwner: issuer.causeOwner,
          persistenceFor: issuer.persistenceFor,
          queue: (work) => {
            void work();
          },
        });
      };
    },
  );
  const web = fakeSlackWebApi();
  const sent = vi.spyOn(web.chat, "postMessage");
  const transport = new FakeSlackSocket();
  const listener = new SlackMessagingBot(secure, {
    connectPublic: publicTo(secure),
    installIntake: slackTestIntake(workspace),
    receiptJournal: slackReceiptJournal(workspace.stateDir),
    connectLive,
    socket: transport,
    webApi: web,
    botToken: "test",
    appToken: "test",
  });
  const issue = vi.spyOn(services.adminTokenStore, "create");
  try {
    await startAfterEpoch(listener);
    const actual = {
      text: "/admin",
      channel: "D123",
      channel_type: "im",
      user: "U1",
      ts: eventTs(),
      thread_ts: "100.1",
    };
    await transport.deliver("message", actual);
    await vi.waitFor(() => expect(sent).toHaveBeenCalledTimes(1));
    expect(sent).toHaveBeenCalledWith({
      channel: "D123",
      thread_ts: "100.1",
      text: expect.stringContaining("/admin?token="),
    });
    for (const text of ["/login github", "/admin", "/new"]) {
      await transport.deliver("message", {
        ...actual,
        text,
        ts: eventTs(),
        subtype: "file_share",
        files: [{ id: "F1", name: "file.txt", url_private: "https://files.slack.com/file" }],
      });
    }
    await transport.deliver("message", { ...actual, ts: eventTs(), app_id: "APP" });
    await transport.deliver("message", actual);
    expect(issue).toHaveBeenCalledTimes(1);
    expect(sent).toHaveBeenCalledTimes(1);
  } finally {
    await listener.stop();
    await secure.shutdown();
    journal.close();
  }
});

test.each([
  "matching",
  "refused-resume",
  "wrong-work",
  "wrong-instance",
  "retired",
  "missing",
  "file-queued",
  "file-queued-foreign",
  "file-queued-outage",
  "file-accepted-outage",
  "file-registered",
  "file-accepted",
] as const)(
  "real runtime restart checks %s journal state against the interrupted Pi submission",
  async (fault) => {
    const path = join(dir, "restart-journal.sqlite");
    let restarted = false;
    const file = fault.startsWith("file-");
    const holdQueue = fault.startsWith("file-queued");
    let unavailable = fault.endsWith("-outage");
    const download = vi.fn(async () => new Response("original file contents"));
    const nativeFetch: typeof fetch = async (url) => {
      if (String(url).endsWith("/assistant.threads.setStatus")) return Response.json({ ok: true });
      expect(String(url)).toBe("https://files.slack.com/original");
      return download();
    };
    const held = deferred();
    const queued: (() => Promise<void>)[] = [];
    const invocations: string[] = [];
    const slow: ToolRegistration<TSchema> = {
      name: "interruption_probe",
      description: "Restart fixture",
      parameters: Type.Object({}),
      execute: async (_args, _api, { abortSignal }) => {
        invocations.push(restarted ? "second" : "first");
        if (!restarted)
          await new Promise<void>((_resolve, reject) =>
            abortSignal?.addEventListener("abort", () => reject(new Error("store closed")), {
              once: true,
            }),
          );
        return { output: [{ type: "text", text: "ok" }], details: {} };
      },
    };
    const open = vi.spyOn(SessionStore, "open");
    async function start(installation?: string, peer?: string) {
      const journal = startTurnJournal(
        path,
        storedOfficeRecords(workspace.stateDir, installSessionStorage, workspace),
      );
      const pending: Promise<void>[] = [];
      let tick: (() => void) | undefined;
      const messages: ConversationMessage[] = [];
      const submissions: TurnSubmission[] = [];
      let connectLive!: ConnectNativeSource;
      const run = createConversationRuntime<VerifiedInteraction, Cause>(
        {
          models,
          ...services,
          runnerFactory: async (options) => {
            const agent = await localRunnerFactory(workspace, models, [
              () => ({
                tools: [
                  slow,
                  {
                    name: "after_resume",
                    description: "Read-only recovery fixture",
                    parameters: Type.Object({}),
                    execute: async () => {
                      invocations.push("fresh");
                      return { output: [{ type: "text" as const, text: "ok" }], details: {} };
                    },
                  },
                ],
                bindRun: () => {},
              }),
            ])(options);
            const call = agent.run.bind(agent);
            agent.run = (message, ...args) => {
              messages.push(message);
              submissions.push(args[2]);
              if (!restarted && fault === "file-registered")
                return held.promise.then(() => {
                  throw new Error("process closed");
                });
              return call(message, ...args);
            };
            return agent;
          },
        },
        (install) => {
          connectLive = (source) => {
            const issuer = createIdentity({
              evidence: source.evidence,
              hostRecords: journal.facts,
              clock: Date.now,
            });
            const native = source.recovery;
            return install({
              source:
                native && restarted && unavailable
                  ? {
                      ...source,
                      recovery: {
                        ...native,
                        async locate(...args) {
                          if (unavailable) {
                            unavailable = false;
                            throw Error("transient native lookup failure");
                          }
                          return native.locate(...args);
                        },
                      },
                    }
                  : source,
              installRegisteredTick(fn) {
                tick = fn;
              },
              journal,
              attestDM: issuer.attestDM,
              bindAdmission: issuer.bindAdmission,
              causeOwner: issuer.causeOwner,
              persistenceFor: issuer.persistenceFor,
              recoveryFor: issuer.recoveryFor,
              queue: (commit) => {
                if (!restarted && holdQueue) queued.push(commit);
                else {
                  const done = commit();
                  const observed = done.catch(() => {});
                  pending.push(restarted ? done : observed);
                }
              },
            });
          };
        },
      );
      const transport = new FakeSlackSocket();
      const web = fakeSlackWebApi(installation, peer);
      const reply = vi
        .spyOn(web.chat, "postMessage")
        .mockImplementation(async ({ channel }) => ({ ok: true, channel, ts: eventTs() }));
      const listener = new SlackMessagingBot(run, {
        connectPublic: publicTo(run),
        installIntake: slackTestIntake(workspace),
        receiptJournal: slackReceiptJournal(workspace.stateDir),
        connectLive,
        socket: transport,
        webApi: web,
        fetch: nativeFetch,
        botToken: "test",
        appToken: "test",
      });
      await startAfterEpoch(listener);
      if (restarted) await Promise.all(pending);
      return {
        listener,
        transport,
        messages,
        submissions,
        journal,
        reply,
        web,
        async retryLookup() {
          expect(tick).toBeDefined();
          tick!();
          tick!();
          await Promise.all(pending);
        },
        async close() {
          await listener.stop();
          journal.close();
          await Promise.all(pending);
          await run.shutdown();
        },
      };
    }
    const first = await start();
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("interruption_probe", {}), { stopReason: "toolUse" }),
    ]);
    const occurrence = {
      subtype: file ? "file_share" : undefined,
      thread_ts: file ? "100.1" : undefined,
      files: file
        ? [
            {
              id: "F1",
              name: "original.txt",
              url_private_download: "https://files.slack.com/original",
            },
          ]
        : undefined,
      text: "inspect",
      channel: "D123",
      channel_type: "im",
      user: "U1",
      ts: eventTs(),
    };
    await first.transport.deliver("message", occurrence);
    if (file) expect(download).toHaveBeenCalledTimes(1);
    if (holdQueue || fault === "file-registered") {
      if (holdQueue) {
        expect(queued).toHaveLength(1);
        expect(first.messages).toHaveLength(0);
      } else {
        await vi.waitFor(() => expect(first.submissions[0]?.taskFence?.current()).toBe(true));
      }
      first.journal.close();
      held.resolve();
      await first.close();
      restarted = true;
      if (fault === "file-queued-foreign") {
        for (const [installation, peer] of [
          ["T2", "U1"],
          ["T1", "U2"],
          ["T2", "U1"],
        ]) {
          const foreign = await start(installation, peer);
          try {
            expect(foreign.reply).not.toHaveBeenCalled();
            expect(foreign.messages).toEqual([]);
          } finally {
            await foreign.close();
          }
        }
      }
      const second = await start();
      try {
        await queued[0]?.();
        await second.transport.deliver("message", occurrence);
        if (fault === "file-queued-outage") {
          expect(second.reply).not.toHaveBeenCalled();
          const info = vi
            .spyOn(second.web.conversations, "info")
            .mockImplementation(fakeSlackWebApi("T1", "U2").conversations.info);
          vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
          try {
            await second.retryLookup();
            expect(info).toHaveBeenCalled();
            expect(second.reply).not.toHaveBeenCalled();
            info.mockRestore();
            await vi.advanceTimersByTimeAsync(30_000);
          } finally {
            vi.useRealTimers();
          }
        }
        const notice =
          "I couldn't confirm the outcome of your file request. Do not repeat it until you've checked the original conversation and any requested actions.";
        expect(second.reply.mock.calls).toEqual([
          [
            {
              channel: "D123",
              thread_ts: "100.1",
              text: notice,
              blocks: [{ type: "markdown", text: notice }],
            },
          ],
        ]);
        expect(second.messages).toEqual([]);
        expect(faux.state.callCount).toBe(0);
        expect(download).toHaveBeenCalledTimes(1);
      } finally {
        await second.close();
      }
      const last = await start();
      try {
        expect(last.reply).not.toHaveBeenCalled();
      } finally {
        await last.close();
      }
      return;
    }
    await vi.waitFor(() => expect(invocations).toEqual(["first"]));
    const original = first.messages[0]!;
    expect(original).not.toHaveProperty("personal");
    expect(original).not.toHaveProperty("taskFence");
    const evidence = new DatabaseSync(path, { readOnly: true });
    try {
      expect(
        evidence
          .prepare("SELECT json_extract(anchor,'$.ownerUserId') AS owner FROM turns WHERE work=?")
          .get(original.requestId!),
      ).toEqual({ owner: "U1" });
    } finally {
      evidence.close();
    }
    expect(first.submissions[0]?.taskFence?.current()).toBe(true);
    if (file) {
      expect(original.attachments).toHaveLength(1);
      const ref = original.attachments![0]!.workspaceFile;
      expect(readFileSync(join(workspace.office(original.address).dir, ref), "utf8")).toBe(
        "original file contents",
      );
      const transcript = JSON.stringify(await (await open.mock.results.at(-1)!.value).getEntries());
      expect(transcript).toContain(ref);
      expect(transcript).toContain("inspect");
    }
    first.journal.close();
    await (await open.mock.results.at(-1)!.value).close();
    await first.close();
    expect(first.submissions[0]?.taskFence?.current()).toBe(false);
    if (fault !== "matching" && fault !== "refused-resume" && !file) {
      const db = new DatabaseSync(path);
      try {
        if (fault === "wrong-instance")
          db.exec("UPDATE pi_sessions SET instance='different-instance'");
        if (fault === "retired") db.exec("UPDATE turns SET settled=1");
        if (fault === "missing") db.exec("DELETE FROM turns");
        if (fault === "wrong-work")
          db.exec(
            `BEGIN; UPDATE turns SET work='different-work',anchor=json_set(anchor,'$.workId','different-work'); UPDATE receipts SET work='different-work',original=json_set(original,'$.workId','different-work'); UPDATE inputs SET work='different-work'; UPDATE pi_sessions SET work='different-work';COMMIT;`,
          );
      } finally {
        db.close();
      }
    }
    restarted = true;
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("after_resume", {}), { stopReason: "toolUse" }),
      fauxAssistantMessage("recovered result"),
    ]);
    if (fault === "refused-resume")
      vi.spyOn(SessionStore.prototype, "continueInterruptedRun").mockResolvedValueOnce(undefined);
    const second = await start();
    try {
      if (file) {
        await second.transport.deliver("message", occurrence);
        expect(download).toHaveBeenCalledTimes(1);
      }
      if (fault === "file-accepted-outage") {
        expect(second.messages).toHaveLength(0);
        await second.retryLookup();
      }
      if (fault === "refused-resume") {
        expect(second.reply).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            channel: "D123",
            text: expect.stringContaining("could not safely resume"),
          }),
        );
        expect(invocations).toEqual(["first"]);
        return;
      }
      if (fault !== "matching" && !file) {
        expect(second.messages).toHaveLength(0);
        expect(second.reply).not.toHaveBeenCalled();
        return;
      }
      expect(invocations).toEqual(["first", "fresh"]);
      expect(second.messages).toHaveLength(1);
      expect(second.messages[0]?.requestId).toBe(original.requestId);
      expect(second.messages[0]).not.toHaveProperty("personal");
      expect(second.submissions[0]?.taskFence?.current()).toBe(false);
      expect(second.reply).toHaveBeenCalledTimes(1);
    } finally {
      await second.close();
    }
    const last = await start();
    try {
      expect(last.messages).toHaveLength(0);
      expect(last.reply).not.toHaveBeenCalled();
    } finally {
      await last.close();
    }
  },
);

test.each(["input and attachment", "reply destination"] as const)(
  "parent-compatible substitution: %s",
  async (substitution) => {
    const run = runtime.handleEvent.bind(runtime);
    const entry = vi.spyOn(runtime, "handleEvent").mockResolvedValue(undefined);
    await dm("first");
    await dm("second");
    await vi.waitFor(() => expect(entry).toHaveBeenCalledTimes(2));
    const [original] = entry.mock.calls[0]!;
    const [other, , otherContext] = entry.mock.calls[1]!;
    const actual = Object.freeze({}) as VerifiedInteraction;
    testInteractions.set(actual, {
      office: original.address,
      installation: "T1",
      user: "U1",
      peer: "U1",
      kind: "direct",
      occurrence: original.ts,
      origin: "own_message",
    });
    const pair = { cause: identity.attestDM(actual), binding: identity.bindAdmission(actual) };
    expect(pair.binding.admits(pair.cause)).toBe(true);
    const carrier = Object.assign(bot, { admissionOf: () => pair });
    if (substitution === "reply destination") {
      const responses: string[] = [];
      await run({ ...other, text: "/admin" }, carrier, {
        ...otherContext,
        responder: {
          ...otherContext.responder,
          respondDiagnostic: async (text) => {
            responses.push(text);
          },
        },
      });
      expect(responses.join("\n")).not.toContain("/admin?token=");
      return;
    }
    faux.setResponses([fauxAssistantMessage("done")]);
    const message = {
      ...otherContext.message,
      attachments: [
        {
          name: "report.pdf",
          workspaceFile: "other-receipt-report.pdf",
          localPath: "other-receipt-report.pdf",
        },
      ],
    };
    await run(original, carrier, { ...otherContext, message });
    expect(ranMessages.at(-1)?.text).toBe(otherContext.message.text);
    expect(ranMessages.at(-1)).not.toHaveProperty("personal");
  },
);

const THREAD = "100.1";
async function startRun(thread_ts?: string) {
  await dm("investigate this", thread_ts);
  await vi.waitFor(() => expect(trace).toContain("tool:start"));
}

test("slow stop acknowledgement is finalized even when the run settles before its id arrives", async () => {
  faux.setResponses([callHold()]);
  await startRun(THREAD);
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  vi.mocked(bot.postMessage).mockImplementation(async (_channel, text) => {
    if (text.includes("Stopping")) {
      await gate;
      return "STOP_ACK";
    }
    return eventTs();
  });
  const stop = runtime.handleStop(createOfficeAddress("slack", "D123"), `D123:${THREAD}`, bot);
  try {
    await vi.waitFor(() => expect(runtime.getRunningSessions()).toHaveLength(0));
  } finally {
    release();
    await stop;
  }
  expect(bot.updateMessage).toHaveBeenCalledWith(
    "D123",
    "STOP_ACK",
    expect.stringContaining("Stopped"),
  );
});

test("thread stop posts and updates the platform acknowledgement without recording either status", async () => {
  faux.setResponses([callHold()]);
  await startRun(THREAD);
  const office = workspace.office(createOfficeAddress("slack", "D123"));
  vi.mocked(bot.postMessage).mockResolvedValueOnce("STOP_ACK");
  const stop = runtime.handleStop(
    createOfficeAddress("slack", "D123"),
    `D123:${THREAD}`,
    bot,
    THREAD,
  );
  await vi.waitFor(() => expect(runtime.getRunningSessions()).toHaveLength(0));
  await stop;
  expect(bot.postMessage).toHaveBeenCalledWith("D123", expect.stringContaining("Stopping"), THREAD);
  expect(bot.updateMessage).toHaveBeenCalledWith(
    "D123",
    "STOP_ACK",
    expect.stringContaining("Stopped"),
  );
  const history = existsSync(office.logPath) ? readFileSync(office.logPath, "utf8") : "";
  expect(history).not.toContain("Stopping");
  expect(history).not.toContain("Stopped");
});

test("stop during final presentation settles its acknowledgement even after Pi completed", async () => {
  faux.setResponses([callHold(), fauxAssistantMessage("FINISHED_TEXT")]);
  await startRun(THREAD);
  const presenting = deferred();
  const releasePresentation = deferred();
  vi.mocked(bot.updateMessage).mockImplementation(async (_channel, _ts, text) => {
    if (text.includes("FINISHED_TEXT")) {
      presenting.resolve();
      await releasePresentation.promise;
    }
  });
  hold.resolve();
  await presenting.promise;
  vi.mocked(bot.postMessage).mockResolvedValue("FINAL_STOP_ACK");
  const stop = runtime.handleStop(createOfficeAddress("slack", "D123"), `D123:${THREAD}`, bot);
  try {
    await vi.waitFor(() =>
      expect(bot.postMessage).toHaveBeenCalledWith("D123", expect.stringContaining("Stopping")),
    );
  } finally {
    releasePresentation.resolve();
    await stop;
  }
  expect(bot.updateMessage).toHaveBeenCalledWith(
    "D123",
    "FINAL_STOP_ACK",
    expect.stringContaining("Stopped"),
  );
});

test("thread stop keeps acknowledgement and settlement in the thread", async () => {
  faux.setResponses([callHold()]);
  await startRun(THREAD);
  await dm("stop", THREAD);
  await vi.waitFor(() => expect(runtime.getRunningSessions()).toHaveLength(0));
  expect(aborted).toBe(true);
  expect(bot.postMessage).toHaveBeenCalledWith("D123", expect.stringContaining("Stopping"), THREAD);
  expect(
    vi.mocked(bot.postMessage).mock.calls.filter((c) => !c[2] && /Stopp/.test(c[1])),
  ).toHaveLength(0);
});

test("shared-channel bare thread stop reaches control intake and never replies top-level", async () => {
  faux.setResponses([callHold()]);
  await socket.deliver("message", {
    text: "<@BOT> wait",
    channel: "C123",
    user: "U1",
    ts: eventTs(),
    thread_ts: THREAD,
  });
  await vi.waitFor(() => expect(trace).toContain("tool:start"));
  await socket.deliver("message", {
    text: "stop",
    channel: "C123",
    user: "U1",
    ts: eventTs(),
    thread_ts: THREAD,
    channel_type: "channel",
  });
  await vi.waitFor(() => expect(runtime.getRunningSessions()).toHaveLength(0));
  expect(aborted).toBe(true);
  expect(bot.postMessage).toHaveBeenCalledWith("C123", expect.stringContaining("Stopping"), THREAD);
  expect(
    vi.mocked(bot.postMessage).mock.calls.filter((c) => !c[2] && /Stopp/.test(c[1])),
  ).toHaveLength(0);
});

test("stop during runner preparation prevents provider and tool execution", async () => {
  faux.setResponses([callHold(), fauxAssistantMessage("done")]);
  await startRun(THREAD);
  hold.resolve();
  await vi.waitFor(() => expect(runtime.getRunningSessions()).toHaveLength(0));
  const preparing = deferred();
  const release = deferred();
  beforePromptPayload.mockImplementationOnce(async () => {
    preparing.resolve();
    await release.promise;
  });
  faux.setResponses([fauxAssistantMessage("SHOULD_NOT_RUN")]);
  await dm("continue with work", THREAD);
  await preparing.promise;
  const stop = runtime.handleStop(
    createOfficeAddress("slack", "D123"),
    `D123:${THREAD}`,
    bot,
    THREAD,
  );
  release.resolve();
  await stop;
  expect(faux.state.callCount).toBe(2);
});

test("long work asked at the top level runs in that conversation, and the next message waits for it", async () => {
  let offered: string[] = [];
  faux.setResponses([
    (context) => {
      offered = getCurrentTools(context.messages).map((tool) => tool.name);
      return callHold();
    },
    fauxAssistantMessage("work finished"),
    (context) => {
      expect(JSON.stringify(context.messages)).toContain("好了嗎");
      return fauxAssistantMessage("yes, it finished");
    },
  ]);
  await startRun();
  expect(offered).not.toContain("start_task");
  expect(offered).not.toContain("task_status");
  expect(runtime.getRunningSessions().map((s) => s.sessionKey)).toEqual(["D123"]);

  await vi.waitFor(() => expect(trace.filter((line) => line.startsWith("post:"))).toHaveLength(1));
  await dm("好了嗎？");
  expect(faux.state.callCount).toBe(1);
  expect(trace.filter((line) => line.startsWith("post:"))).toHaveLength(1);
  hold.resolve();

  await vi.waitFor(() =>
    expect(trace.some((line) => line.includes("yes, it finished"))).toBe(true),
  );
  const lines = trace.join("\n");
  expect(lines.indexOf("work finished")).toBeLessThan(lines.indexOf("yes, it finished"));
  expect(trace.some((line) => line.includes("<@U1>"))).toBe(false);
});

const dmOffice = () => workspace.office(createOfficeAddress("slack", "D123"));

async function interruptRun(
  sessionKey: string,
  cause: Record<string, string> = { messageId: "1.000001", userId: "U1" },
): Promise<void> {
  const office = dmOffice();
  office.ensure();
  appendFileSync(
    office.logPath,
    `${JSON.stringify({ date: new Date().toISOString(), ts: "1.000001", user: "U1", userName: "u1", text: "investigate", isMessagingBot: false, sessionKey })}\n`,
  );
  const store = await SessionStore.open(office, sessionKey);
  await store.appendCustomEntry(RUN_CAUSE_CUSTOM_TYPE, cause);
  let toolStarted!: () => void;
  const toolRunning = new Promise<void>((resolve) => (toolStarted = resolve));
  const slow: ToolRegistration = {
    name: "slow",
    description: "Runs until the store closes",
    parameters: Type.Object({}),
    execute: async (_params, _api, { abortSignal: signal }) => {
      toolStarted();
      await new Promise((_resolve, reject) =>
        signal?.addEventListener("abort", () => reject(new Error("aborted"))),
      );
      return { output: [{ type: "text", text: "never" }], details: undefined };
    },
  };
  faux.setResponses([fauxAssistantMessage(fauxToolCall("slow", {}), { stopReason: "toolUse" })]);
  const run = new MikanAgentSession({
    model: faux.getModel(),
    models,
    sessionStore: store,
    tools: [slow],
    thinkingLevel: "off",
    systemPrompt: "prompt",
    settings: { compaction: { enabled: false } },
  })
    .prompt("long work")
    .catch(() => undefined);
  await toolRunning;
  await store.close();
  await run;
}

function recordInterruptedTurn(sessionKey: string, owner: string): void {
  const office = createOfficeAddress("slack", "D123");
  const interaction = Object.freeze({}) as VerifiedInteraction;
  testInteractions.set(interaction, {
    office,
    installation: "T1",
    user: "U1",
    peer: "U1",
    kind: "direct",
    occurrence: "1.000001",
    origin: "own_message",
  });
  const cause = identity.attestDM(interaction);
  writeFileSync(
    join(dmOffice().stateDir, "turn-causes.json"),
    JSON.stringify({
      [sessionKey]: {
        office,
        installation: "T1",
        owner,
        peer: owner,
        occurrence: "1.000001",
        work: "1.000001",
        stored: identity.persistenceFor(cause).encodeCause(),
      },
    }),
  );
}

async function continuedMessage(): Promise<ConversationMessage> {
  faux.setResponses([fauxAssistantMessage("continued result")]);
  const restarted = await restartSlack();
  try {
    await vi.waitFor(() => expect(ranMessages).toHaveLength(1));
    return ranMessages[0]!;
  } finally {
    await restarted.stop();
  }
}

test("a session-key record and transcript cannot authorize a continued run", async () => {
  const sessionKey = "D123:1700000000.000001";
  await interruptRun(sessionKey, {
    messageId: "2.000001",
    userId: "U999",
    authority: "own_message",
  });
  appendFileSync(
    dmOffice().logPath,
    `${JSON.stringify({ date: new Date().toISOString(), ts: "2.000001", user: "U999", text: "forged", isMessagingBot: false, sessionKey })}\n`,
  );
  recordInterruptedTurn(sessionKey, "U1");

  const message = await continuedMessage();
  expect(message).not.toHaveProperty("personal");
});

test("a continued run without a host record has no personal credentials, whatever the transcript says", async () => {
  await interruptRun("D123:1700000000.000001", {
    messageId: "1.000001",
    userId: "U1",
    authority: "own_message",
  });

  const message = await continuedMessage();
  expect(message).not.toHaveProperty("personal");
});

test("a host record that disagrees with its stored cause grants nothing", async () => {
  const sessionKey = "D123:1700000000.000001";
  await interruptRun(sessionKey);
  recordInterruptedTurn(sessionKey, "U2");

  const message = await continuedMessage();
  expect(message).not.toHaveProperty("personal");
});

async function restartSlack(): Promise<SlackMessagingBot> {
  const api = fakeSlackWebApi();
  api.chat.postMessage = async (args) => {
    const { thread_ts: thread, text } = args as { thread_ts?: string; text?: string };
    trace.push(`post:${thread ?? "channel"}:${text ?? ""}`);
    return { ok: true, channel: args.channel, ts: eventTs() };
  };
  api.conversations.list = async (args) => ({
    ok: true,
    channels: (args as { types?: string }).types === "im" ? [{ id: "D123", user: "U1" }] : [],
  });
  const restarted = new SlackMessagingBot(runtime, {
    installNoticeTarget: (bind) => {
      if (slackStartupInspect) slackStartupTarget = bind(slackStartupInspect);
    },
    connectPublic: publicTo(runtime),
    appToken: "test",
    botToken: "test",
    installIntake: slackTestIntake(workspace),
    receiptJournal: slackReceiptJournal(workspace.stateDir),
    webApi: api,
    socket: new FakeSlackSocket(),
  });
  vi.spyOn(restarted, "postMessage").mockImplementation(async (_c, text, thread) => {
    trace.push(`post:${thread ?? "channel"}:${text}`);
    return eventTs();
  });
  vi.spyOn(restarted, "updateMessage").mockImplementation(async (_c, ts, text) => {
    trace.push(`update:${ts}:${text}`);
  });
  vi.spyOn(restarted, "setAssistantStatus").mockResolvedValue(undefined);
  vi.spyOn(restarted, "tryReserveStreamStart").mockReturnValue(false);
  await restarted.start();
  await slackStartupReady();
  return restarted;
}

test("a thread run interrupted by a restart continues in its thread and finishes", async () => {
  await interruptRun("D123:1700000000.000001");
  let continuedWith = "";
  faux.setResponses([
    (context) => {
      continuedWith = JSON.stringify(context.messages);
      return fauxAssistantMessage("continued result");
    },
  ]);
  const restarted = await restartSlack();
  try {
    await vi.waitFor(() =>
      expect(trace.some((line) => line.includes("continued result"))).toBe(true),
    );
    expect(continuedWith).toContain("Tool slow was interrupted");
  } finally {
    await restarted.stop();
  }
});

test("a direct-message reply interrupted by a restart continues in the conversation", async () => {
  await interruptRun("D123");
  faux.setResponses([fauxAssistantMessage("continued reply")]);
  const restarted = await restartSlack();
  try {
    await vi.waitFor(() =>
      expect(trace.some((line) => line.includes("continued reply"))).toBe(true),
    );
    expect(trace.some((line) => line.startsWith("post:channel:"))).toBe(true);
  } finally {
    await restarted.stop();
  }
});

test("a restart with nothing interrupted continues nothing", async () => {
  await (await SessionStore.open(dmOffice(), "D123")).close();
  const restarted = await restartSlack();
  try {
    expect(faux.state.callCount).toBe(0);
  } finally {
    await restarted.stop();
  }
});

test("shutdown leaves a running Slack run for the next process instead of waiting for it", async () => {
  const open = vi.spyOn(SessionStore, "open");
  const drain = vi.spyOn(MessagingQueueMap.prototype, "close");
  faux.setResponses([callHold(), fauxAssistantMessage("done")]);
  try {
    await startRun();
    const startedAt = Date.now();
    await bot.stop();
    await runtime.shutdown(60_000);
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    expect(aborted).toBe(false);
    expect(trace).not.toContain("tool:end");
    expect(drain.mock.settledResults).toMatchObject([{ type: "incomplete" }]);
  } finally {
    if (!drain.mock.calls.length) await bot.stop();
    vi.mocked(bot.setAssistantStatus).mockClear();
    hold.resolve();
    await Promise.all(drain.mock.results.map((result) => result.value));
    for (const result of open.mock.results) {
      if (result.type === "return") await (await result.value).close();
    }
  }
  expect(drain.mock.settledResults).toMatchObject([{ type: "fulfilled" }]);
  expect(bot.setAssistantStatus).toHaveBeenCalledWith("D123", expect.any(String), "");
});

const TaskAnchorBeforeRemoval = defineTask<{ acknowledgement: string }, { phase: "done" }, null>({
  name: "mikan.task-anchor",
  version: 1,
  initial: () => ({ phase: "done" }),
  phases: {
    done: (_task, taskRuntime, taskContext) =>
      taskRuntime.commit(
        () => ({ status: "terminal", outcome: { status: "completed", result: null } }),
        taskContext,
      ),
  },
  abort: (_task, taskRuntime, taskContext) =>
    taskRuntime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), taskContext),
});
const SessionIndexBeforeRemoval = defineDoc<{
  sessions: Record<string, { conversationId: number; id: string; createdAt: number }>;
}>({
  kind: "mikan.sessions",
  version: 1,
  scope: "session",
  initial: () => ({ sessions: {} }),
  checkpointWhen: () => false,
});

async function writeFinishedTaskThread(root: string): Promise<void> {
  const office = dmOffice();
  office.ensure();
  const requester = await SessionStore.open(office, "D123");
  const attached = await requester.bindHarness({ models: models.models });
  attached.registry.install(
    defineExtension({ name: "mikan.task-anchors", tasks: [TaskAnchorBeforeRemoval] }),
  );
  const anchor = await attached.conversation.commit(async (tx) => {
    const taskId = await tx.createTask(
      TaskAnchorBeforeRemoval,
      { acknowledgement: "On it." },
      { ownership: { kind: "conversation" }, background: true },
    );
    const child = await tx.createConversation({ ownership: { kind: "task", taskId } });
    (await tx.doc(SessionIndexBeforeRemoval)).sessions[`D123:${root}`] = {
      conversationId: child.id,
      id: "00000000-0000-4000-8000-000000000001",
      createdAt: Date.now(),
    };
    return taskId;
  }, BACKGROUND_CONTEXT);
  await attached.harness.waitForTask(anchor, BACKGROUND_CONTEXT);
  await requester.close();

  const thread = await SessionStore.open(office, `D123:${root}`);
  await thread.appendMessage({ role: "user", content: "LONG TASK CONTEXT", timestamp: 1 });
  await thread.appendCustomEntry("mikan.control_input", { messageId: "1.000002" });
  await thread.close();
}

test("a task thread written before task threads were removed is answered as an ordinary thread", async () => {
  const root = "1700000000.000001";
  await writeFinishedTaskThread(root);
  let seen = "";
  faux.setResponses([
    (context) => {
      seen = JSON.stringify(context.messages);
      return fauxAssistantMessage("it finished earlier");
    },
    fauxAssistantMessage("top-level answer"),
  ]);

  await dm("好了嗎？", root);
  await vi.waitFor(() =>
    expect(trace.some((line) => line.includes("it finished earlier"))).toBe(true),
  );
  await vi.waitFor(() => expect(runtime.getRunningSessions()).toHaveLength(0));
  expect(seen).toContain("LONG TASK CONTEXT");
  expect(seen).toContain("好了嗎");
  expect(trace.some((line) => line.startsWith(`post:${root}:`))).toBe(true);
  expect(trace.some((line) => line.includes("<@U1>"))).toBe(false);

  await dm("and a new question");
  await vi.waitFor(() =>
    expect(trace.some((line) => line.includes("top-level answer"))).toBe(true),
  );
  const requester = await SessionStore.inspect(dmOffice(), "D123");
  expect(JSON.stringify((await requester!.buildSessionContext()).messages)).not.toContain(
    "background task",
  );
  expect(await SessionStore.continueInterrupted(dmOffice())).toEqual([]);
});

import { isRecord } from "../unknown-values.js";
import { publicOfficeSnapshots } from "../office/public-snapshots.js";
import { materializeWorkspace } from "../office/projection.js";
import { installSessionStorage } from "../sessions/session-store.js";
import { publicOccurrenceFixture } from "./fixtures/public-occurrence.js";
import { ActorExecutionResolver } from "../sandbox/workspace-launch.js";
import { DockerContainerManager } from "../sandbox/provisioner.js";
import { createIdentity } from "../identity/index.js";
import { startTurnJournal } from "../runtime/turn-journal.js";
import { verifiedComputerAdmission } from "../runtime/live-receipts.js";
import type { ConnectNativeSource, PublicConnection } from "../adapters/types.js";
import { createRunner } from "../harness/runner.js";
import { createEventTool } from "../harness/tools/event.js";
import { OfficeEventStore } from "../events/index.js";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type MutableModels,
} from "@earendil-works/pi-ai";
import { SlackMessagingBot } from "../adapters/slack/bot.js";
import { createSlackToolPack } from "../adapters/slack/tool-pack.js";
import type {
  SlackSocketConnection,
  SlackSocketEventArgs,
  SlackWebApi,
} from "../adapters/slack/types.js";
import { MikanModels } from "../harness/models.js";
import { createConversationRuntime } from "../runtime/conversation-runtime.js";
import { createGlobalSettingsFile } from "../settings/index.js";
import { runtimeServices } from "./runtime-services.js";
import { createWorkspace, settingsStore, slackReceiptJournal } from "./workspace-fixture.js";

class FakeSlackSocket implements SlackSocketConnection {
  private readonly listeners = new Map<string, Array<(args: SlackSocketEventArgs) => unknown>>();

  on(event: string, listener: (args: SlackSocketEventArgs) => unknown): this {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
    return this;
  }

  async start(): Promise<void> {}

  async disconnect(): Promise<void> {}

  async deliver(event: string, args: Partial<SlackSocketEventArgs>): Promise<void> {
    args = { ...args, body: { team_id: "T1", ...(isRecord(args.body) ? args.body : {}) } };
    const full: SlackSocketEventArgs = { ack: async () => {}, ...args };
    await Promise.all((this.listeners.get(event) ?? []).map((listener) => listener(full)));
  }
}

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const ok = async () => ({ ok: true });
const POSTED_TS = "1700000000.000100";

test("a queued Slack button updates the original DM once after an intervening visibility change", async ({
  onTestFinished,
}) => {
  const buttonLookup = signal();
  const dmRunning = signal();
  const buttonCaptured = signal();
  let dmHasLaunched = false;
  let holdLookup = false;
  let revoked = false;
  const dir = mkdtempSync(join(tmpdir(), "mikan-blockkit-roundtrip-"));
  const stateDir = join(dir, "state");
  mkdirSync(stateDir, { mode: 0o700 });
  createGlobalSettingsFile(settingsStore(stateDir));
  writeFileSync(
    join(stateDir, "settings.json"),
    JSON.stringify({ llm: { provider: "faux", model: "faux-1", thinkingLevel: "off" } }),
  );
  const workspace = createWorkspace({ root: dir, stateDir });
  const models = MikanModels.create({ modelsJsonPath: join(stateDir, "models.json") });
  const faux = fauxProvider();
  (models.models as MutableModels).setProvider(faux.provider);
  const posted: Array<{ channel: string; text?: string; blocks?: unknown }> = [];
  const updated: Array<{ channel: string; ts: string; text?: string; blocks?: unknown }> = [];
  const webApi: SlackWebApi = {
    auth: { test: async () => ({ ok: true, user_id: "BOT", team_id: "T1" }) },
    chat: {
      postMessage: async (args) => {
        posted.push(args);
        return {
          ok: true,
          channel: args.channel,
          ts:
            posted.length === 1
              ? POSTED_TS
              : `1700000001.${String(posted.length).padStart(6, "0")}`,
        };
      },
      postEphemeral: ok,
      update: async (args) => {
        updated.push(args);
        return { ok: true };
      },
      delete: ok,
    },
    conversations: {
      open: ok,
      history: async () => ({ ok: true, messages: [] }),
      replies: async () => ({ ok: true, messages: [] }),
      list: async () => ({ ok: true, channels: [] }),
      info: async ({ channel }) => {
        if (channel === "D123")
          return { ok: true, channel: { id: channel, is_im: true, user: "U1" } };
        if (holdLookup) {
          holdLookup = false;
          buttonLookup.resolve();
          await dmRunning.promise;
        }
        return {
          ok: true,
          channel: {
            id: channel,
            context_team_id: "T1",
            is_channel: true,
            is_private: revoked,
            is_member: true,
          },
        };
      },
    },
    users: {
      info: async () => ({
        ok: true,
        user: { id: "U1", team_id: "T1", is_bot: false, is_app_user: false },
      }),
      list: async () => ({ ok: true, members: [] }),
    },
    reactions: { add: ok },
    files: { uploadV2: async () => ({ ok: true, files: [] }) },
    apiCall: ok,
  };
  const snapshots = publicOfficeSnapshots(workspace, (...args) => {
    if (dmHasLaunched) buttonCaptured.resolve();
    return installSessionStorage(...args);
  });
  await publicOccurrenceFixture(() => true, snapshots, "T1").receipt("C1", "1")();
  const journal = startTurnJournal(join(stateDir, "turns.sqlite"), snapshots.officeRecords);
  const manager = new DockerContainerManager("fixture");
  const launches: { publicMounts: number; computerAdmission: boolean }[] = [];
  vi.spyOn(manager, "provision").mockImplementation(async (_, opts) => {
    if (!opts?.projection || !opts.mounts) throw Error("Missing admitted launch plan");
    const computerAdmission = !!verifiedComputerAdmission(journal, opts.projection);
    if (!computerAdmission) {
      const plan = materializeWorkspace(opts.projection);
      expect(opts.mounts).toEqual(plan.officeMounts);
      expect(plan.readableConversationIds).toEqual(["D123"]);
    }
    launches.push({
      publicMounts: opts.mounts.filter((m) => m.target.startsWith("/workspace/public/")).length,
      computerAdmission,
    });
    return "fixture";
  });
  let connectLive!: ConnectNativeSource, connectPublic!: PublicConnection;
  let bot: SlackMessagingBot;
  const runtime = createConversationRuntime(
    {
      models,
      ...runtimeServices(stateDir),
      runnerFactory: ({ address, ...input }) => {
        const office = workspace.office(address);
        const execution = new ActorExecutionResolver(manager).session(address, manager);
        return createRunner({
          ...input,
          office,
          models,
          eventTool: createEventTool(new OfficeEventStore(office.eventFiles())),
          execution,
          platformToolPackFactories: [
            (invocation) =>
              createSlackToolPack(
                {
                  postBlocks: async (store, { text, blocks }) => {
                    const ts = await bot.postToolBlocks(store, text, blocks);
                    return { ts };
                  },
                  updateBlocks: async (store, { ts, text, blocks }) => {
                    await bot.updateToolBlocks(store, ts, text, blocks);
                  },
                  resolveMentions: (text) => bot.resolveMentions(text),
                },
                invocation,
              ),
          ],
        });
      },
    },
    (install) => {
      connectLive = (native) => {
        const source = { ...native, evidence: snapshots.nativeIngress(native.evidence) };
        return install({
          source,
          journal,
          ...createIdentity({
            evidence: source.evidence,
            hostRecords: journal.facts,
            clock: Date.now,
          }),
          queue: (commit) => {
            void commit();
          },
        });
      };
    },
    (install) => {
      connectPublic = (source) =>
        install(
          snapshots.nativeIngress(source.lookup),
          journal.claimPublic,
          snapshots.officeRecords,
          journal.publicFailure,
        );
    },
  );
  const socket = new FakeSlackSocket();
  bot = new SlackMessagingBot(runtime, {
    connectPublic,
    connectLive,
    installPublicVisibility: snapshots.installSlack,
    installReplyHistory: snapshots.installSlackReply,
    installIntake: snapshots.installSlackIntake,
    appToken: "test",
    botToken: "test",
    receiptJournal: slackReceiptJournal(workspace.stateDir),
    webApi,
    fetch: async () => Response.json({ ok: true }),
    socket,
  });
  const now = vi.spyOn(Date, "now").mockReturnValue(0);
  try {
    await bot.start();
  } finally {
    now.mockRestore();
  }
  vi.spyOn(bot, "setAssistantStatus").mockResolvedValue(undefined);
  vi.spyOn(bot, "tryReserveStreamStart").mockReturnValue(false);
  onTestFinished(async () => {
    await bot.stop();
    await runtime.shutdown();
    journal.close();
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  const idle = () =>
    vi.waitFor(() => expect(runtime.getRunningSessions()).toHaveLength(0), { timeout: 10_000 });

  let clickSeen = "";
  faux.setResponses([
    fauxAssistantMessage(
      fauxToolCall("slack_blockkit", {
        label: "Ask",
        text: "Deploy **v2**? oct_SYNTHETIC_ONLY",
        buttons: [
          { text: "Approve", value: "yes", style: "primary" },
          { text: "Reject", value: "no" },
        ],
      }),
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("asked"),
    async (context) => {
      expect(JSON.stringify(context.messages.at(-1))).toContain("Answer this first");
      dmHasLaunched = true;
      dmRunning.resolve();
      await buttonCaptured.promise;
      revoked = true;
      await socket.deliver("message", {
        event: { type: "message", subtype: "message_changed", channel: "D123" },
      });
      return fauxAssistantMessage("Ordinary answer");
    },
    (context) => {
      clickSeen = JSON.stringify(context.messages.findLast((message) => message.role === "user"));
      return fauxAssistantMessage(
        fauxToolCall("slack_blockkit", {
          label: "Close",
          text: "Approved. oct_SYNTHETIC_ONLY",
          buttons: [],
          update_ts: POSTED_TS,
        }),
        { stopReason: "toolUse" },
      );
    },
    fauxAssistantMessage("closed"),
  ]);

  await socket.deliver("message", {
    event: {
      type: "message",
      text: "ask me",
      channel: "D123",
      user: "U1",
      ts: "1700000000.000001",
      channel_type: "im",
    },
  });
  await vi.waitFor(() => expect(posted.some((m) => m.blocks)).toBe(true), { timeout: 10_000 });
  await idle();
  expect(posted[0]?.text).toBe("Deploy v2? [REDACTED]");
  expect(posted[0]?.blocks).toEqual([
    { type: "markdown", text: "Deploy **v2**? [REDACTED]" },
    {
      type: "actions",
      elements: [
        {
          type: "button",
          action_id: "button_1",
          text: { type: "plain_text", text: "Approve" },
          value: "yes",
          style: "primary",
        },
        {
          type: "button",
          action_id: "button_2",
          text: { type: "plain_text", text: "Reject" },
          value: "no",
        },
      ],
    },
  ]);

  const tap = (user: string) =>
    socket.deliver("block_actions", {
      body: {
        type: "block_actions",
        trigger_id: "approve-click-1",
        user: { id: user },
        container: { channel_id: "D123", message_ts: POSTED_TS },
        actions: [
          { type: "button", action_id: "button_1", value: "yes", action_ts: "1700000001.001001" },
        ],
      },
    });
  await tap("other");
  expect(faux.state.callCount).toBe(2);
  holdLookup = true;
  await tap("U1");
  await buttonLookup.promise;
  await socket.deliver("message", {
    event: {
      type: "message",
      text: "Answer this first",
      channel: "D123",
      user: "U1",
      ts: "1700000001.164001",
      channel_type: "im",
    },
  });
  await dmRunning.promise;
  await buttonCaptured.promise;
  const answers = () =>
    [...posted, ...updated]
      .filter((m) => m.text === "Approved. [REDACTED]" || m.text?.includes("retry"))
      .map((m) => m.text);
  await vi.waitFor(() => expect(answers()).not.toHaveLength(0));
  await idle();
  await tap("U1");
  await idle();
  expect(answers()).toEqual(["Approved. [REDACTED]"]);
  expect(posted.filter((m) => m.text === "Ordinary answer").map((m) => m.channel)).toEqual([
    "D123",
  ]);
  expect(faux.state.callCount).toBe(5);
  expect(launches).toEqual([
    { publicMounts: 1, computerAdmission: true },
    { publicMounts: 1, computerAdmission: true },
    { publicMounts: 0, computerAdmission: false },
  ]);

  const rows = readFileSync(
    createWorkspace({ root: dir, stateDir: join(dir, "state") }).office({
      platform: "slack",
      conversationId: "D123",
    }).logPath,
    "utf8",
  )
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .filter((row) => row.ts === POSTED_TS && row.isMessagingBot);
  expect(rows.map((row) => row.text)).toEqual([posted[0]!.text]);
  expect(rows[0]).not.toHaveProperty("slackBlocks");
  expect(clickSeen).toContain("[Slack action] button_1: yes");
  expect(updated.filter((m) => m.ts === POSTED_TS)).toEqual([
    expect.objectContaining({
      ts: POSTED_TS,
      channel: "D123",
      text: "Approved. [REDACTED]",
      blocks: [{ type: "markdown", text: "Approved. [REDACTED]" }],
    }),
  ]);
});

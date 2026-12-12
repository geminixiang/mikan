import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { SlackMessagingBot } from "../../../adapters/slack/bot.js";
import type { SlackSocketEventArgs, SlackWebApi } from "../../../adapters/slack/types.js";
import { publicOfficeSnapshots } from "../../../office/public-snapshots.js";
import { installSessionStorage } from "../../../sessions/session-store.js";
import { bindPublicRun } from "../../../runtime/public-occurrence.js";
import { createWorkspace, slackReceiptJournal } from "../../workspace-fixture.js";
import { receiptProbe } from "../../native-receipt-probe.js";
import { requireWitness, seed, type Seed } from "./oracle.js";
export async function slackFlow(root: string, seeds: Seed[]) {
  for (const occurrence of ["action_ts", "trigger_id"] as const)
    await slackClickFlow(mkdtempSync(join(root, "slack-")), seeds, occurrence);
}
async function slackClickFlow(root: string, seeds: Seed[], occurrence: "action_ts" | "trigger_id") {
  const mark = (name: string, value: string) => {
    seeds.push(seed(name, value));
    return value;
  };
  const hex = () => randomUUID().replaceAll("-", "");
  const trigger = () => `123456.234567.${hex()}`;
  const slash = mark("slash-trigger", trigger()),
    action = mark(
      occurrence === "trigger_id" ? "click-trigger-fallback" : "action-trigger",
      trigger(),
    ),
    response = mark("response-url", hex()),
    token = mark("payload-token", hex()),
    envelope = mark("socket-envelope", randomUUID());
  const extra = { response_url: `https://hooks.slack.com/commands/T1/123/${response}`, token };
  const probe = receiptProbe(root, true);
  const workspace = createWorkspace({
    root: join(root, "slack-work"),
    stateDir: join(root, "slack-state"),
  });
  const registry = publicOfficeSnapshots(workspace, installSessionStorage);
  const handlers = new Map<string, (p: SlackSocketEventArgs) => unknown>();
  let button: { value: string; action_id: string } | undefined;
  let postFails = false,
    postFailed = false,
    acks = 0,
    slashRuns = 0;
  const ok = async () => ({ ok: true });
  const web: SlackWebApi = {
    auth: { test: async () => ({ ok: true, user_id: "BOT", team_id: "T1" }) },
    chat: {
      postMessage: async (args) => {
        if (postFails) {
          postFailed = true;
          throw Error(`response failed: ${extra.response_url}`, { cause: Error(token) });
        }
        if ("blocks" in args && args.blocks) {
          const el = JSON.parse(JSON.stringify(args.blocks))[0]?.elements?.[0];
          if (typeof el?.value === "string")
            button = { value: mark("owner-button", el.value), action_id: el.action_id };
        }
        return { ok: true, channel: "D1", ts: "200.000001" };
      },
      postEphemeral: ok,
      update: ok,
      delete: ok,
    },
    conversations: {
      info: async ({ channel }: { channel: string }) => ({
        ok: true,
        channel: { id: channel, is_im: true, user: "U1" },
      }),
      open: ok,
      list: async () => ({ ok: true, channels: [] }),
      history: async () => ({ ok: true, messages: [] }),
      replies: async () => ({ ok: true, messages: [] }),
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
  const listener = new SlackMessagingBot(
    {
      isRunning: () => false,
      getRunningSessions: () => [],
      handleEvent: async () => {},
      handleStop: async () => {},
      forceStop: () => {},
    },
    {
      receiptJournal: slackReceiptJournal(workspace.stateDir),
      appToken: "test",
      botToken: "test",
      connectLive: probe.connect,
      webApi: web,
      installIntake: registry.installSlackIntake,
      connectPublic: ({ lookup }) =>
        bindPublicRun(
          registry.nativeIngress(lookup),
          async ({ event }) => {
            if (event.text === "/session") slashRuns++;
          },
          () => true,
        ),
      socket: { on: (k, cb) => handlers.set(k, cb), start: ok, disconnect: async () => {} },
    },
  );
  const ack = async () => {
    acks++;
  };
  try {
    await listener.start();
    const message = {
      type: "message",
      user: "U1",
      channel: "D1",
      channel_type: "im",
      ts: `${Math.floor(Date.now() / 1000) + 1}.000001`,
      text: "issue",
    };
    await handlers.get("message")!({ ack, body: { team_id: "T1", ...extra }, event: message });
    requireWitness(probe.commits.length === 1, "owner message queued");
    await probe.commits.shift()!();
    requireWitness(button, "owner button posted");
    const tap = {
      ...extra,
      type: "block_actions",
      trigger_id: action,
      team: { id: "T1" },
      user: { id: "U1" },
      channel: { id: "D1" },
      container: { channel_id: "D1", message_ts: "200.000001" },
      message: { ts: "200.000001" },
      actions: [
        {
          type: "button",
          ...button,
          ...(occurrence === "action_ts" ? { action_ts: "301.000001" } : {}),
        },
      ],
    };
    const click = handlers.get("block_actions")!;
    await click({ ack, body: { ...tap, user: { id: "U2" } } });
    requireWitness(!probe.commits.length, "foreign click denied");
    await click({ ack, body: tap });
    requireWitness(probe.commits.length === 1, `owner click accepted via ${occurrence}`);
    postFails = true;
    try {
      await probe.commits.shift()!();
    } catch {}
    postFails = false;
    requireWitness(postFailed && probe.runs.join(",") === "issue,approve", "action reply failure");
    await click({ ack, body: tap });
    requireWitness(!probe.commits.length, "owner click replay denied");
    const packet = {
      envelope_id: envelope,
      body: {
        team_id: "T1",
        user_id: "U1",
        channel_id: "D1",
        command: "/pi-session",
        trigger_id: slash,
        ...extra,
      },
      ack: async () => {
        acks++;
        throw Error(`socket ack refused ${envelope}`, { cause: Error(slash) });
      },
    };
    await handlers.get("slash_commands")!(packet);
    requireWitness(acks >= 4 && slashRuns === 1, "slash ack and dispatch");
  } finally {
    await listener.stop();
  }
}

import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test, expect, vi, onTestFinished } from "vitest";
import { listenSlackReceipts } from "../adapters/slack/live-receipts.js";
import { receiptProbe } from "./native-receipt-probe.js";
import type { SlackSocketEventArgs } from "../adapters/slack/types.js";

async function pendingProposal(thread?: string) {
  const root = mkdtempSync(join(tmpdir(), "mikan-owner-"));
  onTestFinished(() => rmSync(root, { force: true, recursive: true }));
  const probe = receiptProbe(root, true),
    listeners = new Map<string, (p: SlackSocketEventArgs) => unknown>();
  const ordinaryAction = vi.fn(async () => {}),
    post = vi.fn().mockResolvedValue({ ok: true, channel: "D1", ts: "200.000001" });
  const ephemeral = vi.fn().mockResolvedValue({ ok: true });
  const options = {
    ordinaryAction,
    socket: {
      on: (key: string, cb: (p: SlackSocketEventArgs) => unknown) => listeners.set(key, cb),
    },

    web: {
      auth: { test: async () => ({ ok: true, team_id: "acme", user_id: "bot" }) },
      conversations: {
        info: async ({ channel }: { channel: string }) => ({
          ok: true,
          channel: {
            id: channel,
            is_im: channel === "D1" || channel === "D2",
            user: channel === "D2" ? "other" : "owner",
          },
        }),
      },
      users: {
        info: async ({ user }: { user: string }) => ({
          ok: true,
          user: { id: user, team_id: "acme", is_bot: false, is_app_user: false },
        }),
      },
      chat: { postMessage: post, postEphemeral: ephemeral },
    },
  };
  await probe.connect(await listenSlackReceipts(options));
  const ack = async () => {};
  await listeners.get("message")!({
    ack,
    body: { team_id: "acme" },
    event: {
      type: "message",
      channel: "D1",
      channel_type: "im",
      user: "owner",
      ts: "100.000001",
      thread_ts: thread,
      text: "issue",
    },
  });
  await probe.commits.shift()!();
  expect(post).toHaveBeenCalledOnce();
  const button = post.mock.calls[0]![0].blocks[0].elements[0];
  const tap = {
    type: "block_actions",
    team: { id: "acme" },
    user: { id: "owner" },
    channel: { id: "D1" },
    container: { channel_id: "D1", message_ts: "200.000001", thread_ts: thread },
    message: { ts: "200.000001", thread_ts: thread },
    actions: [{ ...button, action_ts: "301.000001" }],
  };
  const click = listeners.get("block_actions")!;
  return { ack, button, click, ephemeral, ordinaryAction, post, probe, tap };
}

test.each([
  [undefined, "90.001", "90.001"],
  ["90.001", undefined, undefined],
  ["90.001", "91.001", "91.001"],
  ["90.001", "90.001", "91.001"],
  ["90.001", "91.001", "90.001"],
  [undefined, undefined, "91.001"],
] as const)(
  "Slack owner button rejects thread substitution #%# without consuming the original approval",
  async (original, containerThread, messageThread) => {
    const { ack, click, probe, ordinaryAction, tap } = await pendingProposal(original);
    await click({
      ack,
      body: {
        ...tap,
        container: { ...tap.container, thread_ts: containerThread },
        message: { ...tap.message, thread_ts: messageThread },
        actions: [{ ...tap.actions[0], action_ts: "300.000001" }],
      },
    });
    expect(probe.commits).toHaveLength(0);
    expect(ordinaryAction).not.toHaveBeenCalled();
    await click({ ack, body: tap });
    expect(probe.commits).toHaveLength(1);
    await probe.commits.shift()!();
    expect(probe.runs).toEqual(["issue", "approve"]);
  },
);

test("a forwarded proposal cannot be approved in a second verified DM, channel or workspace", async () => {
  const { ack, click, ephemeral, ordinaryAction, post, probe, tap } = await pendingProposal();
  for (const [channel, user, action_ts] of [
    ["D2", "other", "298.000001"],
    ["C1", "owner", "299.000001"],
  ] as const) {
    const forwardedAck = vi.fn(async () => {});
    await click({
      ack: forwardedAck,
      body: {
        ...tap,
        actions: [{ ...tap.actions[0], action_ts }],
        user: { id: user },
        channel: { id: channel },
        container: { ...tap.container, channel_id: channel },
      },
    });
    expect(forwardedAck).toHaveBeenCalledOnce();
    expect(probe.commits).toHaveLength(0);
  }
  await click({
    ack,
    body: {
      ...tap,
      team: { id: "another-workspace" },
      actions: [{ ...tap.actions[0], action_ts: "300.000001" }],
    },
  });
  expect(post).toHaveBeenCalledOnce();
  expect(probe.commits).toHaveLength(0);
  expect(ephemeral).not.toHaveBeenCalled();
  expect(ordinaryAction).not.toHaveBeenCalled();
  await click({ ack, body: tap });
  expect(probe.commits).toHaveLength(1);
  await probe.commits.shift()!();
  expect(probe.runs).toEqual(["issue", "approve"]);
});

test("Slack owner action uses the confirmed message and never falls through to public action logging", async () => {
  const { ack, button, click, ephemeral, ordinaryAction, probe, tap } = await pendingProposal();
  await click({ ack, body: { ...tap, user: { id: "other" } } });
  await click({
    ack,
    body: {
      ...tap,
      container: { channel_id: "D1", message_ts: "201.000001" },
      message: { ts: "201.000001" },
    },
  });
  expect(probe.commits).toHaveLength(0);
  await click({ ack, body: tap });
  await probe.commits.shift()!();
  expect(probe.runs).toEqual(["issue", "approve"]);
  expect(ephemeral).not.toHaveBeenCalled();
  await click({ ack, body: { ...tap, actions: [{ ...button, action_ts: "302.000001" }] } });
  expect(ephemeral).toHaveBeenCalledExactlyOnceWith({
    channel: "D1",
    user: "owner",
    thread_ts: undefined,
    text: "This button is no longer available. Ask me for a new proposal.",
  });
  expect(probe.commits).toHaveLength(0);
  expect(ordinaryAction).not.toHaveBeenCalled();
});

test("GitHub sign-in stays in the verified Slack DM thread and never routes clicks into chat", async () => {
  const listeners = new Map<string, (args: SlackSocketEventArgs) => unknown>();
  const ordinaryAction = vi.fn(async () => {});
  let peer = "owner";
  let direct = true;
  let current = true;
  const post = vi
    .fn()
    .mockResolvedValue({ ok: true, channel: "D1", ts: "102.1", message: { thread_ts: "100.1" } });
  const slack = await listenSlackReceipts({
    ordinaryAction,
    current: () => current,
    socket: { on: (key, cb) => listeners.set(key, cb) },
    web: {
      auth: { test: async () => ({ ok: true, team_id: "acme", user_id: "bot" }) },
      conversations: {
        info: async () => ({ ok: true, channel: { id: "D1", is_im: direct, user: peer } }),
      },
      users: {
        info: async () => ({
          ok: true,
          user: { id: peer, team_id: "acme", is_bot: false, is_app_user: false },
        }),
      },
      chat: { postMessage: post },
    },
  });
  let offer: ((url: string) => Promise<void>) | undefined;
  const intake = vi.fn(async (handle: Parameters<typeof slack.delivery>[0]) => {
    offer = slack.delivery(handle)?.offerGitHubLogin;
  });
  slack.install(intake);
  const message = listeners.get("message")!;
  const event = {
    type: "message",
    channel: "D1",
    channel_type: "im",
    thread_ts: "100.1",
    ts: "101.1",
    user: "owner",
    text: "Review my PRs",
  };
  const args = { ack: async () => {}, body: { team_id: "acme" }, event };
  await message({ ...args, event: { ...event, user: "other" } });
  expect(intake).not.toHaveBeenCalled();
  await message(args);
  if (!offer) throw Error("missing GitHub offer");
  const url = "https://example.invalid/enroll/test";
  peer = "other";
  await expect(offer(url)).rejects.toThrow();
  peer = "owner";
  direct = false;
  await expect(offer(url)).rejects.toThrow();
  current = false;
  direct = true;
  await expect(offer(url)).rejects.toThrow();
  expect(post).not.toHaveBeenCalled();
  current = true;
  await offer(url);
  expect(post).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ channel: "D1", thread_ts: "100.1" }),
  );
  const action = post.mock.calls[0]![0].blocks[1].elements[0];
  const ack = vi.fn(async () => {});
  await listeners.get("block_actions")!({
    ack,
    body: { type: "block_actions", actions: [action] },
  });
  expect(ack).toHaveBeenCalledOnce();
  expect(ordinaryAction).not.toHaveBeenCalled();
  expect(intake).toHaveBeenCalledOnce();
});

import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test, expect, vi, onTestFinished } from "vitest";
import { divertEnrollmentCommands, loginDecisionOf } from "../adapters/enrollment-commands.js";
import { enrollmentNoticeDelivery } from "../runtime/reply-outbox.js";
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

async function loginSlack() {
  const listeners = new Map<string, (args: SlackSocketEventArgs) => unknown>();
  const ordinaryAction = vi.fn(async () => {});
  const state = { peer: "owner", direct: true, current: true };
  const reply = vi.fn().mockResolvedValue({ ok: true, channel: "D1", ts: "103.1" });
  const ephemeral = vi.fn().mockResolvedValue({ ok: true });
  const post = vi
    .fn()
    .mockResolvedValue({ ok: true, channel: "D1", ts: "102.1", message: { thread_ts: "100.1" } });
  const slack = await listenSlackReceipts({
    ordinaryAction,
    current: () => state.current,
    socket: { on: (key, cb) => listeners.set(key, cb) },
    web: {
      auth: { test: async () => ({ ok: true, team_id: "acme", user_id: "bot" }) },
      conversations: {
        info: async () => ({
          ok: true,
          channel: { id: "D1", is_im: state.direct, user: state.peer },
        }),
      },
      users: {
        info: async () => ({
          ok: true,
          user: { id: state.peer, team_id: "acme", is_bot: false, is_app_user: false },
        }),
      },
      postOnce: post,
      chat: { postMessage: reply, postEphemeral: ephemeral },
    },
  });
  return { slack, state, post, reply, ephemeral, listeners, ordinaryAction };
}

test.each([
  ["github", "github", "Connect GitHub"],
  ["google_cloud", "login", "Connect Google Cloud"],
  ["googledrive", "login", "Connect Google Drive"],
  ["googlecloud", "login", "Connect “googlecloud”"],
  ["GitHub", "login", "Connect “GitHub”"],
  ["custom".repeat(20), "login", "Sign in"],
] as const)(
  "%s sign-in stays in the verified Slack DM thread and never routes clicks into chat",
  async (service, prefix, button) => {
    const { slack, state, post, reply, listeners, ordinaryAction } = await loginSlack();
    let offer: ((url: string, service: string) => Promise<void>) | undefined;
    const intake = vi.fn(async (handle: Parameters<typeof slack.delivery>[0]) => {
      offer = slack.delivery(handle)?.offerLogin;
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
    if (!offer) throw Error("missing login offer");
    const url = "https://example.invalid/enroll/test";
    state.peer = "other";
    await expect(offer(url, service)).rejects.toThrow();
    state.peer = "owner";
    state.direct = false;
    await expect(offer(url, service)).rejects.toThrow();
    state.current = false;
    state.direct = true;
    await expect(offer(url, service)).rejects.toThrow();
    expect(post).not.toHaveBeenCalled();
    state.current = true;
    await offer(url, service);
    expect(post).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ channel: "D1", thread_ts: "100.1" }),
    );
    const action = post.mock.calls[0]![0].blocks[1].elements[0];
    expect(action).toMatchObject({
      action_id: `mikan.${prefix}.signin`,
      text: { text: button },
      url,
    });
    expect(post.mock.calls[0]![0].text).not.toContain(url);
    if (button === "Sign in") expect(post.mock.calls[0]![0].text).toContain(service);
    expect(reply).not.toHaveBeenCalled();
    const ack = vi.fn(async () => {});
    await listeners.get("block_actions")!({
      ack,
      body: { type: "block_actions", actions: [action] },
    });
    expect(ack).toHaveBeenCalledOnce();
    expect(ordinaryAction).not.toHaveBeenCalled();
    expect(intake).toHaveBeenCalledOnce();
  },
);

const version = "11111111-1111-1111-1111-111111111111";
function confirmationNotice(service: string, account?: string) {
  return {
    id: "notice",
    text: "Fallback instructions",
    current: () => true,
    destination: {
      platform: "slack",
      installation: "acme",
      office: "D1",
      peer: "owner",
      thread: "100.1",
      occurrence: "slack:D1:101.1",
    },
    login: { service, account, version, claim: vi.fn(() => true), posted: vi.fn() },
  };
}

test.each([
  ["google_cloud", "Google Cloud", "owner@example.com", "login"],
  ["sentry", "Sentry", undefined, "login"],
  ["custom-id", "“custom-id”", "<@U1>", "login"],
  ["github", "GitHub", "owner", "github"],
  ["github", "GitHub", undefined, "github"],
] as const)(
  "%s confirmation #%# binds the decision to the verified DM, message and thread, not a Slack-provided service",
  async (service, label, account, prefix) => {
    const { slack, state, post, ephemeral, listeners, ordinaryAction } = await loginSlack();
    const notice = confirmationNotice(service, account);
    const ack = vi.fn();
    const outbox = enrollmentNoticeDelivery([slack.recovery])({
      next: vi.fn().mockReturnValueOnce(notice),
      ack,
    });
    onTestFinished(outbox.close);
    await outbox.retry();
    expect(notice.login.posted).toHaveBeenCalledExactlyOnceWith("102.1");
    expect(ack).toHaveBeenCalledExactlyOnceWith(notice.id);
    const card = post.mock.calls[0]![0];
    expect(card).toMatchObject({
      channel: "D1",
      thread_ts: "100.1",
      text: notice.text,
      mrkdwn: false,
      parse: "none",
      unfurl_links: false,
      unfurl_media: false,
    });
    const prompt = card.blocks[0].text;
    expect(prompt.type).toBe("plain_text");
    expect(prompt.text).toContain(label);
    if (account) expect(prompt.text).toContain(account);
    else expect(prompt.text).toContain("didn't identify the account");
    expect(prompt.text).not.toContain("undefined");
    const resume = service === "github" && account;
    const buttons = card.blocks[1].elements;
    expect(buttons).toMatchObject([
      {
        action_id: `mikan.${prefix}.confirm`,
        value: version,
        text: { text: resume ? "Confirm and continue" : "Confirm" },
      },
      { action_id: `mikan.${prefix}.cancel`, value: version },
    ]);
    if (service === "google_cloud") {
      for (const detail of [
        "every process",
        "hooks",
        "background",
        "operator-approved",
        "read",
        "Unlink",
        "cached",
      ])
        expect(prompt.text).toContain(detail);
    } else expect(prompt.text).not.toContain("Artifact Registry");
    if (!resume) expect(prompt.text).not.toContain("continue");
    if (service !== "github") expect(prompt.text).not.toContain("GitHub");
    const decide = vi.fn(async (actual: Parameters<typeof slack.delivery>[0]) => {
      const decision = loginDecisionOf(slack, actual);
      expect(decision).toStrictEqual({
        decision: decide.mock.calls.length === 1 ? "confirm" : "cancel",
        ...(service === "github" ? { service } : {}),
        version,
        installation: "acme",
        user: "owner",
        office: "D1",
        thread: "100.1",
        message: "102.1",
        occurrence: `button:D1:301.${decide.mock.calls.length}`,
      });
      return "Done";
    });
    const other = vi.fn(async () => {});
    divertEnrollmentCommands(slack, other, decide).install(other);
    const click = listeners.get("block_actions")!;
    const body = {
      type: "block_actions",
      team: { id: "acme" },
      user: { id: "owner" },
      channel: { id: "D1" },
      message: { ts: "102.1", thread_ts: "100.1" },
      container: { channel_id: "D1", message_ts: "102.1", thread_ts: "100.1" },
      actions: [{ ...buttons[0], service: "forged", action_ts: "301.1" }],
    };
    for (const override of [
      { user: { id: "other" } },
      { team: { id: "other" } },
      { channel: { id: "D2" } },
      { message: { ...body.message, ts: "101.1" } },
      { container: { ...body.container, thread_ts: "99.1" } },
      { actions: [{ ...body.actions[0], value: `github:${version}` }] },
    ])
      await click({ ack: async () => {}, body: { ...body, ...override } });
    state.current = false;
    await click({ ack: async () => {}, body });
    expect(decide).not.toHaveBeenCalled();
    state.current = true;
    await click({ ack: async () => {}, body });
    await click({
      ack: async () => {},
      body: { ...body, actions: [{ ...buttons[1], action_ts: "301.2" }] },
    });
    expect(decide).toHaveBeenCalledTimes(2);
    expect(ephemeral).toHaveBeenCalledWith({
      channel: "D1",
      user: "owner",
      thread_ts: "100.1",
      text: "Done",
    });
    expect(other).not.toHaveBeenCalled();
    expect(ordinaryAction).not.toHaveBeenCalled();
  },
);

test("an unacknowledged Slack confirmation falls back to instructions without repeating the buttons", async () => {
  const { slack, post, reply, state } = await loginSlack();
  const notice = confirmationNotice("sentry");
  notice.login.claim.mockReturnValueOnce(true).mockReturnValue(false);
  const ack = vi.fn();
  const next = vi.fn().mockReturnValueOnce(notice).mockReturnValueOnce(undefined);
  const outbox = enrollmentNoticeDelivery([slack.recovery])({ next, ack });
  onTestFinished(outbox.close);
  state.peer = "other";
  await outbox.retry();
  expect(notice.login.claim).not.toHaveBeenCalled();
  state.peer = "owner";
  post.mockResolvedValueOnce({
    ok: true,
    channel: "D1",
    ts: "102.1",
    message: { thread_ts: "99.1" },
  });
  next.mockReturnValueOnce(notice);
  await outbox.retry();
  expect(notice.login.posted).not.toHaveBeenCalled();
  expect(ack).not.toHaveBeenCalled();
  next.mockReturnValueOnce(notice);
  await outbox.retry();
  expect(post).toHaveBeenCalledOnce();
  expect(reply).toHaveBeenCalledExactlyOnceWith({
    channel: "D1",
    thread_ts: "100.1",
    text: notice.text,
  });
  expect(ack).toHaveBeenCalledExactlyOnceWith(notice.id);
});

import {
  checkOwnerTapFailure,
  checkPrivateRecovery,
  recoveryCases,
} from "./fixtures/private-recovery.js";
import { checkPlannedReply, type Boot } from "./fixtures/planned-private-reply.js";
import { generatedFileRuntime } from "./fixtures/generated-file-runtime.js";
import { replayProbe } from "./native-replay-probe.js";
import { bindPublicRun } from "../runtime/public-occurrence.js";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createWorkspace, settingsStore, slackReceiptJournal } from "./workspace-fixture.js";

const evaluateWithJevMock = vi.fn();
vi.mock("../harness/jev.js", async () => {
  const actual = await vi.importActual<typeof import("../harness/jev.js")>("../harness/jev.js");
  return { ...actual, evaluateWithJev: (...args: unknown[]) => evaluateWithJevMock(...args) };
});
import type { MessagingEventHandler } from "../runtime/types.js";
import { createOfficeAddress } from "../office/index.js";
import type { Workspace } from "../office/types.js";
import { receiptProbe } from "./native-receipt-probe.js";
import type { ConnectNativeSource } from "../adapters/types.js";
import { SlackMessagingBot } from "../adapters/slack/bot.js";
import type {
  SlackRawMessage,
  SlackSocketConnection,
  SlackSocketEventArgs,
  SlackWebApi,
} from "../adapters/slack/types.js";
import { createGlobalSettingsFile, setSlackConversationAutoReply } from "../settings/index.js";
import { SessionStore, installSessionStorage } from "../sessions/session-store.js";
import { publicOfficeSnapshots } from "../office/public-snapshots.js";

const CHANNEL = "C0123456789";
const BOT = "UBOT";

class FakeSlackSocket implements SlackSocketConnection {
  private readonly listeners = new Map<string, Array<(args: SlackSocketEventArgs) => unknown>>();
  on(event: string, listener: (args: SlackSocketEventArgs) => unknown): this {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
    return this;
  }
  async start(): Promise<void> {}
  async disconnect(): Promise<void> {}
  deliver(event: string, args: Omit<SlackSocketEventArgs, "ack">) {
    const ack = vi.fn(async () => {});
    const done = Promise.all(
      (this.listeners.get(event) ?? []).map((listener) =>
        listener({ body: { team_id: "T1" }, ...args, ack }),
      ),
    );
    return { ack, done };
  }
}

function makeHandler(): MessagingEventHandler {
  return {
    isRunning: vi.fn().mockReturnValue(false),
    getRunningSessions: vi.fn().mockReturnValue([]),
    handleEvent: vi.fn(),
    handleStop: vi.fn(),
    forceStop: vi.fn(),
  };
}

let dir: string;
let workspace: Workspace;
let slack: SlackRawMessage[];
let bots: SlackMessagingBot[];
let seq: number;
let claims: ReturnType<typeof replayProbe>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mikan-slack-input-"));
  const stateDir = join(dir, "state");
  mkdirSync(stateDir);
  createGlobalSettingsFile(settingsStore(stateDir));
  workspace = createWorkspace({ root: join(dir, "ws"), stateDir });
  slack = [];
  bots = [];
  seq = 0;
  claims = replayProbe(workspace.stateDir, makeHandler());
  evaluateWithJevMock.mockReset();
});

afterEach(async () => {
  await Promise.all(bots.map((bot) => bot.stop()));
  claims.close();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const office = () => workspace.office(createOfficeAddress("slack", CHANNEL));

function recordPreviousInstallation() {
  const current = office();
  writeFileSync(
    join(workspace.stateDir, "office-installations", current.key),
    JSON.stringify({ office: current.address, installation: "T1", kind: "shared" }),
    { mode: 0o600 },
  );
}

function ago(seconds: number): string {
  seq += 1;
  return `${(Date.now() / 1000 - seconds).toFixed(3)}${String(seq).padStart(3, "0")}`;
}

function said(message: SlackRawMessage): SlackRawMessage {
  slack.push(message);
  return message;
}

const mention = (text: string, ts = ago(0), thread_ts?: string): SlackRawMessage =>
  said({ ts, user: "U1", text: `<@${BOT}> ${text}`, thread_ts });

const within = (ts: string | undefined, oldest?: string, latest?: string, inclusive?: boolean) =>
  ts !== undefined &&
  (oldest === undefined || Number(ts) > Number(oldest) || (!!inclusive && ts === oldest)) &&
  (latest === undefined || Number(ts) < Number(latest));

function fakeWebApi(): SlackWebApi {
  const ok = vi.fn(async () => ({ ok: true }));
  return {
    auth: { test: vi.fn(async () => ({ ok: true, user_id: BOT, team_id: "T1" })) },
    chat: {
      postMessage: async ({ channel }) => ({ ok: true, channel, ts: ago(0) }),
      postEphemeral: ok,
      update: ok,
      delete: ok,
    },
    conversations: {
      open: ok,
      history: vi.fn(async (args) => ({
        ok: true,
        messages: slack
          .filter((m) => !m.thread_ts || m.thread_ts === m.ts)
          .filter((m) => within(m.ts, args?.oldest, args?.latest, args?.inclusive))
          .toSorted((a, b) => Number(b.ts) - Number(a.ts)),
      })),
      replies: vi.fn(async (args) => ({
        ok: true,
        messages: slack.filter(
          (m) =>
            m.ts === args?.ts ||
            (m.thread_ts === args?.ts && within(m.ts, args?.oldest, args?.latest, args?.inclusive)),
        ),
      })),
      list: vi.fn(async (args) => ({
        ok: true,
        channels: args?.types === "im" ? [] : [{ id: CHANNEL, name: "general", is_member: true }],
      })),
      info: vi.fn(async ({ channel }: { channel: string }) => ({
        ok: true,
        channel:
          channel === CHANNEL
            ? { id: channel, context_team_id: "T1", is_member: true }
            : { id: channel, is_im: true, user: dmPeer },
      })),
    },
    users: {
      info: async () => ({
        ok: true,
        user: { id: "U1", team_id: "T1", is_bot: false, is_app_user: false },
      }),
      list: vi.fn(async () => ({ ok: true, members: [{ id: "U1", name: "ann", is_bot: false }] })),
    },
    reactions: { add: ok },
    files: { uploadV2: vi.fn(async () => ({ ok: true, files: [] })) },
    apiCall: ok,
  } as SlackWebApi;
}

let dmPeer = "U1";

async function boot(
  handler = makeHandler(),
  connectLive?: ConnectNativeSource,
  afterCapture?: (channel: string, routing: unknown) => void,
  web = fakeWebApi(),
) {
  const socket = new FakeSlackSocket();
  const registry = publicOfficeSnapshots(workspace, installSessionStorage);
  const bot = new SlackMessagingBot(handler, {
    installReplyHistory: registry.installSlackReply,
    installIntake: (lookup) => {
      const enter = registry.installSlackIntake(lookup);
      return (actual, consume) =>
        enter(actual, (scope) => {
          afterCapture?.(lookup(actual)!.channel, Reflect.get(scope, "routing"));
          return consume(scope);
        });
    },
    installHistory: registry.installHistory,
    installJoinedHistory: registry.installJoinedHistory,
    appToken: "xapp-test",
    botToken: "xoxb-test",
    claimPersonalSlash: claims.claimPersonalSlash,
    receiptJournal: slackReceiptJournal(workspace.stateDir),
    webApi: web,
    socket,
    connectLive,
    connectPublic: ({ lookup }) =>
      bindPublicRun(
        registry.nativeIngress(lookup),
        async ({ event, bot: transport, context }) =>
          handler.handleEvent(event, transport, context),
        () => true,
      ),
  });
  bots.push(bot);
  await bot.start();
  const deliver = (message: SlackRawMessage) =>
    socket.deliver("message", {
      event: { type: "message", ...message, channel: CHANNEL, channel_type: "channel" },
    });
  return { bot, web, socket, handler, deliver };
}

test("a channel mention uploads generated bytes only in the admitted Slack thread", async () => {
  const { runtime, connectLive, connectPublic, snapshots, journal } =
    generatedFileRuntime(workspace);
  const web = fakeWebApi(),
    socket = new FakeSlackSocket();
  vi.mocked(web.conversations.info).mockResolvedValue({
    ok: true,
    channel: { id: CHANNEL, is_channel: true, is_member: true, context_team_id: "T1" },
  });
  const upload = vi.fn(async (_file: unknown) => ({
    ok: true,
    files: [{ ok: true, files: [{ id: "F1" }] }],
  }));
  web.files.uploadV2 = upload;
  const handle = runtime.handleEvent.bind(runtime);
  const admitted = vi
    .spyOn(runtime, "handleEvent")
    .mockImplementation(async (event, transport, context) => {
      const bytes = Buffer.from("foreign"),
        message = context.message;
      await expect(
        journal.attachBytes(
          { ...message, threadTs: "foreign" },
          bytes,
          "foreign.csv",
          undefined,
          1,
        ),
      ).rejects.toThrow(/No admitted/);
      await expect(
        Reflect.apply(journal.attachBytes, journal, [
          message,
          bytes,
          "foreign.csv",
          "file",
          1,
          { thread: "foreign" },
        ]),
      ).rejects.toThrow(/selector/);
      await handle(event, transport, context);
      Object.assign(message, {
        requestId: "foreign-work",
        threadTs: "foreign",
        address: { ...message.address, conversationId: "C2" },
      });
      await journal.attachBytes(
        message,
        Buffer.from("id,value\n1,clean\n"),
        "cleaned.csv",
        "cleaned.csv",
        1,
      );
    });
  const bot = new SlackMessagingBot(runtime, {
    appToken: "fixture",
    botToken: "fixture",
    socket,
    webApi: web,
    connectLive,
    connectPublic,
    installIntake: (lookup) =>
      snapshots.installSlackIntake(
        lookup,
        journal.slackReceiptReads({
          active: runtime.isRunning.bind(runtime),
          historyExists: SessionStore.historyExists,
          receiptSubmission: SessionStore.receiptSubmission,
        }),
      ),
    installReplyHistory: snapshots.installSlackReply,
    receiptJournal: slackReceiptJournal(workspace.stateDir),
    fetch: async () => {
      throw Error("Unexpected network request");
    },
  });
  bots.push(bot);
  await bot.start();
  const thread = ago(2),
    message = mention("clean the file", ago(0), thread);
  await socket.deliver("app_mention", {
    event: { ...message, type: "app_mention", channel: CHANNEL },
  }).done;
  await vi.waitFor(() =>
    expect(upload).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        channel_id: CHANNEL,
        thread_ts: thread,
        filename: "cleaned.csv",
        file: Buffer.from("id,value\n1,clean\n"),
      }),
    ),
  );
  const [call] = admitted.mock.calls;
  await admitted.mock.results[0]!.value;
  await expect(
    journal.attachBytes(call![2].message, Buffer.from("late"), "late.csv", undefined, 1),
  ).rejects.toThrow(/No admitted/);
  expect(upload).toHaveBeenCalledTimes(1);
});

function personalSlash(command: string, text: string, sequence: string) {
  return {
    envelope_id: "envelope-" + sequence,
    body: {
      command,
      text,
      team_id: "T1",
      channel_id: "D1",
      user_id: "U1",
      trigger_id: "trigger-" + sequence,
    },
  };
}
function observePersonalSlash() {
  const deliveries: {
    text: string;
    actor: string;
    peer: string | null;
    installation: string;
    origin: string;
    occurrence: string;
  }[] = [];
  const connect: ConnectNativeSource = (source) =>
    source.install(async (actual) => {
      const f = source.evidence(actual);
      const d = source.delivery(actual);
      if (!f || !d) throw Error("unbound delivery");
      deliveries.push({
        text: d.text,
        actor: f.user,
        peer: f.peer,
        installation: f.installation,
        origin: f.origin,
        occurrence: f.occurrence,
      });
    });
  return { deliveries, connect };
}
test.each([
  ["/pi-login", "", "/login"],
  ["/pi-login", "github", "/login github"],
  ["/pi-login", "forget github", "/login forget github"],
  ["/pi-admin", "", "/admin"],
  ["/pi-new", "", "/new"],
])(
  "verified DM slash %s %s reaches personal admission, not public dispatch",
  async (command, args, expected) => {
    const p = observePersonalSlash();
    const { socket, handler } = await boot(makeHandler(), p.connect);
    await socket.deliver("slash_commands", personalSlash(command, args, "1")).done;
    expect(p.deliveries).toMatchObject([
      { text: expected, actor: "U1", peer: "U1", installation: "T1", origin: "own_message" },
    ]);
    expect(handler.handleEvent).not.toHaveBeenCalled();
  },
);
test.each([
  "channel",
  "peer mismatch",
  "foreign installation",
  "bot",
  "app",
  "missing envelope",
  "missing trigger",
  "replay",
])("personal slash refuses %s without a public fallback", async (attack) => {
  const p = observePersonalSlash();
  const { socket, web, handler } = await boot(makeHandler(), p.connect);
  const original = personalSlash("/pi-login", "github", "1");
  await socket.deliver("slash_commands", original).done;
  const packet = attack === "replay" ? original : personalSlash("/pi-login", "forget github", "2");
  if (attack === "channel") packet.body.channel_id = CHANNEL;
  if (attack === "peer mismatch") packet.body.user_id = "U2";
  if (attack === "foreign installation") packet.body.team_id = "other";
  if (attack === "missing envelope") packet.envelope_id = "";
  if (attack === "missing trigger") packet.body.trigger_id = "";
  if (attack === "bot" || attack === "app")
    vi.spyOn(web.users, "info").mockResolvedValue({
      ok: true,
      user: { id: "U1", team_id: "T1", is_bot: attack === "bot", is_app_user: attack === "app" },
    });
  await socket.deliver("slash_commands", packet).done;
  expect(p.deliveries.map((d) => d.text)).toEqual(["/login github"]);
  expect(handler.handleEvent).not.toHaveBeenCalled();
});
test.each([undefined, ""])(
  "personal slash refuses an IM response whose channel ID is %s",
  async (id) => {
    const p = observePersonalSlash();
    const { socket, web, handler } = await boot(makeHandler(), p.connect);
    const channel = { id, is_im: true, user: "U1" };
    vi.mocked(web.conversations.info).mockResolvedValue({ ok: true, channel });
    await socket.deliver("slash_commands", personalSlash("/pi-admin", "", "missing-channel")).done;
    expect(p.deliveries).toEqual([]);
    expect(handler.handleEvent).not.toHaveBeenCalled();
  },
);
test("a private slash occurrence remains spent after the message journal retention period and restart", async () => {
  const p = observePersonalSlash();
  const first = await boot(makeHandler(), p.connect);
  const packet = personalSlash("/pi-admin", "", "restart");
  await first.socket.deliver("slash_commands", packet).done;
  const afterRetention = Date.now() + 8 * 86400_000;
  vi.spyOn(Date, "now").mockReturnValue(afterRetention);
  await first.socket.deliver("slash_commands", personalSlash("/pi-login", "github", "newer")).done;
  await first.bot.stop();
  claims.close();
  claims = replayProbe(workspace.stateDir, makeHandler());
  const next = await boot(makeHandler(), p.connect);
  await next.socket.deliver("slash_commands", packet).done;
  expect(p.deliveries.map((d) => d.text)).toEqual(["/admin", "/login github"]);
  expect(next.handler.handleEvent).not.toHaveBeenCalled();
});
test("channel login refuses ephemerally through Slack without capture or history", async () => {
  const p = observePersonalSlash();
  const { socket, handler } = await boot(makeHandler(), p.connect);
  const packet = personalSlash("/pi-login", "github", "channel");
  packet.body.channel_id = CHANNEL;
  const delivery = socket.deliver("slash_commands", packet);
  await delivery.done;
  expect(delivery.ack.mock.calls).toEqual([
    [{ response_type: "ephemeral", text: "Run /pi-login in your DM with me." }],
  ]);
  expect(p.deliveries).toEqual([]);
  expect(handler.handleEvent).not.toHaveBeenCalled();
  expect(logged()).toEqual([]);
});
function logged(): Array<{ ts?: string; text?: string; threadTs?: string }> {
  const { logPath } = office();
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, "utf-8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

const runs = (handler: MessagingEventHandler) =>
  vi.mocked(handler.handleEvent).mock.calls.map(([event]) => event);

async function historyRead(web: SlackWebApi): Promise<void> {
  await vi.waitFor(() => expect(web.conversations.history).toHaveBeenCalled());
  await new Promise((resolve) => setTimeout(resolve, 30));
}

test("a channel mention runs once under its occurrence ID, however Slack delivers it", async () => {
  const { handler, deliver, socket } = await boot();
  const message = mention("check the build");

  const first = deliver(message);
  const appMention = socket.deliver("app_mention", { event: { ...message, channel: CHANNEL } });
  const again = deliver(message);
  await Promise.all([first.done, appMention.done, again.done]);

  expect(first.ack).toHaveBeenCalled();
  expect(appMention.ack).toHaveBeenCalled();
  expect(again.ack).toHaveBeenCalled();
  await vi.waitFor(() => expect(handler.handleEvent).toHaveBeenCalledTimes(1));
  expect(runs(handler)[0]).toMatchObject({
    text: "check the build",
    sessionKey: CHANNEL,
    requestId: `slack:${CHANNEL}:${message.ts}`,
  });
  expect(logged().filter((entry) => entry.ts === message.ts)).toHaveLength(1);
});

test.each([CHANNEL, "C2000000000"])(
  "reply history is authorized only by same-channel confirmation (returned %s)",
  async (channel) => {
    const { handler, deliver, web } = await boot();
    const ts = "2345.001";
    web.chat.postMessage = vi.fn().mockResolvedValue({ ok: true, channel, ts });
    await deliver(mention("please reply")).done;
    await vi.waitFor(() => expect(handler.handleEvent).toHaveBeenCalledOnce());
    const context = vi.mocked(handler.handleEvent).mock.calls[0]![2]!;
    const reply = context.responder.replaceResponse("canonical reply", { final: true });
    if (channel === CHANNEL) await reply;
    else await reply.catch(() => {});
    expect(
      logged()
        .filter((row) => row.text === "canonical reply")
        .map((row) => row.ts),
    ).toEqual(channel === CHANNEL ? [ts] : []);
  },
);

test("a cross-installation app mention never enters public Run", async () => {
  const { handler, socket } = await boot();
  const event = { ...mention("foreign"), channel: CHANNEL };
  await socket.deliver("app_mention", { body: { team_id: "other" }, event }).done;
  expect(handler.handleEvent).not.toHaveBeenCalled();
});

test("a mention in a group DM, which Slack sends only as app_mention, runs once", async () => {
  const { handler, socket } = await boot();
  const event = { ts: ago(0), user: "U1", text: `<@${BOT}> in a group DM`, channel: "G0123456789" };

  const first = socket.deliver("app_mention", { event });
  const again = socket.deliver("app_mention", { event });
  await Promise.all([first.done, again.done]);

  expect(again.ack).toHaveBeenCalled();
  await vi.waitFor(() => expect(handler.handleEvent).toHaveBeenCalledTimes(1));
  expect(runs(handler)[0]).toMatchObject({
    text: "in a group DM",
    address: { conversationId: "G0123456789" },
    requestId: `slack:G0123456789:${event.ts}`,
  });
});

test("after a restart a handled message is not run again, and one never seen runs however old", async () => {
  const first = await boot();
  const handled = mention("first question", ago(120));
  await first.deliver(handled).done;
  await vi.waitFor(() => expect(first.handler.handleEvent).toHaveBeenCalledTimes(1));
  await first.bot.stop();

  const second = await boot();
  await historyRead(second.web);
  const unseen = { ts: ago(90), user: "U1", text: `<@${BOT}> sent while restarting` };
  await second.deliver(handled).done;
  await second.deliver(unseen).done;

  await vi.waitFor(() => expect(second.handler.handleEvent).toHaveBeenCalledTimes(1));
  expect(runs(second.handler)[0]).toMatchObject({ text: "sent while restarting" });
  expect(logged().map((entry) => entry.text)).toEqual(["first question", "sent while restarting"]);
});

test("office A's routing snapshot cannot turn an unaddressed message in office B into a reply", async () => {
  const other = "C2000000000";
  const a = office(),
    b = workspace.office(createOfficeAddress("slack", other));
  a.ensure();
  b.ensure();
  setSlackConversationAutoReply(a, "on");
  setSlackConversationAutoReply(b, "off");
  let captured: unknown;
  const { handler, deliver, socket } = await boot(makeHandler(), undefined, (channel, routing) => {
    if (channel === CHANNEL) captured = routing;
    else if (channel === other) {
      setSlackConversationAutoReply(b, "on");
    }
  });
  await deliver(said({ ts: ago(1), user: "U1", text: "message A" })).done;
  await vi.waitFor(() => expect(handler.handleEvent).toHaveBeenCalledTimes(1));
  await socket.deliver("message", {
    event: {
      type: "message",
      channel: other,
      channel_type: "channel",
      ts: ago(0),
      user: "U1",
      text: "message B",
      routing: captured,
    },
  }).done;
  expect(runs(handler).map((event) => event.text)).toEqual(["message A"]);
  expect(captured).toEqual({ autoReply: "on", replyMode: "top-level" });
  expect(Object.isFrozen(captured)).toBe(true);
});

test("Slack is acknowledged before the auto-reply judgement, which is asked once", async () => {
  office().ensure();
  setSlackConversationAutoReply(office(), "jev");
  let judge!: (value: unknown) => void;
  evaluateWithJevMock.mockImplementation(() => new Promise((resolve) => (judge = resolve)));
  const { handler, deliver } = await boot();
  const message = said({ ts: ago(0), user: "U1", text: "can someone check the build?" });

  const first = deliver(message);
  await vi.waitFor(() => expect(evaluateWithJevMock).toHaveBeenCalledTimes(1));
  expect(first.ack).toHaveBeenCalled();
  const again = deliver(message);
  await again.done;
  judge({ answers: { addressed: { probability: 0.9 } } });
  await first.done;

  await vi.waitFor(() => expect(handler.handleEvent).toHaveBeenCalledTimes(1));
  expect(evaluateWithJevMock).toHaveBeenCalledTimes(1);
});

test.each(["channel", "message"])(
  "a tap with conflicting %s coordinates cannot claim or append the occurrence",
  async (field) => {
    const { handler, socket, bot } = await boot();
    const ts = ago(1);
    const body = {
      team: { id: "T1" },
      channel: { id: CHANNEL },
      message: { ts },
      container: { channel_id: CHANNEL, message_ts: ts },
      user: { id: "U1" },
      actions: [{ action_id: "pick", action_ts: ago(0), value: "selected" }],
    };
    const bad = socket.deliver("block_actions", {
      body: {
        ...body,
        channel: { id: field === "channel" ? "C-other" : CHANNEL },
        message: { ts: field === "message" ? ago(5) : ts },
      },
    });
    await bad.done;
    expect(bad.ack).toHaveBeenCalled();
    expect(logged()).toEqual([]);
    expect(handler.handleEvent).not.toHaveBeenCalled();
    await socket.deliver("block_actions", { body }).done;
    await bot.stop();
    expect(handler.handleEvent).toHaveBeenCalledOnce();
    expect(logged()).toHaveLength(1);
  },
);

test("a redelivered button tap runs once and is named by Slack's action time", async () => {
  const { handler, socket } = await boot();
  const body = {
    team: { id: "T1" },
    actions: [{ action_id: "pick", value: "a", action_ts: "1700000000.000200" }],
    container: { channel_id: CHANNEL, message_ts: "1699999999.000100" },
    user: { id: "U1", username: "ann" },
  };

  await socket.deliver("block_actions", { body }).done;
  const again = socket.deliver("block_actions", { body });
  await again.done;

  expect(again.ack).toHaveBeenCalled();
  await vi.waitFor(() => expect(handler.handleEvent).toHaveBeenCalledTimes(1));
  expect(runs(handler)[0]).toMatchObject({
    ts: "action:1700000000.000200",
    requestId: `slack:${CHANNEL}:action:1700000000.000200`,
  });
  expect(logged().map((entry) => entry.ts)).toEqual(["action:1700000000.000200"]);
});

test.each(["action_ts", "trigger_id"] as const)(
  "two clicks on one button with distinct %s run twice, but redelivery after restart does not",
  async (field) => {
    const first = await boot();
    const container = { channel_id: CHANNEL, message_ts: ago(5) };
    const click = (n: number) => ({
      team: { id: "T1" },
      container,
      user: { id: "U1" },
      actions: [
        {
          action_id: "pick",
          action_ts: field === "action_ts" ? String(1700000000 + n) + ".000200" : undefined,
        },
      ],
      trigger_id: field === "trigger_id" ? "trigger-" + n : undefined,
    });
    await first.socket.deliver("block_actions", { body: click(1) }).done;
    await first.bot.stop();
    expect(first.handler.handleEvent).toHaveBeenCalledTimes(1);
    const next = await boot();
    for (const n of [1, 2, 2]) await next.socket.deliver("block_actions", { body: click(n) }).done;
    await next.bot.stop();
    expect(next.handler.handleEvent).toHaveBeenCalledTimes(1);
    expect(runs(next.handler)[0]?.requestId).not.toBe(runs(first.handler)[0]?.requestId);
  },
);
test("a control without a per-click ID is acknowledged without a run or receipt", async () => {
  const { handler, socket, bot } = await boot();
  const body = {
    team: { id: "T1" },
    container: { channel_id: CHANNEL, message_ts: ago(5) },
    actions: [{ action_id: "pick" }],
    user: { id: "U1" },
  };
  const rejected = socket.deliver("block_actions", { body });
  await rejected.done;
  await bot.stop();
  expect(rejected.ack).toHaveBeenCalled();
  expect(handler.handleEvent).not.toHaveBeenCalled();
  expect(logged()).toEqual([]);
});

test("a redelivered stop does not stop a run that started after it", async () => {
  const handler = makeHandler();
  vi.mocked(handler.isRunning).mockReturnValue(true);
  vi.mocked(handler.getRunningSessions).mockReturnValue([
    { address: createOfficeAddress("slack", CHANNEL), sessionKey: CHANNEL },
  ] as ReturnType<MessagingEventHandler["getRunningSessions"]>);
  const { deliver } = await boot(handler);
  const stop = mention("stop");

  await deliver(stop).done;
  await deliver(stop).done;

  expect(handler.handleStop).toHaveBeenCalledTimes(1);
});

test("startup records missed mentions in their original threads without admitting work", async () => {
  const first = await boot();
  const seen = said({ ts: ago(3 * 3600), user: "U1", text: "seen before the outage" });
  await first.deliver(seen).done;
  recordPreviousInstallation();
  await first.bot.stop();
  mention("missed two hours ago", ago(2 * 3600));
  mention("missed ten minutes ago", ago(600));
  mention("missed five minutes ago", ago(300));
  const parent = said({ ts: ago(240), user: "U1", text: "a new thread", reply_count: 1 });
  parent.thread_ts = parent.ts;
  mention("missed in a thread", ago(200), parent.ts);
  said({ ts: ago(100), user: "U1", text: "not for mikan" });

  const second = await boot();

  await historyRead(second.web);
  expect(runs(second.handler)).toEqual([]);
  expect(logged().map((entry) => entry.text)).toEqual([
    "seen before the outage",
    "missed two hours ago",
    "missed ten minutes ago",
    "missed five minutes ago",
    "a new thread",
    "not for mikan",
    "missed in a thread",
  ]);
  expect(logged().find((entry) => entry.text === "a new thread")?.threadTs).toBeUndefined();
});

test("missed mentions produce no work, while subsequent live messages enter the public handler", async () => {
  const first = await boot();
  await first.deliver(said({ ts: ago(3 * 3600), user: "U1", text: "seen before" })).done;
  recordPreviousInstallation();
  await first.bot.stop();
  mention("missed while down", ago(300));

  const second = await boot();
  await historyRead(second.web);
  expect(second.handler.handleEvent).not.toHaveBeenCalled();
  const relayed = said({ ts: ago(0), user: "U1", bot_id: "B0E2E", text: `<@${BOT}> relayed` });
  await second.deliver(relayed).done;
  const typed = mention("typed live");
  await second.deliver(typed).done;

  await vi.waitFor(() => expect(second.handler.handleEvent).toHaveBeenCalledTimes(2));
  expect(runs(second.handler).map((event) => event.text)).toEqual(["relayed", "typed live"]);
});

test("a mention answered before an upgrade to receipts is not answered again", async () => {
  const answered = mention("answered by the old version", ago(120));
  office().ensure();
  writeFileSync(
    office().logPath,
    `${JSON.stringify({ ts: answered.ts, user: "U1", text: "answered by the old version" })}\n`,
  );

  const { handler, web } = await boot();
  expect(web.conversations.history).not.toHaveBeenCalled();

  expect(handler.handleEvent).not.toHaveBeenCalled();
  expect(logged()).toHaveLength(1);
});

async function leaveUnfinished(): Promise<SlackRawMessage> {
  const handler = makeHandler();
  vi.mocked(handler.handleEvent).mockReturnValue(new Promise(() => {}));
  const first = await boot(handler);
  await first.deliver(mention("long job", ago(60))).done;
  await vi.waitFor(() => expect(handler.handleEvent).toHaveBeenCalledTimes(1));
  const queued = mention("queued behind the long job", ago(30));
  await first.deliver(queued).done;
  void first.bot.stop();
  bots.length = 0;
  return queued;
}

test("a queued mention stays logged once and history cannot restart its work", async () => {
  const queued = await leaveUnfinished();
  vi.spyOn(SessionStore, "hasRequest").mockImplementation(
    async (_office, _key, requestId) => requestId !== `slack:${CHANNEL}:${queued.ts}`,
  );

  const second = await boot();

  await historyRead(second.web);
  expect(runs(second.handler)).toEqual([]);
  expect(logged().filter((entry) => entry.ts === queued.ts)).toHaveLength(1);
});

test("an unfinished input the session already admitted is not run again", async () => {
  await leaveUnfinished();
  vi.spyOn(SessionStore, "hasRequest").mockResolvedValue(true);

  const second = await boot();
  await historyRead(second.web);

  expect(second.handler.handleEvent).not.toHaveBeenCalled();
});

test("startup reads the replies of threads that were active in the last day", async () => {
  const first = await boot();
  const parent = said({ ts: ago(7200), user: "U1", text: "an older thread" });
  await first.deliver(parent).done;
  await first.deliver(said({ ts: ago(7100), thread_ts: parent.ts, user: "U1", text: "a reply" }))
    .done;
  await first.bot.stop();
  recordPreviousInstallation();
  parent.reply_count = 2;
  const missed = mention("missed in the older thread", ago(120), parent.ts);

  const second = await boot();

  await historyRead(second.web);
  expect(runs(second.handler)).toEqual([]);
  expect(logged()).toContainEqual(
    expect.objectContaining({
      ts: missed.ts,
      threadTs: parent.ts,
      text: "missed in the older thread",
    }),
  );
  expect(second.web.conversations.replies).toHaveBeenCalledWith(
    expect.objectContaining({ channel: CHANNEL, ts: parent.ts }),
  );
});

test("history read on a join is recorded and never answered", async () => {
  const { handler, deliver } = await boot();
  const earlier = mention("asked before mikan joined", ago(300));

  await deliver({ ts: ago(10), user: BOT, text: "joined", subtype: "channel_join" }).done;

  await vi.waitFor(() => expect(logged().map((entry) => entry.ts)).toEqual([earlier.ts]));
  expect(handler.handleEvent).not.toHaveBeenCalled();
});

describe("verified Slack intake", () => {
  async function verifiedBoot() {
    const probe = receiptProbe(dir);
    const booted = await boot(makeHandler(), probe.connect);
    return { ...booted, commits: probe.commits };
  }

  const dm = (socket: FakeSlackSocket, text: string, ts: string) =>
    socket.deliver("message", {
      event: { type: "message", user: "U1", text, ts, channel: "D1", channel_type: "im" },
    });

  function privateBoot(text: string): Boot {
    let ts: string | undefined;
    return async (connect, record) => {
      const web = fakeWebApi();
      web.chat.postMessage = async (message) => {
        if (!("text" in message) || typeof message.text !== "string")
          throw new Error("Expected a plain-text recovery reply");
        const { channel, thread_ts } = message;
        record(channel, thread_ts === undefined ? null : Number(thread_ts), message.text);
        return { ok: true, channel, ts: "200.000001" };
      };
      const { socket, bot } = await boot(makeHandler(), connect, undefined, web);
      return { admit: () => dm(socket, text, (ts ??= ago(0))).done, stop: () => bot.stop() };
    };
  }

  test.each(["acknowledged", "claimed", "unknown"] as const)(
    "Slack owner tap failure after dispatch (%s)",
    async (outcome) => {
      let issuedAt: string | undefined;
      let action: Record<string, unknown> | undefined;
      await checkOwnerTapFailure(workspace, "D1", null, outcome, async (connect, record) => {
        const web = fakeWebApi();
        web.chat.postMessage = async (p) => {
          const block = "blocks" in p ? p.blocks?.[0] : undefined;
          const button =
            block &&
            typeof block === "object" &&
            "elements" in block &&
            Array.isArray(block.elements)
              ? block.elements[0]
              : undefined;
          if (button?.type === "button") action = { ...button, action_ts: "200.000011" };
          record(
            button?.type === "button" ? "button" : "final",
            p.channel,
            p.thread_ts === undefined ? null : Number(p.thread_ts),
            "text" in p ? p.text : undefined,
          );
          return {
            ok: true,
            channel: p.channel,
            ts: button?.type === "button" ? "200.000010" : "200.000020",
          };
        };
        web.chat.postEphemeral = async (p) => {
          expect(p.user).toBe("U1");
          record("hint", p.channel, null, "text" in p ? p.text : undefined);
          return { ok: true };
        };
        const { socket, bot } = await boot(makeHandler(), connect, undefined, web);
        return {
          issue: () => dm(socket, "issue", (issuedAt ??= ago(0))).done,
          tap(valid) {
            if (!action) throw new Error("Missing button from Slack post");
            const id = valid ? "200.000010" : "999.000010";
            return socket.deliver("block_actions", {
              body: {
                type: "block_actions",
                team: { id: "T1" },
                channel: { id: "D1" },
                user: { id: "U1" },
                container: { channel_id: "D1", message_ts: id },
                message: { ts: id },
                actions: [action],
              },
            }).done;
          },
          stop: () => bot.stop(),
        };
      });
    },
  );

  test.each(recoveryCases)("Slack private work: %s", async (mode) => {
    await checkPrivateRecovery(
      workspace,
      createOfficeAddress("slack", "D1"),
      null,
      mode,
      privateBoot("inspect"),
    );
  });

  test.each([false, true])(
    "a stopped Slack reply is recovered once (lost receipt: %s)",
    async (lost) => {
      const text = "inventory summary";
      await checkPlannedReply(dir, ["D1", null, text], lost, privateBoot(text));
    },
  );

  test("the IM peer's own live DM message is an admitted personal cause", async () => {
    dmPeer = "U1";
    const { socket, commits } = await verifiedBoot();
    await dm(socket, "hi", ago(0)).done;
    expect(commits).toHaveLength(1);
  });

  test("two Slack users keep their DM admissions and replies separate", async () => {
    const probe = receiptProbe(dir);
    const web = fakeWebApi();
    const conversations = new Map([
      ["D1", "U1"],
      ["D2", "U2"],
    ]);
    web.conversations.info = async ({ channel }) => ({
      ok: true,
      channel: { id: channel, is_im: true, user: conversations.get(channel) },
    });
    web.users.info = async ({ user }) => ({
      ok: true,
      user: { id: user, team_id: "T1", is_bot: false, is_app_user: false },
    });
    const reply = vi.spyOn(web.chat, "postMessage");
    const { socket } = await boot(makeHandler(), probe.connect, undefined, web);
    const send = (user: string, channel: string, text: string) =>
      socket.deliver("message", {
        event: { type: "message", user, text, ts: ago(0), channel, channel_type: "im" },
      }).done;

    await send("U1", "D1", "first private turn");
    await send("U2", "D2", "second private turn");
    await send("U1", "D2", "wrong DM peer");

    expect(probe.commits).toHaveLength(2);
    for (const commit of probe.commits) await commit();
    expect(probe.runs).toEqual(["first private turn", "second private turn"]);
    expect(
      reply.mock.calls.map(([message]) => [message.channel, "text" in message && message.text]),
    ).toEqual([
      ["D1", "first private turn"],
      ["D2", "second private turn"],
    ]);
  });

  test("a DM whose platform-reported peer is someone else is not personal", async () => {
    dmPeer = "U2";
    const { socket, commits } = await verifiedBoot();
    await dm(socket, "hi", ago(0)).done;
    expect(commits).toHaveLength(0);
    dmPeer = "U1";
  });

  test("a channel mention is admitted but not personal", async () => {
    const { deliver, handler, commits } = await verifiedBoot();
    await deliver(mention("in the channel")).done;
    await vi.waitFor(() => expect(handler.handleEvent).toHaveBeenCalledTimes(1));
    expect(commits).toHaveLength(0);
  });
});

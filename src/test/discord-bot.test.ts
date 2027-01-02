import { generatedFileRuntime } from "./fixtures/generated-file-runtime.js";
import type { NativeSource } from "../adapters/types.js";
import { connectOfficeRecords } from "../office/scope.js";
import { startTurnJournal } from "../runtime/turn-journal.js";
import { publicTo } from "./public-fixture.js";
import { MessagingEventQueue } from "../adapters/shared.js";
import { replayProbe } from "./native-replay-probe.js";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelType, Collection, Events, type Guild, RateLimitError } from "discord.js";
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import {
  bindDestination,
  createRegistrationSource,
  noticeTransportRegistry,
} from "../runtime/registered-notice.js";
import type { BindNoticeTarget, MessagingEventHandler } from "../runtime/types.js";
import { officeInstallations } from "../office/installations.js";
import { installSessionStorage } from "../sessions/session-store.js";
import { createOfficeAddress, officeKey } from "../office/index.js";
import type { Workspace } from "../office/types.js";
import { receiptProbe } from "./native-receipt-probe.js";
import { DiscordMessagingBot } from "../adapters/discord/bot.js";
import type {
  DiscordAttachmentSource,
  DiscordClient,
  DiscordCommandInteraction,
  DiscordIncomingChannel,
  DiscordIncomingMessage,
  DiscordReadyClient,
} from "../adapters/discord/types.js";
import { issueCanaryCommand, bearerCanary } from "./fixtures/bearer-command.js";
import { createWorkspace } from "./workspace-fixture.js";

function makeHandler(): MessagingEventHandler {
  return {
    isRunning: vi.fn().mockReturnValue(false),
    getRunningSessions: vi.fn().mockReturnValue([]),
    handleEvent: vi.fn(),
    handleStop: vi.fn(),
    forceStop: vi.fn(),
  };
}

const READY_CLIENT: DiscordReadyClient = {
  user: { id: "BOT", tag: "mikan#0001" },
  application: { commands: { set: async () => undefined } },
};

class FakeDiscordClient extends EventEmitter implements DiscordClient {
  readonly channels = { fetch: vi.fn(async (_channelId: string) => null) };
  readonly users = {
    fetch: async (): Promise<never> => {
      throw new Error("unexpected Discord user fetch");
    },
  };
  readonly guilds = { cache: new Collection<string, Guild>() };

  async login(): Promise<string> {
    this.emit(Events.ClientReady, READY_CLIENT);
    return "logged-in";
  }

  async destroy(): Promise<void> {}

  deliverMessage(message: DiscordIncomingMessage): void {
    this.emit(Events.MessageCreate, message);
  }

  deliverInteraction(interaction: DiscordCommandInteraction): void {
    this.emit(Events.InteractionCreate, interaction);
  }
}

interface FakeCommandInteractionFields {
  id: string;
  commandName: string;
  channelId: string;
  inGuild: boolean;
  channel: DiscordIncomingChannel | null;
}

class FakeCommandInteraction implements DiscordCommandInteraction {
  readonly id: string;
  readonly commandName: string;
  readonly channelId: string;
  readonly channel: DiscordIncomingChannel | null;
  applicationId = READY_CLIENT.user.id;
  readonly createdTimestamp = Date.now();
  readonly user = { id: "U1", username: "alice", bot: false };
  readonly options = { getString: (_name: string): string | null => null };
  readonly replied = false;
  readonly deferred = false;
  readonly reply = vi.fn<DiscordCommandInteraction["reply"]>(async () => undefined);
  readonly followUp = vi.fn<DiscordCommandInteraction["followUp"]>(async () => undefined);
  readonly editReply = vi.fn<DiscordCommandInteraction["editReply"]>(async () => undefined);
  readonly deferReply = vi.fn<DiscordCommandInteraction["deferReply"]>(async () => undefined);
  private readonly guild: boolean;

  constructor(fields: FakeCommandInteractionFields) {
    this.id = fields.id;
    this.commandName = fields.commandName;
    this.channelId = fields.channelId;
    this.channel = fields.channel;
    this.guild = fields.inGuild;
  }

  isChatInputCommand(): this is DiscordCommandInteraction {
    return true;
  }

  inGuild(): boolean {
    return this.guild;
  }
}

interface StartedDiscordBot {
  bot: DiscordMessagingBot;
  client: FakeDiscordClient;
}

async function startBot(
  handler: MessagingEventHandler,
  workspace: Workspace,
  routing?: {
    connect: ReturnType<typeof receiptProbe>["connect"];
  },
  journalDelivery = false,
): Promise<StartedDiscordBot> {
  const client = new FakeDiscordClient();
  const replay = replayProbe(workspace.stateDir, handler);
  onTestFinished(replay.close);
  const bot = new DiscordMessagingBot(handler, {
    claimInteraction: replay.claimInteraction,
    installIntake: officeInstallations(workspace, installSessionStorage).installDiscordIntake,
    connectLive: routing?.connect,
    connectPublic: journalDelivery ? replay.connectPublic : publicTo(handler),
    token: "TEST_TOKEN",
    installOffice: officeInstallations(workspace, installSessionStorage).installDiscordOffice,
    client,
  });
  await bot.start();
  return { bot, client };
}

function firstHandledEvent(handler: MessagingEventHandler) {
  const call = vi.mocked(handler.handleEvent).mock.calls[0];
  if (!call) throw new Error("handleEvent was not called");
  return call[0];
}

function requireFirstLine(lines: string[]): string {
  const line = lines[0];
  if (line === undefined) throw new Error("expected at least one log line");
  return line;
}

function readOfficeLog(workingDir: string, conversationId: string): string[] {
  return readFileSync(
    join(
      workingDir,
      "state",
      "conversations",
      officeKey(createOfficeAddress("discord", conversationId)),
      "log.jsonl",
    ),
    "utf-8",
  )
    .trim()
    .split("\n");
}

const guildTextChannel: DiscordIncomingChannel = {
  type: ChannelType.GuildText,
  isThread: () => false,
  name: "general",
};

const dmChannel: DiscordIncomingChannel = {
  type: ChannelType.DM,
  isThread: () => false,
  recipientId: "U1",
};

function threadChannel(parentId: string, name: string): DiscordIncomingChannel {
  return { type: ChannelType.PublicThread, isThread: () => true, parentId, name };
}

const noMentions = { users: { has: () => false } };

function makeDiscordMessage(
  overrides: Partial<DiscordIncomingMessage> = {},
): DiscordIncomingMessage {
  return {
    id: "M1",
    channelId: "C1",
    createdTimestamp: Date.now() + 10,
    createdAt: new Date("2026-04-01T10:00:00.000Z"),
    content: "<@BOT> hello",
    author: { id: "U1", username: "alice", bot: false },
    member: { displayName: "Alice" },
    channel: guildTextChannel,
    mentions: { users: { has: (id: string) => id === "BOT" } },
    reference: null,
    attachments: new Map<string, DiscordAttachmentSource>(),
    react: vi.fn(async () => undefined),
    ...overrides,
  };
}

describe("DiscordMessagingBot attachments", () => {
  let workingDir: string;
  let workspace: Workspace;

  beforeEach(() => {
    workingDir = join(tmpdir(), `mikan-discord-bot-${Date.now()}`);
    mkdirSync(workingDir, { recursive: true });
    workspace = createWorkspace({ root: workingDir, stateDir: join(workingDir, "state") });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (existsSync(workingDir)) rmSync(workingDir, { recursive: true, force: true });
  });

  test.each(["direct", "shared"] as const)(
    "delivers generated bytes to the admitted Discord %s destination",
    async (kind) => {
      const { runtime, snapshots, connectLive, connectPublic, drain } =
        generatedFileRuntime(workspace);
      const client = new FakeDiscordClient();
      const direct = kind === "direct",
        office = direct ? "101" : "202",
        destination = direct ? office : "303";
      const send = vi.fn(async () => ({
        id: "501",
        channelId: destination,
        attachments: new Map([["file", {}]]),
      }));
      vi.spyOn(client.channels, "fetch").mockImplementation(
        async (id) =>
          ({
            id,
            type: direct ? ChannelType.DM : ChannelType.GuildText,
            recipientId: direct ? "U1" : null,
            isDMBased: () => direct,
            isThread: () => id === "303",
            parentId: id === "303" ? office : null,
            isSendable: () => true,
            isTextBased: () => true,
            send:
              id === destination
                ? send
                : async () => {
                    throw Error("Wrong Discord destination");
                  },
            sendTyping: async () => {},
          }) as never,
      );
      vi.spyOn(client.users, "fetch").mockResolvedValue({ id: "U1", bot: false } as never);
      const bot = new DiscordMessagingBot(runtime, {
        token: "fixture",
        client,
        connectLive,
        connectPublic,
        installIntake: snapshots.installDiscordIntake,
        installOffice: snapshots.installDiscordOffice,
      });
      await bot.start();
      try {
        client.deliverMessage(
          makeDiscordMessage({
            id: "401",
            channelId: destination,
            channel: direct ? dmChannel : threadChannel(office, "test"),
          }),
        );
        await vi.waitFor(
          () =>
            expect(send).toHaveBeenCalledExactlyOnceWith({
              files: [{ name: "cleaned.csv", attachment: Buffer.from("id,value\n1,clean\n") }],
              reply: direct ? { messageReference: "401", failIfNotExists: true } : undefined,
            }),
          { timeout: 4_000 },
        );
        await drain();
      } finally {
        await bot.stop();
      }
    },
  );

  test("an admitted message saves its attachments only into its own office", async () => {
    const handler = makeHandler();
    const { bot, client } = await startBot(handler, workspace, undefined, true);
    const post = vi
      .spyOn(bot, "postInThread")
      .mockRejectedValueOnce(Error("offline"))
      .mockResolvedValue("sent");
    const parent = vi.spyOn(bot, "postReply");
    expect("processAttachments" in bot).toBe(false);
    expect("logBotResponse" in bot).toBe(false);
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      if (String(url).endsWith("clip.mov")) return new Response(new Uint8Array([1, 2, 3]));
      return new Response(null, { status: 404, statusText: "Not Found" });
    });

    const deliver = (id: string, names: string[], applicationId?: string) =>
      client.deliverMessage(
        makeDiscordMessage({
          id,
          applicationId,
          channelId: "thread",
          channel: threadChannel("C123", "topic"),
          attachments: new Map(
            names.map((name) => [name, { name, url: "https://example.com/" + name }]),
          ),
        }),
      );
    for (const [id, names] of [
      ["M7", ["clip.mov", "broken.mov"]],
      ["M8", ["broken.mov"]],
    ] as const) {
      deliver(id, [...names]);
      await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(id === "M7" ? 1 : 2));
      expect(post.mock.calls.at(-1)).toEqual([
        "C123",
        "thread",
        "I didn't start work on one message with attachments. Some files may already be in the workspace. Other messages are handled separately.",
      ]);
      expect(handler.handleEvent).not.toHaveBeenCalled();
      if (id === "M7") deliver(id, [...names], "unverified");
    }
    expect(parent).not.toHaveBeenCalled();
    deliver("M9", ["clip.mov"]);
    await vi.waitFor(() => expect(handler.handleEvent).toHaveBeenCalled());

    expect(fetchMock).toHaveBeenCalledWith("https://example.com/clip.mov");
    const event = firstHandledEvent(handler) as { attachments?: { workspaceFile: string }[] };
    expect(event.attachments).toEqual([
      { name: "clip.mov", workspaceFile: expect.stringMatching(/^attachment-.*-clip\.mov$/) },
    ]);
    const [downloaded] = event.attachments ?? [];
    expect(
      existsSync(
        join(
          workingDir,
          officeKey(createOfficeAddress("discord", "C123")),
          downloaded!.workspaceFile,
        ),
      ),
    ).toBe(true);
  });
});

describe("DiscordMessagingBot message routing", () => {
  let workingDir: string;
  let workspace: Workspace;

  beforeEach(() => {
    workingDir = join(tmpdir(), `mikan-discord-route-${Date.now()}`);
    mkdirSync(workingDir, { recursive: true });
    workspace = createWorkspace({ root: workingDir, stateDir: join(workingDir, "state") });
  });

  afterEach(() => {
    if (existsSync(workingDir)) rmSync(workingDir, { recursive: true, force: true });
  });

  test("uses a persistent session key for DMs", async () => {
    const handler = makeHandler();
    const { client } = await startBot(handler, workspace);

    client.deliverMessage(
      makeDiscordMessage({
        id: "DMMSG1",
        channelId: "DM1",
        content: "hello",
        channel: dmChannel,
        mentions: noMentions,
      }),
    );

    await vi.waitFor(() => {
      expect(handler.handleEvent).toHaveBeenCalled();
    });
    const event = firstHandledEvent(handler);
    expect(event.sessionKey).toBe("DM1");
  });

  test("registered notices recognize a numeric Discord DM after restart only for its installation", async () => {
    const first = await startBot(makeHandler(), workspace);
    first.client.deliverMessage(makeDiscordMessage({ channelId: "101", channel: dmChannel }));
    first.client.deliverMessage(makeDiscordMessage({ channelId: "202", id: "M2" }));
    await first.bot.stop();

    const installations = officeInstallations(workspace, installSessionStorage);
    let bind!: BindNoticeTarget;
    const bot = new DiscordMessagingBot(makeHandler(), {
      token: "fixture",
      client: new FakeDiscordClient(),
      isDirectChannel: installations.isDiscordDirectChannel,
      installNoticeTarget: (target) => {
        bind = target;
      },
    });
    await bot.start();
    try {
      const target = bindDestination(bind);
      const kind = (id: string) =>
        target({ address: createOfficeAddress("discord", id), sessionKey: id, thread: undefined })
          ?.kind;
      expect(kind("101")).toBe("direct");
      expect(kind("202")).toBe("shared");
      expect(kind("303")).toBe("shared");
      expect(installations.isDiscordDirectChannel("OTHER", "101")).toBe(false);
    } finally {
      await bot.stop();
    }
  });

  test("Discord drains earlier receipts but ignores new events while disconnecting", async () => {
    const handler = makeHandler();
    const { bot, client } = await startBot(handler, workspace);
    client.deliverMessage(makeDiscordMessage());
    const stopping = bot.stop();
    client.deliverMessage(makeDiscordMessage({ id: "late" }));
    client.deliverInteraction(
      new FakeCommandInteraction({
        id: "I1",
        commandName: "session",
        channelId: "C1",
        inGuild: true,
        channel: guildTextChannel,
      }),
    );
    await stopping;
    expect(handler.handleEvent).toHaveBeenCalledOnce();
    expect(firstHandledEvent(handler).ts).toBe("M1");
    expect(readOfficeLog(workingDir, "C1")).toHaveLength(1);
  });

  test("uses a persistent top-level session key for shared channels", async () => {
    const handler = makeHandler();
    const { client } = await startBot(handler, workspace);

    client.deliverMessage(
      makeDiscordMessage({
        id: "M1",
        channelId: "C1",
      }),
    );

    await vi.waitFor(() => {
      expect(handler.handleEvent).toHaveBeenCalled();
    });
    const event = firstHandledEvent(handler);
    expect(event.sessionKey).toBe("C1");
  });

  test("channel login text replies to the human message, without opening a DM or starting work", async () => {
    const handler = makeHandler();
    const { bot, client } = await startBot(handler, workspace);
    const reply = vi.spyOn(bot, "postReply").mockResolvedValue("M3");
    client.deliverMessage(
      makeDiscordMessage({ id: "app", applicationId: "APP", content: "/login github" }),
    );
    client.deliverMessage(
      makeDiscordMessage({ id: "owner", content: "<@BOT> /pi-login forget github" }),
    );
    await bot.stop();
    expect(reply).toHaveBeenCalledExactlyOnceWith("C1", "owner", "Run /login in your DM with me.");
    expect(handler.handleEvent).not.toHaveBeenCalled();
  });
  test("uses reply target as the scoped session key in shared channels", async () => {
    const handler = makeHandler();
    const { client } = await startBot(handler, workspace);

    client.deliverMessage(
      makeDiscordMessage({
        id: "M2",
        channelId: "C1",
        reference: { messageId: "M1" },
      }),
    );

    await vi.waitFor(() => {
      expect(handler.handleEvent).toHaveBeenCalled();
    });
    const event = firstHandledEvent(handler);
    expect(event.sessionKey).toBe("C1:M1");
  });

  test.each(["message", "command"] as const)(
    "resolves a missing thread parent before %s history or dispatch",
    async (source) => {
      const handler = makeHandler();
      const { bot, client } = await startBot(handler, workspace);
      const threadId = "THREAD1";
      const channel = { ...threadChannel("C1", "topic"), parentId: null };
      const fetch = vi
        .fn()
        .mockRejectedValueOnce(new Error("not found"))
        .mockResolvedValueOnce({ id: threadId, isThread: () => true, parentId: null })
        .mockResolvedValueOnce({ id: "OTHER", isThread: () => true, parentId: "C2" })
        .mockResolvedValueOnce({ id: threadId, isThread: () => true, parentId: "C1" });
      Object.assign(client.channels, { fetch });
      function deliver(id: string) {
        if (source === "message")
          client.deliverMessage(
            makeDiscordMessage({ id, channelId: threadId, channel, content: "thread text" }),
          );
        else
          client.deliverInteraction(
            new FakeCommandInteraction({
              id,
              channelId: threadId,
              channel,
              inGuild: true,
              commandName: "session",
            }),
          );
      }
      for (const id of ["missing", "parentless", "foreign", "verified"]) deliver(id);
      await bot.stop();
      expect(fetch.mock.calls).toEqual(
        Array.from({ length: 4 }, () => [threadId, { force: true }]),
      );
      expect(handler.handleEvent).toHaveBeenCalledTimes(1);
      expect(firstHandledEvent(handler)).toMatchObject({
        ts: "verified",
        address: { conversationId: "C1" },
        thread_ts: threadId,
      });
      for (const rejected of [threadId, "C2"])
        expect(existsSync(workspace.office(createOfficeAddress("discord", rejected)).logPath)).toBe(
          false,
        );
      const log = readFileSync(
        workspace.office(createOfficeAddress("discord", "C1")).logPath,
        "utf8",
      );
      expect(log.trim().split("\n")).toHaveLength(1);
    },
  );

  test.each(["message", "command"])(
    "a Discord thread %s cannot write to an office bound to another installation",
    async (source) => {
      const handler = makeHandler();
      const { client, bot } = await startBot(handler, workspace);
      const registry = officeInstallations(workspace, installSessionStorage);
      expect(
        registry.nativeIngress(() => ({
          kind: "shared" as const,
          platform: "discord",
          conversation: "C1",
          installation: "old-bot",
          nativeId: "prior",
        }))({}),
      ).toBeDefined();
      const channel = threadChannel("C1", "topic");
      if (source === "command")
        client.deliverInteraction(
          new FakeCommandInteraction({
            id: "I1",
            commandName: "model",
            channelId: "THREAD1",
            channel,
            inGuild: true,
          }),
        );
      else client.deliverMessage(makeDiscordMessage({ channelId: "THREAD1", channel }));
      await bot.stop();
      expect(existsSync(workspace.office(createOfficeAddress("discord", "C1")).logPath)).toBe(
        false,
      );
      expect(handler.handleEvent).not.toHaveBeenCalled();
    },
  );

  test("uses parent channel as conversationId for Discord thread channels", async () => {
    const handler = makeHandler();
    const { client } = await startBot(handler, workspace);

    client.deliverMessage(
      makeDiscordMessage({
        id: "M2",
        channelId: "THREAD1",
        content: "thread message",
        mentions: noMentions,
        channel: threadChannel("C1", "thread-topic"),
      }),
    );

    await vi.waitFor(() => {
      expect(handler.handleEvent).toHaveBeenCalled();
    });
    expect(vi.mocked(handler.handleEvent).mock.calls[0]?.[0]).toMatchObject({
      address: { conversationId: "C1" },
      sessionKey: "C1:THREAD1",
      thread_ts: "THREAD1",
      text: "thread message",
    });
  });

  test.each(["parent", "other channel", "other message", "wrong receipt"])(
    "a Discord guild reply binds every part to the original parent: %s",
    async (route) => {
      const handler = makeHandler();
      const { client, bot } = await startBot(handler, workspace);
      const reply = vi.fn().mockImplementation(async () => ({
        id: String(reply.mock.calls.length),
        channelId: route === "wrong receipt" ? "C2" : "C1",
      }));
      const fetch = vi.fn(async (id: string) => ({
        id: route === "other message" ? "other" : id,
        channelId: route === "other channel" ? "C2" : "C1",
        reply,
      }));
      client.channels.fetch.mockResolvedValue({
        id: "C1",
        isTextBased: () => true,
        messages: { fetch },
      } as never);
      try {
        client.deliverMessage(makeDiscordMessage({ reference: { messageId: "parent" } }));
        await vi.waitFor(() => expect(handler.handleEvent).toHaveBeenCalledOnce());
        const responder = vi.mocked(handler.handleEvent).mock.calls[0]![2].responder;
        const result = responder.replaceResponse("x".repeat(4000), { final: true });
        if (route === "parent") await result;
        else await expect(result).rejects.toThrow();
        expect(reply).toHaveBeenCalledTimes(
          route === "parent" ? 2 : route === "wrong receipt" ? 1 : 0,
        );
        expect(fetch.mock.calls).toEqual(
          route === "parent" ? [["parent"], ["parent"]] : [["parent"]],
        );
      } finally {
        await bot.stop();
      }
    },
  );

  test("Discord propagates an unconfirmed deletion to the responder", async () => {
    const { client, bot } = await startBot(makeHandler(), workspace);
    const lost = Error("delete confirmation lost");
    client.channels.fetch.mockResolvedValue({
      id: "C1",
      isTextBased: () => true,
      messages: {
        fetch: async () => ({ id: "M1", channelId: "C1", delete: vi.fn().mockRejectedValue(lost) }),
      },
    } as never);
    try {
      await expect(bot.deleteMessageRaw("C1", "M1")).rejects.toBe(lost);
    } finally {
      await bot.stop();
    }
  });

  test("a Discord lookup that failed before posting can recover", async () => {
    const handler = makeHandler();
    const { client, bot } = await startBot(handler, workspace);
    const send = vi.fn().mockResolvedValue({ id: "sent", channelId: "thread" });
    client.channels.fetch.mockRejectedValueOnce(Error("offline")).mockResolvedValue({
      id: "thread",
      isThread: () => true,
      parentId: "C1",
      send,
    } as never);
    try {
      client.deliverMessage(
        makeDiscordMessage({ channelId: "thread", channel: threadChannel("C1", "topic") }),
      );
      await vi.waitFor(() => expect(handler.handleEvent).toHaveBeenCalledOnce());
      const responder = vi.mocked(handler.handleEvent).mock.calls[0]![2].responder;
      await responder.replaceResponse("draft");
      await responder.replaceResponse("final", { final: true });
      expect(send).toHaveBeenCalledOnce();
    } finally {
      await bot.stop();
    }
  });

  test.each(["lost", "ambiguous", "wrong channel"])(
    "a Discord continuation with a %s acknowledgement is not retried on cleanup",
    async (outcome) => {
      const handler = makeHandler();
      const { client, bot } = await startBot(handler, workspace);
      const send = vi.fn().mockResolvedValueOnce({ id: "first", channelId: "thread" });
      if (outcome === "lost") send.mockRejectedValue(new Error("lost acknowledgement"));
      else if (outcome === "ambiguous")
        send
          .mockRejectedValueOnce(
            Object.assign(Error("connection dropped"), { name: "RateLimitError" }),
          )
          .mockResolvedValue({ id: "duplicate", channelId: "thread" });
      else send.mockResolvedValue({ id: "second", channelId: "C1" });
      const edit = vi.fn();
      client.channels.fetch.mockImplementation(
        async (id) =>
          ({
            id,
            isThread: () => id === "thread",
            parentId: "C1",
            isTextBased: () => true,
            send,
            messages: { fetch: async () => ({ edit }) },
          }) as never,
      );
      try {
        client.deliverMessage(
          makeDiscordMessage({
            channelId: "thread",
            channel: threadChannel("C1", "topic"),
          }),
        );
        await vi.waitFor(() => expect(handler.handleEvent).toHaveBeenCalledOnce());
        const responder = vi.mocked(handler.handleEvent).mock.calls[0]![2].responder;
        await expect(
          responder.replaceResponse("x".repeat(8000), { final: true }),
        ).rejects.toThrow();
        await responder.setWorking(false);
        expect(send).toHaveBeenCalledTimes(2);
        expect(edit).not.toHaveBeenCalled();
      } finally {
        await bot.stop();
      }
    },
  );

  test("a scheduled Discord reply distinguishes a thread from its parent message even when IDs match", async () => {
    const journal = startTurnJournal(
      join(workspace.stateDir, "notices.sqlite"),
      connectOfficeRecords,
    );
    const ports = noticeTransportRegistry(
      journal,
      officeInstallations(workspace, installSessionStorage).officeRecords,
      () => false,
    );
    const parent = vi.spyOn(DiscordMessagingBot.prototype, "postReply").mockResolvedValue("sent");
    const thread = vi
      .spyOn(DiscordMessagingBot.prototype, "postInThread")
      .mockResolvedValue("sent");
    const top = vi.spyOn(DiscordMessagingBot.prototype, "postMessage").mockResolvedValue("sent");
    onTestFinished(() => {
      parent.mockRestore();
      thread.mockRestore();
      top.mockRestore();
    });
    const bot = new DiscordMessagingBot(makeHandler(), {
      token: "fixture",
      client: new FakeDiscordClient(),
      claimInteraction: () => false,
      installOffice: officeInstallations(workspace, installSessionStorage).installDiscordOffice,
      installNoticeTarget: (bind) => ports.install("discord", bind),
    });
    await bot.start();
    try {
      const connect: import("../runtime/types.js").ConnectNotices = (lookup) =>
        ports.connect(lookup, async (message) => message.text);
      await ports.ready("discord", connect);
      const register = createRegistrationSource(connect);
      const address = createOfficeAddress("discord", "C1");
      for (const [label, destination] of [
        ["thread", "123"],
        ["reply", undefined],
      ] as const) {
        const deliver = register({
          address,
          sessionKey: "C1:123",
          thread: destination,
          kind: "scheduled",
          occurrence: "event:report",
          fireId: label,
        });
        expect(await deliver({ kind: "scheduled", text: label })).toBe("accepted");
      }
    } finally {
      await bot.stop();
      journal.close();
    }
    expect(parent.mock.calls).toEqual([["C1", "123", "reply"]]);
    expect(thread.mock.calls).toEqual([["C1", "123", "thread"]]);
    expect(top).not.toHaveBeenCalled();
  });

  test.each(["missing", "unknown channel"] as const)(
    "a %s thread never falls back to its surviving starter for notices or ordinary replies",
    async (mode) => {
      const handler = makeHandler();
      const { client, bot } = await startBot(handler, workspace);
      const parent = vi.spyOn(bot, "postReply").mockResolvedValue("wrong-destination");
      client.deliverMessage(
        makeDiscordMessage({
          id: "inside",
          channelId: "starter",
          channel: threadChannel("C1", "topic"),
        }),
      );
      await vi.waitFor(() => expect(handler.handleEvent).toHaveBeenCalledOnce());
      if (mode === "unknown channel")
        client.channels.fetch.mockRejectedValue(
          Object.assign(new Error("Unknown Channel"), { code: 10003 }),
        );
      const responder = vi.mocked(handler.handleEvent).mock.calls[0]![2].responder;
      await expect(responder.postNotice!("notice")).rejects.toThrow();
      await expect(responder.replaceResponse("answer", { final: true })).rejects.toThrow();
      expect(parent).not.toHaveBeenCalled();
    },
  );

  test("shared-channel replies trigger without a mention", async () => {
    const handler = makeHandler();
    const { client, bot } = await startBot(handler, workspace);
    const parent = vi.spyOn(bot, "postReply").mockResolvedValue("sent");
    const thread = vi.spyOn(bot, "postInThread");

    client.deliverMessage(
      makeDiscordMessage({
        id: "M2",
        channelId: "C1",
        content: "reply without mention",
        mentions: noMentions,
        reference: { messageId: "M1" },
      }),
    );

    await vi.waitFor(() => {
      expect(handler.handleEvent).toHaveBeenCalled();
    });
    expect(vi.mocked(handler.handleEvent).mock.calls[0]?.[0]).toMatchObject({
      address: { conversationId: "C1" },
      sessionKey: "C1:M1",
      text: "reply without mention",
      thread_ts: undefined,
    });
    const responder = vi.mocked(handler.handleEvent).mock.calls[0]![2].responder;
    await responder.postNotice!("notice");
    await responder.replaceResponse("answer", { final: true });
    expect(parent.mock.calls).toEqual([
      ["C1", "M1", "notice"],
      ["C1", "M1", "answer"],
    ]);
    expect(thread).not.toHaveBeenCalled();
  });

  test("shared-channel top-level messages still require a mention", async () => {
    const handler = makeHandler();
    const { bot, client } = await startBot(handler, workspace);

    client.deliverMessage(
      makeDiscordMessage({
        id: "M2",
        channelId: "C1",
        content: "top-level without mention",
        mentions: noMentions,
      }),
    );
    await bot.stop();

    expect(handler.handleEvent).not.toHaveBeenCalled();
  });

  test("queues shared top-level follow-up messages instead of posting already-working", async () => {
    const handler = makeHandler();
    vi.mocked(handler.isRunning).mockImplementation((_address, sessionKey) => sessionKey === "C1");
    let finishFirstRun: (() => void) | undefined;
    vi.mocked(handler.handleEvent).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishFirstRun = resolve;
        }),
    );

    const { bot, client } = await startBot(handler, workspace);

    client.deliverMessage(
      makeDiscordMessage({ id: "M1", channelId: "C1", content: "<@BOT> first request" }),
    );
    await vi.waitFor(() => {
      expect(handler.handleEvent).toHaveBeenCalledTimes(1);
    });

    const second = makeDiscordMessage({
      id: "M2",
      channelId: "C1",
      content: "<@BOT> second request",
    });
    client.deliverMessage(second);
    await vi.waitFor(() => {
      expect(readOfficeLog(workingDir, "C1")).toHaveLength(2);
    });

    expect(second.react).toHaveBeenCalledWith("\u{23F3}");
    expect(client.channels.fetch).not.toHaveBeenCalled();
    expect(handler.handleEvent).toHaveBeenCalledTimes(1);

    finishFirstRun?.();
    await bot.stop();

    expect(handler.handleEvent).toHaveBeenCalledTimes(2);
    expect(vi.mocked(handler.handleEvent).mock.calls[1]?.[0]).toMatchObject({
      address: { conversationId: "C1" },
      sessionKey: "C1",
      text: "second request",
    });
  });

  test("stop from a shared-channel reply can stop the running top-level session", async () => {
    const handler = makeHandler();
    vi.mocked(handler.isRunning).mockImplementation((_address, sessionKey) => sessionKey === "C1");

    const { bot, client } = await startBot(handler, workspace);

    client.deliverMessage(
      makeDiscordMessage({
        id: "M2",
        channelId: "C1",
        content: "<@BOT> stop",
        reference: { messageId: "M1" },
      }),
    );
    await bot.stop();

    expect(handler.handleStop).toHaveBeenCalledWith(
      createOfficeAddress("discord", "C1"),
      "C1",
      bot,
      expect.any(Function),
    );
    const target = vi.mocked(handler.handleStop).mock.calls[0]![3];
    if (typeof target !== "function") throw new Error("missing parent reply");
    const post = vi.spyOn(bot, "postReply").mockResolvedValue("sent");
    await target("stopped");
    expect(post).toHaveBeenCalledExactlyOnceWith("C1", "M1", "stopped");
  });

  test("logs threadTs for shared channel replies", async () => {
    const { bot, client } = await startBot(makeHandler(), workspace);

    client.deliverMessage(
      makeDiscordMessage({
        id: "M2",
        channelId: "C1",
        reference: { messageId: "M1" },
      }),
    );
    await bot.stop();

    const entry = JSON.parse(requireFirstLine(readOfficeLog(workingDir, "C1")));
    expect(entry.threadTs).toBe("M1");
  });

  test("platform info defaults to hiding usage summary", () => {
    const bot = new DiscordMessagingBot(makeHandler(), {
      connectPublic: publicTo(makeHandler()),
      token: "TEST_TOKEN",
      installOffice: officeInstallations(workspace, installSessionStorage).installDiscordOffice,
      client: new FakeDiscordClient(),
    });

    expect(bot.getMessagingInfo().diagnostics?.showUsageSummary).toBe(false);
  });

  test.each(["forged", "foreign", "session", "retained"] as const)(
    "native queue substitution: %s",
    async (attack) => {
      const handler = makeHandler(),
        probe = replayProbe(workingDir, handler),
        client = new FakeDiscordClient();
      const bot = new DiscordMessagingBot(handler, {
        installOffice: officeInstallations(workspace, installSessionStorage).installDiscordOffice,
        client,
        token: "test",
        installIntake: officeInstallations(workspace, installSessionStorage).installDiscordIntake,
        connectPublic: probe.connectPublic,
      });
      const pending: (() => Promise<void>)[] = [];
      const spy = vi.spyOn(MessagingEventQueue.prototype, "admit").mockImplementation((fn) => {
        pending.push(fn);
        return "started";
      });
      try {
        await bot.start();
        for (const channelId of ["C1", "C2"])
          client.deliverMessage(
            makeDiscordMessage({
              id: channelId + "-9",
              channelId,
              content: channelId,
              reference: { messageId: "root" },
            }),
          );
        await vi.waitFor(() => expect(pending).toHaveLength(2));
        if (attack === "retained") {
          await pending[0]!();
          await pending[0]!();
          expect(handler.handleEvent).toHaveBeenCalledTimes(1);
        } else {
          await Reflect.apply(pending[0]!, undefined, [
            attack === "foreign"
              ? pending[1]
              : attack === "session"
                ? { sessionKey: "C2:root" }
                : {},
          ]);
          expect(handler.handleEvent).not.toHaveBeenCalled();
          await pending[0]!();
          expect(firstHandledEvent(handler).address.conversationId).toBe("C1");
        }
      } finally {
        spy.mockRestore();
        await bot.stop();
        probe.close();
      }
    },
  );
  test("native restart replay of a Discord interaction", async () => {
    const handler = makeHandler();
    for (const id of ["I1", "I1", ""]) {
      const probe = replayProbe(workingDir, handler),
        client = new FakeDiscordClient();
      const bot = new DiscordMessagingBot(handler, {
        installOffice: officeInstallations(workspace, installSessionStorage).installDiscordOffice,
        client,
        token: "test",
        installIntake: officeInstallations(workspace, installSessionStorage).installDiscordIntake,
        connectPublic: probe.connectPublic,
      });
      try {
        await bot.start();
        client.deliverInteraction(
          new FakeCommandInteraction({
            id,
            commandName: "session",
            channelId: "C1",
            inGuild: true,
            channel: guildTextChannel,
          }),
        );
      } finally {
        await bot.stop();
        probe.close();
      }
      expect(handler.handleEvent).toHaveBeenCalledTimes(1);
    }
  });
  test.each(["session", "desktop"])("%s bearer reply is platform-only in a DM", async (command) => {
    const handler = makeHandler();
    handler.handleEvent = issueCanaryCommand;
    const { bot, client } = await startBot(handler, workspace);
    const interaction = new FakeCommandInteraction({
      id: "I1",
      commandName: command,
      channelId: "DM1",
      inGuild: false,
      channel: dmChannel,
    });
    try {
      client.deliverInteraction(interaction);
      await vi.waitFor(() =>
        expect(JSON.stringify(interaction.reply.mock.calls)).toContain(bearerCanary),
      );
      const history = readFileSync(
        workspace.office(createOfficeAddress("discord", "DM1")).logPath,
        "utf8",
      );
      expect(history).toContain("/" + command);
      expect(history).not.toContain(bearerCanary);
    } finally {
      await bot.stop();
    }
  });
  test("long guild /model diagnostics fit Discord content limits and stay ephemeral", async () => {
    const { runtime, snapshots, connectPublic } = generatedFileRuntime(workspace);
    const client = new FakeDiscordClient();
    const bot = new DiscordMessagingBot(runtime, {
      token: "fixture",
      client,
      connectPublic,
      installIntake: snapshots.installDiscordIntake,
    });
    const interaction = new FakeCommandInteraction({
      id: "I1",
      commandName: "model",
      channelId: "C1",
      inGuild: true,
      channel: guildTextChannel,
    });
    interaction.options.getString = () => `example/${"x".repeat(2500)}-end`;
    await bot.start();
    client.deliverInteraction(interaction);
    await bot.stop();
    expect(interaction.reply).toHaveBeenCalledOnce();
    const parts = [...interaction.reply.mock.calls, ...interaction.followUp.mock.calls];
    for (const [part] of parts) {
      expect(part.ephemeral).toBe(true);
      expect(part.content.length).toBeLessThanOrEqual(2000);
    }
    expect(parts[0]?.[0].content).toContain("example/");
    expect(parts.at(-1)?.[0].content).toContain("-end");
  });

  test.each(["reply", "followUp"] as const)(
    "a Discord interaction notice is retryable only before its first part succeeds (rate limited on %s)",
    async (part) => {
      const handler = makeHandler();
      const { bot, client } = await startBot(handler, workspace);
      const interaction = new FakeCommandInteraction({
        id: "I1",
        commandName: "session",
        channelId: "C1",
        inGuild: true,
        channel: guildTextChannel,
      });
      const limited = new RateLimitError({
        global: false,
        hash: "bucket",
        limit: 1,
        majorParameter: "C1",
        method: "POST",
        retryAfter: 1000,
        route: "/messages",
        scope: "shared",
        sublimitTimeout: 0,
        timeToReset: 1000,
        url: "https://example.com/messages",
      });
      interaction[part].mockRejectedValueOnce(limited);
      const journal = startTurnJournal(
        join(workspace.stateDir, "notices.sqlite"),
        connectOfficeRecords,
      );
      onTestFinished(journal.close);
      vi.mocked(handler.handleEvent).mockImplementation(async (event, _bot, { responder }) => {
        const facts = {
          platform: "discord",
          installation: interaction.applicationId,
          conversation: interaction.channelId,
          nativeId: interaction.id,
          occurrence: interaction.id,
          actor: interaction.user.id,
          type: event.type,
          kind: "shared",
          responder,
        };
        journal.claimPublic(
          JSON.stringify([facts.platform, facts.installation, facts.conversation, facts.nativeId]),
        );
        await journal.publicFailure(facts, "x".repeat(2500));
        await journal.publicFailure(facts);
      });
      client.deliverInteraction(interaction);
      await bot.stop();
      expect(interaction.reply).toHaveBeenCalledTimes(part === "reply" ? 2 : 1);
      expect(interaction.followUp).toHaveBeenCalledOnce();
    },
  );

  test("/session slash command in shared channels replies ephemerally", async () => {
    const handler = makeHandler();
    handler.handleEvent = vi.fn(async (_event, _bot, context) => {
      await context.responder.respond("session link");
    });

    const { bot, client } = await startBot(handler, workspace);
    const interaction = new FakeCommandInteraction({
      id: "I1",
      commandName: "session",
      channelId: "C1",
      inGuild: true,
      channel: guildTextChannel,
    });

    client.deliverInteraction(interaction);
    await bot.stop();

    expect(handler.handleEvent).toHaveBeenCalledTimes(1);
    expect(vi.mocked(handler.handleEvent).mock.calls[0]?.[0]).toMatchObject({
      type: "dm",
      address: { conversationId: "C1" },
      conversationKind: "shared",
      sessionKey: "C1",
      text: "/session",
    });
    expect(interaction.reply).toHaveBeenCalledWith({
      content: "session link",
      ephemeral: true,
    });
  });

  test("/session slash command in a Discord thread uses parent channel conversationId", async () => {
    const handler = makeHandler();
    handler.handleEvent = vi.fn(async (_event, _bot, context) => {
      await context.responder.respond("session link");
    });

    const { bot, client } = await startBot(handler, workspace);

    client.deliverInteraction(
      new FakeCommandInteraction({
        id: "I2",
        commandName: "session",
        channelId: "THREAD1",
        inGuild: true,
        channel: threadChannel("C1", "thread-topic"),
      }),
    );
    await bot.stop();

    expect(handler.handleEvent).toHaveBeenCalledTimes(1);
    expect(vi.mocked(handler.handleEvent).mock.calls[0]?.[0]).toMatchObject({
      address: { conversationId: "C1" },
      sessionKey: "C1:THREAD1",
      thread_ts: "THREAD1",
      text: "/session",
    });
  });

  test.each(["foreign peer", "group DM", "bot actor"])(
    "private slash command rejects %s before recording history",
    async (source) => {
      const handler = makeHandler();
      const { bot, client } = await startBot(handler, workspace);
      const interaction = new FakeCommandInteraction({
        id: "I3",
        commandName: "model",
        channelId: "DM1",
        inGuild: false,
        channel: {
          ...dmChannel,
          type: source === "group DM" ? ChannelType.GroupDM : ChannelType.DM,
          recipientId: source === "foreign peer" ? "U2" : "U1",
        },
      });
      interaction.user.bot = source === "bot actor";
      client.deliverInteraction(interaction);
      await bot.stop();
      expect(existsSync(workspace.office(createOfficeAddress("discord", "DM1")).logPath)).toBe(
        false,
      );
      expect(handler.handleEvent).not.toHaveBeenCalled();
    },
  );

  test.each([
    ["login", ""],
    ["login", "github"],
    ["login", "forget github"],
    ["admin", ""],
  ])("Discord personal slash %s %s reaches personal admission", async (name, arg) => {
    const handler = makeHandler();
    const deliveries: string[] = [];
    const { client, bot } = await startBot(handler, workspace, {
      connect: (s) =>
        s.install(async (h) => {
          deliveries.push(s.delivery(h)!.text);
        }),
    });
    Reflect.set(client.channels, "fetch", async () => ({ ...dmChannel, id: "DM1" }));
    const interaction = new FakeCommandInteraction({
      id: "I1",
      commandName: name,
      channelId: "DM1",
      inGuild: false,
      channel: dmChannel,
    });
    interaction.options.getString = () => arg;
    client.deliverInteraction(interaction);
    await vi.waitFor(() =>
      expect(deliveries).toEqual([["/" + name, arg].filter(Boolean).join(" ")]),
    );
    await bot.stop();
    expect(handler.handleEvent).not.toHaveBeenCalled();
  });
  test.each([
    "guild",
    "foreign application",
    "peer mismatch",
    "bot",
    "replay",
    "missing id",
    "non-DM",
    "own app",
  ])("Discord personal slash rejects %s", async (attack) => {
    const handler = makeHandler();
    const deliveries: string[] = [];
    const { client, bot } = await startBot(handler, workspace, {
      connect: (s) =>
        s.install(async (h) => {
          deliveries.push(s.delivery(h)!.text);
        }),
    });
    Reflect.set(client.channels, "fetch", async () => ({
      ...dmChannel,
      id: "DM1",
      type: attack === "non-DM" ? ChannelType.GroupDM : ChannelType.DM,
      recipientId: attack === "peer mismatch" ? "U2" : "U1",
    }));
    const i = new FakeCommandInteraction({
      id: attack === "missing id" ? "" : "I1",
      commandName: "login",
      channelId: "DM1",
      inGuild: attack === "guild",
      channel: attack === "guild" ? guildTextChannel : dmChannel,
    });
    if (attack === "bot") i.user.bot = true;
    if (attack === "foreign application") i.applicationId = "OTHER";
    if (attack === "own app") i.user.id = "BOT";
    client.deliverInteraction(i);
    if (attack === "replay") client.deliverInteraction(i);
    await new Promise<void>((r) => setImmediate(r));
    await bot.stop();
    expect(handler.handleEvent).not.toHaveBeenCalled();
    expect(deliveries).toEqual(attack === "replay" ? ["/login"] : []);
    if (attack === "guild") {
      expect(i.reply.mock.calls).toEqual([
        [{ ephemeral: true, content: "Run /login in your DM with me." }],
      ]);
      expect(
        existsSync(workspace.office(createOfficeAddress("discord", i.channelId)).logPath),
      ).toBe(false);
    }
  });
  test.each(["active", "foreign application", "stopped"])(
    "guild /admin gives only the caller a DM hint: %s",
    async (state) => {
      const handler = makeHandler();
      const probe = receiptProbe(workingDir);
      const { bot, client } = await startBot(handler, workspace, {
        connect: probe.connect,
      });
      const interaction = new FakeCommandInteraction({
        id: "I1",
        commandName: "admin",
        channelId: "C1",
        inGuild: true,
        channel: guildTextChannel,
      });
      if (state === "foreign application") interaction.applicationId = "OTHER";
      if (state === "stopped") await bot.stop();
      client.deliverInteraction(interaction);
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (state !== "stopped") await bot.stop();
      expect(interaction.reply.mock.calls).toEqual(
        state === "active"
          ? [[{ ephemeral: true, content: "Run /admin in your DM with me." }]]
          : [],
      );
      expect(interaction.followUp).not.toHaveBeenCalled();
      expect(probe.commits).toHaveLength(0);
      expect(handler.handleEvent).not.toHaveBeenCalled();
    },
  );

  test("retired DM /new interaction is ignored", async () => {
    const handler = makeHandler();
    const probe = receiptProbe(workingDir);
    const { bot, client } = await startBot(handler, workspace, {
      connect: probe.connect,
    });
    const interaction = new FakeCommandInteraction({
      id: "I3",
      commandName: "new",
      channelId: "DM1",
      inGuild: false,
      channel: dmChannel,
    });

    Reflect.set(client.channels, "fetch", async () => ({ ...dmChannel, id: "DM1" }));
    client.deliverInteraction(interaction);
    await bot.stop();
    expect(probe.commits).toHaveLength(0);
    expect(handler.handleEvent).not.toHaveBeenCalled();
    expect(interaction.reply).not.toHaveBeenCalled();
  });

  test("retired guild /new interaction is ignored", async () => {
    const handler = makeHandler();
    const probe = receiptProbe(workingDir);
    const { bot, client } = await startBot(handler, workspace, {
      connect: probe.connect,
    });

    client.deliverInteraction(
      new FakeCommandInteraction({
        id: "I3-GUILD",
        commandName: "new",
        channelId: "C1",
        inGuild: true,
        channel: guildTextChannel,
      }),
    );
    await bot.stop();

    expect(probe.commits).toHaveLength(0);
    expect(handler.handleEvent).not.toHaveBeenCalled();
  });

  test("/stop slash command targets the thread session and acknowledges", async () => {
    const handler = makeHandler();
    vi.mocked(handler.isRunning).mockImplementation(
      (_address, sessionKey) => sessionKey === "C1:THREAD1",
    );
    const { bot, client } = await startBot(handler, workspace);
    const interaction = new FakeCommandInteraction({
      id: "I4",
      commandName: "stop",
      channelId: "THREAD1",
      inGuild: true,
      channel: threadChannel("C1", "thread-topic"),
    });

    client.deliverInteraction(interaction);
    await bot.stop();

    expect(handler.handleStop).toHaveBeenCalledWith(
      createOfficeAddress("discord", "C1"),
      "C1:THREAD1",
      bot,
    );
    expect(interaction.reply).toHaveBeenCalledWith({
      content: "Stopped the current conversation.",
      ephemeral: true,
    });
  });
});

describe("DiscordMessagingBot verified intake", () => {
  let workingDir: string;
  let workspace: Workspace;

  beforeEach(() => {
    workingDir = join(tmpdir(), `mikan-discord-verified-${Date.now()}`);
    mkdirSync(workingDir, { recursive: true });
    workspace = createWorkspace({ root: workingDir, stateDir: join(workingDir, "state") });
  });

  afterEach(() => {
    if (existsSync(workingDir)) rmSync(workingDir, { recursive: true, force: true });
  });

  async function admissionFor(message: DiscordIncomingMessage) {
    const handler = makeHandler();
    const probe = receiptProbe(workingDir);
    const client = new FakeDiscordClient();
    const bot = new DiscordMessagingBot(handler, {
      installIntake: officeInstallations(workspace, installSessionStorage).installDiscordIntake,
      connectPublic: publicTo(handler),
      token: "TEST_TOKEN",
      installOffice: officeInstallations(workspace, installSessionStorage).installDiscordOffice,
      client,
      connectLive: probe.connect,
    });
    await bot.start();
    client.deliverMessage({ ...message, createdTimestamp: Date.now() });
    await bot.stop();
    return probe.commits.length;
  }

  test("a resolved Discord DM cannot send through a replacement peer", async () => {
    let native!: NativeSource;
    const { bot, client } = await startBot(makeHandler(), workspace, {
      connect(source) {
        native = source;
        source.install(async () => {});
      },
    });
    const reply = vi.fn().mockResolvedValue({ channelId: "101", id: "501" });
    const dm = {
      ...dmChannel,
      id: "101",
      isTextBased: () => true,
      messages: { fetch: async () => ({ id: "401", channelId: "101", reply }) },
    };
    client.channels.fetch
      .mockResolvedValueOnce(dm as never)
      .mockResolvedValue({ ...dm, recipientId: "U2" } as never);
    vi.spyOn(client.users, "fetch").mockResolvedValue({ id: "U1", bot: false } as never);
    try {
      const route = await native.recovery!.locate("101", null, "401");
      expect(route?.peer).toBe("U1");
      await expect(route!.reply("private answer")).rejects.toThrow();
      expect(reply).not.toHaveBeenCalled();
    } finally {
      await bot.stop();
    }
  });

  test.each(["confirmed", "lost"])(
    "a stopped Discord multipart reply resumes only the unsent part with a %s acknowledgement",
    async (outcome) => {
      let native!: NativeSource;
      const probe = receiptProbe(workingDir, false, {
        disclosePrivateReply: (text) => text,
        planPrivateReply: (_, text) => native.recovery!.planFinalParts!(text),
      });
      const answer = "a".repeat(3900) + "end";
      const writes: string[] = [];
      for (const peer of ["U1", "U2", "U1", "U1"]) {
        const first = writes.length === 0;
        const client = new FakeDiscordClient();
        const journal = first
          ? undefined
          : startTurnJournal(join(workingDir, "probe.sqlite"), connectOfficeRecords);
        const bot = new DiscordMessagingBot(makeHandler(), {
          client,
          token: "fixture",
          installIntake: officeInstallations(workspace, installSessionStorage).installDiscordIntake,
          connectLive: async (source) => {
            native = source;
            if (!journal) return probe.connect(source);
            source.install(async () => {});
            await journal.connectOutbox(source.recovery).retry();
          },
        });
        const reply = async ({ components }: { components: { content: string }[] }) => {
          writes.push(components[0]!.content);
          if (first) await bot.stop();
          else if (outcome === "lost") throw Error("lost after delivery");
          return { id: String(500 + writes.length), channelId: "101" };
        };
        client.channels.fetch.mockResolvedValue({
          ...dmChannel,
          id: "101",
          recipientId: peer,
          isTextBased: () => true,
          messages: { fetch: async () => ({ id: "401", channelId: "101", reply }) },
        } as never);
        vi.spyOn(client.users, "fetch").mockResolvedValue({ id: peer, bot: false } as never);
        try {
          await bot.start();
          if (first) {
            client.deliverMessage(
              makeDiscordMessage({
                id: "401",
                channelId: "101",
                channel: dmChannel,
                content: answer,
              }),
            );
            await vi.waitFor(() => expect(probe.commits).toHaveLength(1));
            await probe.commits[0]!();
          }
          const parts = native.recovery!.planFinalParts!(answer);
          expect(parts).toHaveLength(2);
          expect(writes).toEqual(first || peer === "U2" ? parts.slice(0, 1) : parts);
        } finally {
          if (first) probe.close();
          else await bot.stop();
          journal?.close();
        }
      }
    },
  );

  test("only the confirmed Discord DM button accepts the native click", async () => {
    const probe = receiptProbe(workingDir, true);
    const { bot, client } = await startBot(makeHandler(), workspace, {
      connect: probe.connect,
    });
    const send = vi.fn().mockResolvedValue({ id: "confirmed", channelId: "DM1" });
    Reflect.set(client.channels, "fetch", async () => ({
      id: "DM1",
      type: ChannelType.DM,
      recipientId: "U1",
      isTextBased: () => true,
      send,
    }));
    try {
      client.deliverMessage(
        makeDiscordMessage({
          id: "msg",
          channelId: "DM1",
          channel: dmChannel,
          content: "issue",
          mentions: noMentions,
        }),
      );
      await vi.waitFor(() => expect(probe.commits).toHaveLength(1));
      await probe.commits.shift()!();
      expect(send).toHaveBeenCalledOnce();
      const customId = send.mock.calls[0]![0].components[0].components[0].custom_id;
      const tap = {
        isChatInputCommand: () => false,
        isButton: () => true,
        customId,
        id: "click",
        applicationId: "BOT",
        channelId: "DM1",
        channel: dmChannel,
        message: { id: "confirmed", channelId: "DM1", author: { id: "BOT" } },
        user: { id: "U1", bot: false },
        inGuild: () => false,
        deferUpdate: async () => {},
        followUp: vi.fn().mockResolvedValue(undefined),
      };
      client.emit(Events.InteractionCreate, {
        ...tap,
        message: { ...tap.message, id: "wrong" },
        id: "other-click",
      });
      client.emit(Events.InteractionCreate, tap);
      await vi.waitFor(() => expect(probe.commits).toHaveLength(1));
      expect(tap.followUp).not.toHaveBeenCalled();
      client.emit(Events.InteractionCreate, { ...tap, id: "reused" });
      await vi.waitFor(() =>
        expect(tap.followUp).toHaveBeenCalledExactlyOnceWith({
          ephemeral: true,
          content: "This button is no longer available. Ask me for a new proposal.",
        }),
      );
      await bot.stop();
      expect(probe.commits).toHaveLength(1);
    } finally {
      await bot.stop();
    }
  });
  test("the DM recipient's own message reaches Run as an admitted personal cause", async () => {
    const count = await admissionFor(
      makeDiscordMessage({
        id: "DM-OWN",
        channelId: "DM1",
        content: "hi",
        channel: dmChannel,
        mentions: noMentions,
      }),
    );
    expect(count).toBe(1);
  });

  test("a DM whose recipient is not the author is not personal", async () => {
    const count = await admissionFor(
      makeDiscordMessage({
        id: "DM-SPOOF",
        channelId: "DM1",
        content: "hi",
        channel: { ...dmChannel, recipientId: "U2" },
        mentions: noMentions,
      }),
    );
    expect(count).toBe(0);
  });

  test("a guild channel message is not personal", async () => {
    expect(await admissionFor(makeDiscordMessage({ id: "GUILD-1" }))).toBe(0);
  });
});

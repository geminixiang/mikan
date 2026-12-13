import { EventEmitter } from "node:events";
import { ChannelType, Collection, Events } from "discord.js";
import { vi } from "vitest";
import type { ConnectNativeSource, PublicConnection } from "../src/adapters/types.js";
import type { DiscordClient, DiscordTextPayload } from "../src/adapters/discord/types.js";
import { DiscordMessagingBot } from "../src/adapters/discord/bot.js";
import { SlackMessagingBot } from "../src/adapters/slack/bot.js";
import type { SlackSocketEventArgs } from "../src/adapters/slack/types.js";
import { TelegramMessagingBot } from "../src/adapters/telegram/bot.js";
import type { TelegramClient, TelegramUpdateHandler } from "../src/adapters/telegram/types.js";
import type { MessagingEventHandler } from "../src/runtime/types.js";
import type { publicOfficeSnapshots } from "../src/office/public-snapshots.js";
import { slackReceiptJournal } from "../src/test/workspace-fixture.js";

interface Ingress {
  receiptReads: Parameters<ReturnType<typeof publicOfficeSnapshots>["installSlackIntake"]>[1];
  onUpdate?: (message: { channel: string; ts: string; text?: string }) => void;
  onPost?: (message: { channel: string; text?: string; thread_ts?: string }) => void;
  thread?: string;
  handler: MessagingEventHandler;
  snapshots: ReturnType<typeof publicOfficeSnapshots>;
  stateDir: string;
  connectLive: ConnectNativeSource;
  connectPublic: PublicConnection;
}
const ok = async () => ({ ok: true });
export async function slack(input: Ingress, id: string, dm: boolean, name: string) {
  const events = new Map<string, (args: SlackSocketEventArgs) => unknown>();
  const team = "TACME",
    user = "U-fixture";
  const bot = new SlackMessagingBot(input.handler, {
    ...input,
    installIntake: (lookup) => input.snapshots.installSlackIntake(lookup, input.receiptReads),
    installReplyHistory: input.snapshots.installSlackReply,
    installPublicVisibility: input.snapshots.installSlack,
    receiptJournal: slackReceiptJournal(input.stateDir),
    appToken: "fixture",
    botToken: "fixture",
    socket: { on: (event, cb) => events.set(event, cb), start: ok, disconnect: async () => {} },
    fetch: globalThis.fetch,
    webApi: {
      auth: { test: async () => ({ ok: true, team_id: team, user_id: "BOT" }) },
      chat: {
        postMessage: async (message) => {
          input.onPost?.(message);
          return { ok: true, channel: message.channel, ts: "12.1" };
        },
        postEphemeral: ok,
        update: async (message) => {
          input.onUpdate?.(message);
          return { ok: true, channel: message.channel, ts: message.ts };
        },
        delete: ok,
      },
      conversations: {
        open: ok,
        history: async () => ({ ok: true, messages: [] }),
        replies: async () => ({ ok: true, messages: [] }),
        list: async () => ({ ok: true, channels: [] }),
        info: async ({ channel }) => ({
          ok: true,
          channel: channel.startsWith("D")
            ? { id: channel, is_im: true, user }
            : {
                id: channel,
                context_team_id: team,
                is_channel: true,
                is_member: true,
                is_private: false,
              },
        }),
      },
      users: {
        info: async () => ({
          ok: true,
          user: { id: user, team_id: team, is_bot: false, is_app_user: false },
        }),
        list: async () => ({ ok: true, members: [] }),
      },
      reactions: { add: ok },
      files: { uploadV2: ok },
      apiCall: ok,
    },
  });
  await bot.start();
  return {
    stop: () => bot.stop(),
    deliver: () => {
      const event = {
        type: "message",
        channel: id,
        channel_type: dm ? "im" : "channel",
        user,
        ts: `${Math.ceil(Date.now() / 1000) + 1}.0001`,
        text: "<@BOT> inspect",
        thread_ts: input.thread,
        subtype: "file_share",
        files: [
          {
            id: "file",
            name,
            url_private_download: `https://files.slack.com/${name}`,
            url_private: `https://files.slack.com/${name}`,
          },
        ],
      };
      return events.get("message")!({
        ack: async () => {},
        body: { type: "event_callback", team_id: team, event },
        event,
      });
    },
  };
}
export async function telegram(input: Ingress, id: string, dm: boolean, name: string) {
  let receive!: TelegramUpdateHandler;
  const api = {
    getMe: async () => ({ id: 99, username: "fixture_bot" }),
    setMyCommands: ok,
    getFile: async () => ({ file_path: name }),
    getChat: async () => ({ type: "private", id: Number(id) }),
    sendMessage: async (channel: number, text: string) => {
      input.onPost?.({ channel: String(channel), text });
      return { chat: { id: channel }, message_id: 12 };
    },
    editMessageText: async (channel: number, msg: number, text: string) => {
      input.onUpdate?.({ channel: String(channel), ts: String(msg), text });
      return { chat: { id: channel }, message_id: msg };
    },
    sendChatAction: ok,
    setMessageReaction: ok,
  };
  const client: TelegramClient = {
    api: api as unknown as TelegramClient["api"],
    catch: () => {},
    command: () => {},
    on: (event, cb) => {
      if (event === "message") receive = cb;
    },
    start: async () => {},
    stop: async () => {},
  };
  const bot = new TelegramMessagingBot(input.handler, {
    ...input,
    installIntake: input.snapshots.installTelegramIntake,
    client,
    token: "fixture",
  });
  await bot.start();
  return {
    stop: () => bot.stop(),
    deliver: () =>
      receive({
        update: { update_id: 10 },
        callbackQuery: undefined,
        message: {
          message_id: 11,
          date: Math.ceil(Date.now() / 1000) + 1,
          chat: dm
            ? { id: Number(id), type: "private", first_name: "Peer" }
            : { id: Number(id), type: "group", title: "Fixture" },
          from: { id: dm ? Number(id) : 42, is_bot: false, first_name: "Peer" },
          caption: "@fixture_bot inspect",
          document: { file_id: "file", file_unique_id: "file", file_name: name },
        },
      }),
  };
}
export async function discord(input: Ingress, id: string, dm: boolean, name: string) {
  const events = new EventEmitter();
  const client = Object.assign(events, {
    channels: {
      fetch: async (channel: string) =>
        dm && channel === id
          ? {
              id,
              type: ChannelType.DM,
              recipientId: "peer",
              isTextBased: () => true,
              messages: {
                fetch: async (msg: string) => ({
                  reply: async (p: DiscordTextPayload) => {
                    if (msg !== "11") throw Error("wrong parent");
                    if (!p.components[0]) throw Error("Missing Discord reply text display");
                    input.onPost?.({ channel, text: p.components[0].content });
                    return { channelId: id, id: "12" };
                  },
                }),
                edit: async (msg: string, p: DiscordTextPayload) => {
                  if (!p.components[0]) throw Error("Missing Discord edit text display");
                  input.onUpdate?.({ channel, ts: msg, text: p.components[0].content });
                  return { channelId: id, id: msg };
                },
              },
            }
          : null,
    },
    users: {
      fetch: async (user: string) => {
        if (user !== "peer") throw Error("unexpected user fetch");
        return { id: user, bot: false };
      },
    },
    guilds: { cache: new Collection<string, import("discord.js").Guild>() },
    login: async () => {
      events.emit(Events.ClientReady, {
        user: { id: "BOT", tag: "fixture" },
        application: { commands: { set: ok } },
      });
      return "ready";
    },
    destroy: async () => {},
  });
  const bot = new DiscordMessagingBot(input.handler, {
    ...input,
    installIntake: input.snapshots.installDiscordIntake,
    installOffice: input.snapshots.installDiscordOffice,
    client: client as unknown as DiscordClient,
    token: "fixture",
  });
  await bot.start();
  return {
    stop: () => bot.stop(),
    deliver: () =>
      events.emit(Events.MessageCreate, {
        id: "11",
        channelId: id,
        createdTimestamp: Date.now(),
        createdAt: new Date(),
        content: "<@BOT> inspect",
        author: { id: "peer", username: "Peer", bot: false },
        channel: {
          type: dm ? ChannelType.DM : ChannelType.GuildText,
          recipientId: dm ? "peer" : undefined,
          isThread: () => false,
          name: "fixture",
        },
        mentions: { users: { has: () => true } },
        attachments: new Map([["file", { name, url: `https://example.com/${name}` }]]),
        react: vi.fn(),
      }),
  };
}

import type { EdgeFacts, VerifiedInteraction } from "../../identity/types.js";
import type { WebClient } from "@slack/web-api";
import type { SlackSocketConnection, SlackSocketEventArgs, SlackWebApi } from "./types.js";
import { isOrdinaryControl } from "../commands/manifest.js";
import { isRecord } from "../../unknown-values.js";

interface SlackReceiptTransport {
  ordinaryChannel?(args: SlackSocketEventArgs): Promise<void>;
  publishFiles(
    channel: string,
    files: readonly { id: string; name: string; url: string }[],
  ): Promise<readonly { name: string; workspaceFile: string }[]>;
  socket: Pick<SlackSocketConnection, "on">;
  web: {
    auth: SlackWebApi["auth"];
    users: Pick<WebClient["users"], "info">;
    conversations: Pick<SlackWebApi["conversations"], "info">;
    chat: Pick<SlackWebApi["chat"], "postMessage">;
  };
}

interface PeerCheck {
  web: SlackReceiptTransport["web"];
  installation: string;
  channel: string;
}
async function verifiedPeer({ web, installation, channel }: PeerCheck) {
  const info = await web.conversations.info({ channel });
  const user = isRecord(info.channel) ? info.channel.user : undefined;
  if (!info.ok || info.channel?.is_im !== true || typeof user !== "string" || !user)
    return undefined;
  const actor = await web.users.info({ user });
  if (
    !actor.ok ||
    actor.user?.id !== user ||
    actor.user.team_id !== installation ||
    actor.user.is_bot !== false ||
    actor.user.is_app_user !== false ||
    actor.user.deleted
  )
    return undefined;
  return user;
}

function slackRecovery(web: SlackReceiptTransport["web"], installation: string) {
  return {
    platform: "slack",
    installation,
    async locate(channel: string, thread: string | null) {
      const peer = await verifiedPeer({ web, installation, channel });
      if (!peer) return undefined;
      return {
        peer,
        reply: async (text: string) => {
          await web.chat.postMessage({ channel, thread_ts: thread ?? undefined, text });
        },
      };
    },
  };
}

type Delivery = Readonly<{
  thread: string | null;
  text: string;
  materialize(): Promise<readonly Readonly<{ name: string; workspaceFile: string }>[]>;
  reply(text: string): Promise<void>;
}>;

function nativeFiles(value: unknown) {
  return (Array.isArray(value) ? value : []).map((file: unknown) => {
    if (!isRecord(file) || typeof file.id !== "string" || typeof file.name !== "string")
      throw new Error("Missing native file identity");
    const url = file.url_private_download ?? file.url_private;
    if (typeof url !== "string") throw new Error("Missing native file URL");
    return Object.freeze({ id: file.id, name: file.name, url });
  });
}

export async function listenSlackReceipts({
  socket,
  web,
  publishFiles,
  ordinaryChannel,
}: SlackReceiptTransport) {
  const auth = await web.auth.test();
  const installation = auth.team_id;
  const botUser = auth.user_id;
  if (!auth.ok || !installation || !botUser)
    throw new Error("Slack intake requires an authenticated installation");
  const facts = new WeakMap<VerifiedInteraction, EdgeFacts>();
  const deliveries = new WeakMap<VerifiedInteraction, Delivery>();
  let installed = false;
  return Object.freeze({
    recovery: slackRecovery(web, installation),
    evidence: (handle: VerifiedInteraction) => facts.get(handle),
    delivery: (handle: VerifiedInteraction) => deliveries.get(handle),
    install(receive: (handle: VerifiedInteraction) => Promise<void>) {
      if (installed) throw new Error("Listener already installed");
      installed = true;
      socket.on("message", async ({ body, event, ack }) => {
        if (
          !isRecord(body) ||
          body.team_id !== installation ||
          !isRecord(event) ||
          event.type !== "message"
        ) {
          await ack();
          return;
        }
        if (event.channel_type !== "im") {
          if (ordinaryChannel && ["channel", "group", "mpim"].includes(String(event.channel_type)))
            await ordinaryChannel({ body, event, ack });
          else await ack();
          return;
        }
        const { channel, user, ts, text, thread_ts } = event;
        if (
          typeof channel !== "string" ||
          !channel ||
          typeof user !== "string" ||
          !user ||
          user === botUser ||
          typeof ts !== "string" ||
          !ts ||
          typeof text !== "string" ||
          (thread_ts !== undefined && typeof thread_ts !== "string")
        ) {
          await ack();
          return;
        }
        const thread = thread_ts ?? null;
        const origin =
          event.app_id ||
          event.bot_id ||
          event.bot_profile ||
          (event.subtype && event.subtype !== "file_share")
            ? "app"
            : "own_message";
        const files = nativeFiles(event.files);
        const privatePeer = await verifiedPeer({ web, installation, channel });
        if (!privatePeer || privatePeer !== user) {
          await ack();
          return;
        }
        if (origin === "own_message" && ordinaryChannel && isOrdinaryControl(text)) {
          await ordinaryChannel({ body, event, ack });
          return;
        }
        const handle = Object.freeze({}) as VerifiedInteraction;
        facts.set(
          handle,
          Object.freeze({
            office: Object.freeze({ platform: "slack", conversationId: channel }),
            installation,
            user,
            peer: privatePeer,
            kind: "direct",
            occurrence: `slack:${channel}:${ts}`,
            origin,
          }),
        );
        deliveries.set(
          handle,
          Object.freeze({
            thread,
            text,
            materialize: async () => (files.length ? publishFiles(channel, files) : []),
            reply: async (result: string) => {
              await web.chat.postMessage({ channel, thread_ts: thread ?? undefined, text: result });
            },
          }),
        );
        await receive(handle);
        await ack();
      });
    },
  });
}

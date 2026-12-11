import type { EdgeFacts, VerifiedInteraction } from "../../identity/types.js";
import type { WebClient } from "@slack/web-api";
import type { SlackSocketConnection, SlackWebApi } from "./types.js";
import { isRecord } from "../../unknown-values.js";

interface SlackReceiptTransport {
  socket: Pick<SlackSocketConnection, "on">;
  web: {
    auth: SlackWebApi["auth"];
    users: Pick<WebClient["users"], "info">;
    conversations: Pick<SlackWebApi["conversations"], "info">;
    chat: Pick<SlackWebApi["chat"], "postMessage">;
  };
}

export async function listenSlackReceipts({ socket, web }: SlackReceiptTransport) {
  const auth = await web.auth.test();
  const installation = auth.team_id;
  const botUser = auth.user_id;
  if (!auth.ok || !installation || !botUser)
    throw new Error("Slack intake requires an authenticated installation");
  const facts = new WeakMap<VerifiedInteraction, EdgeFacts>();
  type Delivery = Readonly<{
    thread: string | null;
    text: string;
    attachments: readonly Readonly<{ name: string }>[];
    reply(text: string): Promise<void>;
  }>;
  const deliveries = new WeakMap<VerifiedInteraction, Delivery>();
  let installed = false;
  return Object.freeze({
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
          event.type !== "message" ||
          event.channel_type !== "im"
        ) {
          await ack();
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
          event.app_id || event.bot_id || event.bot_profile || event.subtype
            ? "app"
            : "own_message";
        const attachments = Object.freeze(
          (Array.isArray(event.files) ? event.files : []).flatMap((file: unknown) =>
            isRecord(file) && typeof file.name === "string"
              ? [Object.freeze({ name: file.name })]
              : [],
          ),
        );
        const [info, actor] = await Promise.all([
          web.conversations.info({ channel }),
          web.users.info({ user }),
        ]);
        if (
          !actor.ok ||
          actor.user?.id !== user ||
          actor.user.team_id !== installation ||
          actor.user.is_bot !== false ||
          actor.user.is_app_user !== false ||
          actor.user.deleted
        ) {
          await ack();
          return;
        }
        const privatePeer = isRecord(info.channel) ? info.channel.user : undefined;
        if (!info.ok || info.channel?.is_im !== true || !privatePeer || privatePeer !== user) {
          await ack();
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
            attachments,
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

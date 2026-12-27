import { slackDiagnosticParts } from "./response-lifecycle.js";
import { privateResponseParts } from "../response-parts.js";
import type { WorkSignal, PrivateStream, NativeDisplay } from "../types.js";
import type { NativeDelivery, NativeRecovery } from "../types.js";
import { OWNER_BUTTON_PREFIX, nativeOwnerButton } from "../owner-button.js";
import type { EdgeFacts, VerifiedInteraction } from "../../identity/types.js";
import { WebAPIPlatformError, type ChatPostMessageResponse, type WebClient } from "@slack/web-api";
import type {
  SlackSocketConnection,
  SlackSocketEventArgs,
  SlackWebApi,
  SlackMessagingBotOptions,
} from "./types.js";
import { createHash } from "node:crypto";
import {
  isCommandText,
  isOrdinaryControl,
  personalSlashCommand,
  isRetiredNewCommand,
} from "../commands/manifest.js";
import { matchMagicWord } from "../intake.js";
import { isRecord } from "../../unknown-values.js";

interface PersonalSlashRouting {
  ordinary(args: SlackSocketEventArgs): Promise<void>;
  claim: SlackMessagingBotOptions["claimPersonalSlash"];
}
import type { renderSlackBlocks } from "./blocks.js";

import { installAction, installConfirmation } from "./install-confirmation.js";
import { handoffActions, type DmHandoffs } from "./dm-handoff.js";
import type { InstallHost } from "./types.js";
interface SlackReceiptTransport {
  handoffs?: DmHandoffs;
  installHost?: InstallHost;
  stream?: (channel: string, thread: string, peer: string, installation: string) => PrivateStream;
  messagingInfo?: () => NativeDisplay;
  renderReply?: (text: string, buttons?: readonly string[]) => ReturnType<typeof renderSlackBlocks>;
  workSignal?: (
    channel: string,
    thread: string | null,
    occurrence: string,
    kind: WorkSignal,
    active: () => boolean,
  ) => Promise<void>;
  slash?: PersonalSlashRouting;
  ordinaryAction?(args: SlackSocketEventArgs): Promise<void>;
  ordinaryChannel?(args: SlackSocketEventArgs, verifiedPeer?: string): Promise<void>;
  installIntake?: SlackMessagingBotOptions["installIntake"];
  download?(url: string, destination: string): Promise<void>;
  current?(installation: string): boolean;
  socket: Pick<SlackSocketConnection, "on">;
  web: {
    files?: SlackWebApi["files"];
    postOnce?: SlackWebApi["chat"]["postMessage"];
    auth: SlackWebApi["auth"];
    users: Pick<WebClient["users"], "info">;
    conversations: Pick<SlackWebApi["conversations"], "info">;
    chat: Pick<SlackWebApi["chat"], "postMessage"> &
      Partial<Pick<SlackWebApi["chat"], "postEphemeral" | "update">>;
  };
}

interface PeerCheck {
  web: Pick<SlackReceiptTransport["web"], "users" | "conversations">;
  installation: string;
  channel: string;
}
export async function verifiedPeer({ web, installation, channel }: PeerCheck) {
  if (!installation?.trim() || !channel?.trim()) return undefined;
  const info = await web.conversations.info({ channel });
  const user = isRecord(info.channel) ? info.channel.user : undefined;
  if (
    !info.ok ||
    info.channel?.is_im !== true ||
    info.channel.id !== channel ||
    typeof user !== "string" ||
    !user.trim()
  )
    return undefined;
  return verifiedHuman(web.users, installation, user);
}

export async function verifiedHuman(
  users: SlackReceiptTransport["web"]["users"],
  installation: string,
  user: string,
) {
  const actor = await users.info({ user });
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

function slackReply(
  web: SlackReceiptTransport["web"],
  channel: string,
  thread: string | null,
  active?: () => boolean | undefined,
  renderReply?: SlackReceiptTransport["renderReply"],
): NativeDelivery["reply"] {
  return async (text, confirm, refused) => {
    if (active?.() === false) throw Error("Slack installation retired");
    const payload = {
      channel,
      thread_ts: thread ?? undefined,
      ...(renderReply ? renderReply(text) : { text }),
    };
    const postOnce = refused ? web.postOnce : undefined;
    const sent: ChatPostMessageResponse = postOnce
      ? await postOnce(payload).catch((error: unknown) => {
          if (error instanceof WebAPIPlatformError && error.data.ok === false) return error.data;
          throw error;
        })
      : await web.chat.postMessage(payload);
    if (
      refused &&
      postOnce &&
      sent.ok === false &&
      !sent.ts &&
      !sent.message &&
      (sent.error === "not_in_channel" || sent.error === "channel_not_found")
    )
      return refused();
    if (
      !sent.ok ||
      sent.channel !== channel ||
      !sent.ts ||
      (sent.message?.thread_ts !== undefined && sent.message.thread_ts !== thread) ||
      ("thread_ts" in sent && sent.thread_ts !== undefined && sent.thread_ts !== thread)
    )
      throw new Error("Slack did not confirm the reply in this channel");
    confirm?.({ channel, message: sent.ts });
  };
}
function privateSlackEdit(
  web: SlackReceiptTransport["web"],
  channel: string,
  active: () => boolean,
  renderReply: SlackReceiptTransport["renderReply"],
) {
  return web.chat.update
    ? async (message: string, text: string, buttons?: readonly string[]) => {
        if (!active()) throw Error("Slack installation retired");
        const send = (shown?: readonly string[]) => {
          if (!active()) throw Error("Slack installation retired");
          return web.chat.update!({
            channel,
            ts: message,
            ...(buttons && renderReply ? renderReply(text, shown) : { text }),
          });
        };
        const updated = await send(buttons).catch((err) => {
          if (
            !buttons?.length ||
            !isRecord(err) ||
            !isRecord(err.data) ||
            err.data.ok !== false ||
            err.data.error !== "invalid_blocks"
          )
            throw err;
          return send();
        });
        if (!updated.ok || updated.channel !== channel || updated.ts !== message)
          throw Error("Unconfirmed Slack progress edit");
      }
    : undefined;
}
type SlackRecoveryOptions = Pick<
  SlackReceiptTransport,
  "web" | "current" | "workSignal" | "renderReply" | "stream"
>;
function slackDiagnostic(
  web: SlackReceiptTransport["web"],
  channel: string,
  thread: string | null,
  current: () => boolean,
  renderReply: SlackReceiptTransport["renderReply"],
) {
  return async (text: string, message: string | undefined, active: () => boolean) => {
    const root = message ?? thread;
    if (!root) throw Error("No confirmed Slack diagnostic destination");
    const send = slackReply(web, channel, root, () => active() && current(), renderReply);
    for (const part of slackDiagnosticParts(text)) await send(part);
  };
}
function slackRecovery(
  installation: string,
  { web, current, workSignal, renderReply, stream }: SlackRecoveryOptions,
) {
  return {
    platform: "slack",
    retired: () => current?.(installation) === false,
    planFinalParts: (text: string) => privateResponseParts("slack", text),
    installation,
    async locateFile({
      office: channel,
      thread,
      kind,
      peer,
    }: Parameters<NonNullable<NativeRecovery["locateFile"]>>[0]) {
      const files = web.files;
      if (!files || current?.(installation) === false) return;
      if (kind === "direct") {
        if ((await verifiedPeer({ web, installation, channel })) !== peer) return;
      } else {
        const info = await web.conversations.info({ channel });
        if (
          peer !== "shared" ||
          !info.ok ||
          info.channel?.id !== channel ||
          (info.channel.context_team_id && info.channel.context_team_id !== installation) ||
          !(info.channel.is_channel || info.channel.is_group || info.channel.is_mpim) ||
          info.channel.is_im
        )
          return;
      }
      if (current?.(installation) === false) return;
      return async (bytes: Uint8Array, filename: string, title?: string) => {
        const destination =
          thread === null ? { channel_id: channel } : { channel_id: channel, thread_ts: thread };
        const ack = await files.uploadV2({
          ...destination,
          file: Buffer.from(bytes),
          filename,
          title,
        });
        const completions = "files" in ack && ack.files;
        if (
          !ack.ok ||
          !Array.isArray(completions) ||
          completions.length !== 1 ||
          !completions[0]?.ok ||
          !completions[0]?.files?.[0]?.id
        )
          throw Error("Unconfirmed Slack file");
      };
    },
    async deliverSharedFailure(
      channel: string,
      thread: string | null,
      occurrence: string,
      text: string,
    ) {
      const sent = await web.chat.postMessage({ channel, thread_ts: thread ?? occurrence, text });
      if (!sent.ok || sent.channel !== channel || !sent.ts)
        throw new Error("Slack did not confirm the setup notice");
    },
    async locate(channel: string, thread: string | null, occurrence: string) {
      const peer = await verifiedPeer({ web, installation, channel });
      if (!peer) return undefined;
      const prefix = `slack:${channel}:`;
      const incoming = occurrence.startsWith(prefix) ? occurrence.slice(prefix.length) : "";
      const diagnosticThread = thread ?? (/^\d+\.\d+$/.test(incoming) ? incoming : null);
      return {
        peer,
        confirmGitHub: githubConfirmationSender({ web, current, installation }, channel, thread),
        stream: thread ? stream?.(channel, thread, peer, installation) : undefined,
        signal: workSignal
          ? (kind: WorkSignal, active: () => boolean) =>
              workSignal(
                channel,
                thread,
                occurrence,
                kind,
                () => active() && current?.(installation) !== false,
              )
          : undefined,
        postDiagnostic: slackDiagnostic(
          web,
          channel,
          diagnosticThread,
          () => current?.(installation) !== false,
          renderReply,
        ),
        editPreview: privateSlackEdit(
          web,
          channel,
          () => current?.(installation) !== false,
          renderReply,
        ),
        reply: slackReply(web, channel, thread, () => current?.(installation), renderReply),
      };
    },
  };
}

type Delivery = NativeDelivery;
const githubLoginAction = "mikan.github.signin";
const confirmAction = "mikan.github.confirm";
const cancelAction = "mikan.github.cancel";
function githubConfirmationSender(
  { web, current, installation }: Pick<MessageListenerOptions, "web" | "installation" | "current">,
  channel: string,
  thread: string | null,
) {
  return async (account: string, version: string, fallback: string) => {
    if (!current?.(installation)) throw Error("Slack installation retired");
    const sent = await (web.postOnce ?? web.chat.postMessage.bind(web.chat))({
      channel,
      thread_ts: thread ?? undefined,
      text: fallback,
      unfurl_links: false,
      unfurl_media: false,
      blocks: [
        {
          type: "section",
          text: {
            type: "plain_text",
            text: `Is ${account} your GitHub account? Confirm only if you signed in. Mikan will continue the original request if safe.`,
          },
        },
        {
          type: "actions",
          elements: [
            {
              type: "button",
              style: "primary",
              text: { type: "plain_text", text: "Confirm and continue" },
              action_id: confirmAction,
              value: version,
            },
            {
              type: "button",
              text: { type: "plain_text", text: "Cancel" },
              action_id: cancelAction,
              value: version,
            },
          ],
        },
      ],
    });
    if (
      !current(installation) ||
      !sent.ok ||
      sent.channel !== channel ||
      !sent.ts ||
      (sent.message?.thread_ts ?? null) !== thread
    )
      throw Error("Unconfirmed GitHub account prompt");
    return sent.ts;
  };
}

function githubLoginSender(
  { web, installation, current }: Pick<MessageListenerOptions, "web" | "installation" | "current">,
  channel: string,
  thread: string | null,
  peer: string,
) {
  return async (url: string) => {
    if (
      !current?.(installation) ||
      (await verifiedPeer({ web, installation, channel })) !== peer ||
      !current(installation)
    )
      throw Error("GitHub login destination changed");
    const text =
      "Connect GitHub to work on this request. Use only your account, then confirm it in this DM. This link expires in 10 minutes. Ignore it to decline.";
    const sent = await web.chat.postMessage({
      channel,
      thread_ts: thread ?? undefined,
      text,
      unfurl_links: false,
      unfurl_media: false,
      blocks: [
        { type: "section", text: { type: "plain_text", text } },
        {
          type: "actions",
          elements: [
            {
              type: "button",
              text: { type: "plain_text", text: "Connect GitHub" },
              action_id: githubLoginAction,
              url,
            },
          ],
        },
      ],
    });
    if (
      !current(installation) ||
      !sent.ok ||
      sent.channel !== channel ||
      !sent.ts ||
      (sent.message?.thread_ts ?? null) !== thread
    )
      throw Error("Slack did not confirm GitHub login prompt");
  };
}

function slackButtonSender(
  web: SlackReceiptTransport["web"],
  channel: string,
  thread: string | null,
): NonNullable<Delivery["replyWithButton"]> {
  return async (text, button) => {
    const sent = await web.chat.postMessage({
      channel,
      thread_ts: thread ?? undefined,
      text,
      blocks: [
        {
          type: "actions",
          elements: [
            {
              type: "button",
              text: { type: "plain_text", text: button.actionId },
              action_id: OWNER_BUTTON_PREFIX + button.actionId,
              value: button.value,
            },
          ],
        },
      ],
    });
    if (!sent.ok || sent.channel !== channel || !sent.ts)
      throw new Error("Slack did not confirm the owner button");
    return { channel: sent.channel, message: sent.ts };
  };
}
interface ActionListenerOptions extends Pick<SlackReceiptTransport, "handoffs" | "current"> {
  approvals?: ReturnType<typeof installConfirmation>;
  web: SlackReceiptTransport["web"];
  installation: string;
  ordinary: NonNullable<SlackReceiptTransport["ordinaryAction"]>;
  capture: (facts: EdgeFacts, delivery: Delivery) => Promise<void>;
}
function personalAction(a: unknown) {
  return (
    isRecord(a) &&
    typeof a.action_id === "string" &&
    (a.action_id.startsWith(OWNER_BUTTON_PREFIX) ||
      a.action_id === confirmAction ||
      a.action_id === cancelAction)
  );
}
type Route = Parameters<DmHandoffs["click"]>[0] & Record<"action" | "value", string>;
type Tap = Route & { thread: string | null };
function hostedTap(options: ActionListenerOptions, tap: Tap, card: Record<string, unknown>) {
  const { web, capture } = options;
  const { installation, channel, owner, action, value } = tap;
  const message = String(card.ts);
  if (action === installAction) return void options.approvals?.confirm(tap, card, value);
  return options.handoffs?.click(tap, message, action, value, (text) =>
    capture(
      {
        office: { platform: "slack", conversationId: channel },
        installation,
        user: owner,
        peer: owner,
        kind: "direct",
        occurrence: `slack:${channel}:${message}`,
        origin: "own_message",
      },
      {
        text,
        thread: null,
        materialize: async () => [],
        offerGitHubLogin: githubLoginSender(options, channel, null, owner),
        replyWithButton: slackButtonSender(web, channel, null),
        reply: slackReply(web, channel, null, () => options.current?.(installation)),
      },
    ),
  );
}
function ownerActionListener(options: ActionListenerOptions) {
  const { web, installation, ordinary, capture } = options;
  return async (args: SlackSocketEventArgs) => {
    const body = args.body;
    if (!isRecord(body) || !Array.isArray(body.actions)) return ordinary(args);
    if (
      body.actions.length === 1 &&
      isRecord(body.actions[0]) &&
      body.actions[0].action_id === githubLoginAction
    )
      return args.ack();
    const marked = body.actions.filter(personalAction);
    if (!marked.length) return ordinary(args);
    await args.ack();
    const [a] = marked;
    if (
      body.type !== "block_actions" ||
      body.actions.length !== 1 ||
      !isRecord(a) ||
      a.type !== "button" ||
      typeof a.action_id !== "string" ||
      typeof a.value !== "string" ||
      !isRecord(body.team) ||
      body.team.id !== installation ||
      !isRecord(body.user) ||
      !isRecord(body.container) ||
      !isRecord(body.channel) ||
      !isRecord(body.message)
    )
      return;
    const channel = body.channel.id,
      message = body.message.ts,
      thread = body.container.thread_ts ?? null;
    const occurrence =
      typeof a.action_ts === "string" && /^\d+\.\d+$/.test(a.action_ts)
        ? a.action_ts
        : typeof body.trigger_id === "string"
          ? body.trigger_id.trim()
          : "";
    const github = a.action_id === confirmAction || a.action_id === cancelAction;
    if ((body.message.thread_ts ?? null) !== thread) return;
    if (
      github &&
      (!/^[0-9a-f-]{36}$/.test(a.value) ||
        !channel ||
        typeof channel !== "string" ||
        !channel.startsWith("D"))
    )
      return;
    const hosted = a.action_id === installAction || handoffActions.includes(a.action_id);
    const button =
      github || hosted
        ? { actionId: a.action_id, value: a.value }
        : nativeOwnerButton(`${a.action_id}:${a.value}`);
    if (
      !occurrence ||
      !button ||
      typeof channel !== "string" ||
      !channel ||
      typeof message !== "string" ||
      !message ||
      channel !== body.container.channel_id ||
      message !== body.container.message_ts ||
      (thread !== null && typeof thread !== "string")
    )
      return;
    const peer = await verifiedPeer({ web, installation, channel });
    if (!peer || peer !== body.user.id) return;
    const tap = { installation, channel, owner: peer, thread, action: a.action_id, value: a.value };
    if (hosted) return hostedTap(options, tap, body.message);
    await capture(
      {
        office: { platform: "slack", conversationId: channel },
        installation,
        user: peer,
        peer,
        kind: "direct",
        origin: "owner_action",
        occurrence: `button:${channel}:${occurrence}`,
        click: Object.freeze({ ...button, channel, message }),
      },
      {
        text: "",
        thread,
        materialize: async () => [],
        ephemeral: async (text) => {
          await web.chat.postEphemeral?.({
            channel,
            user: peer,
            thread_ts: thread ?? undefined,
            text,
          });
        },
        reply: slackReply(web, channel, thread),
      },
    );
  };
}

export function humanFileShare(body: unknown, event: unknown, text: string, installation: string) {
  return (
    isRecord(body) &&
    body.type === "event_callback" &&
    body.team_id === installation &&
    body.event === event &&
    isRecord(event) &&
    event.type === "message" &&
    event.subtype === "file_share" &&
    Array.isArray(event.files) &&
    event.files.length > 0 &&
    !["app_id", "bot_id", "bot_profile", "webhook_id", "username"].some((key) => key in event) &&
    [event.team, event.user_team, event.source_team].every(
      (team) => team === undefined || team === installation,
    ) &&
    !isCommandText(text) &&
    !matchMagicWord(text)
  );
}

function nativeFiles(value: unknown) {
  const files = [];
  for (const file of Array.isArray(value) ? value : []) {
    if (!isRecord(file) || typeof file.id !== "string" || typeof file.name !== "string")
      return undefined;
    const url = file.url_private_download ?? file.url_private;
    if (typeof url !== "string" || !url) return undefined;
    files.push(Object.freeze({ id: file.id, name: file.name, url }));
  }
  return files;
}

interface MessageListenerOptions extends Pick<
  SlackReceiptTransport,
  "web" | "download" | "ordinaryChannel" | "current"
> {
  installation: string;
  botUser: string;
  enter: ReturnType<NonNullable<SlackMessagingBotOptions["installIntake"]>> | undefined;
  receipts: WeakMap<
    object,
    NonNullable<ReturnType<Parameters<NonNullable<SlackMessagingBotOptions["installIntake"]>>[0]>>
  >;
  approvals?: ActionListenerOptions["approvals"];
  capture: ActionListenerOptions["capture"];
}
interface VerifiedDmFiles {
  channel: string;
  user: string;
  ts: string;
  thread?: string;
  text: string;
  privatePeer: string;
  files: ReturnType<typeof nativeFiles>;
  origin: string;
}
function verifiedDmFiles(
  { enter, receipts, download, current, installation }: MessageListenerOptions,
  { channel, user, ts, thread, text, privatePeer, files, origin }: VerifiedDmFiles,
): NativeDelivery["materialize"] {
  const actual = Object.freeze({});
  const items = (files ?? []).map(({ id, name, url }) => ({
    nativeId: id,
    name,
    download: (dest: string) => {
      if (!download) throw new Error("No file transport");
      return download(url, dest);
    },
  }));
  receipts.set(
    actual,
    Object.freeze({
      channel,
      installation,
      user,
      ts,
      thread: thread ?? undefined,
      text,
      control: origin === "own_message" ? true : undefined,
      verifiedSlackFileShare: origin === "human_file" ? true : undefined,
      directPeer: privatePeer,
      files: (files ?? []).map((f) => f.name),
      items,
      bot: false,
    }),
  );
  let staged: ReturnType<NativeDelivery["materialize"]> | undefined;
  return async () => {
    if (files && !items.length) return [];
    if (!enter || !current?.(installation) || (origin !== "own_message" && origin !== "human_file"))
      throw new Error("Inactive Slack file receipt");
    if (!files) return undefined;
    return (staged ??= enter(actual, async (receipt) => {
      const { saved, failed } = await receipt.stageFiles();
      if (failed.length) return undefined;
      return saved;
    }));
  };
}
function installOffer(options: MessageListenerOptions, dm: VerifiedDmFiles) {
  const { channel, user, ts, thread, files, origin } = dm;
  return origin === "own_message" && files?.length === 0
    ? options.approvals?.offer({
        installation: options.installation,
        channel,
        thread: thread ?? null,
        owner: user,
        occurrence: ts,
      })
    : undefined;
}
function messageListener(options: MessageListenerOptions) {
  const { web, ordinaryChannel, installation, botUser, capture } = options;
  return async ({ body, event, ack }: SlackSocketEventArgs) => {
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
    const { channel, user, ts, thread_ts } = event;
    const text = event.text === undefined && event.subtype === "file_share" ? "" : event.text;
    if (
      typeof channel !== "string" ||
      !channel ||
      typeof user !== "string" ||
      !user ||
      user === botUser ||
      typeof ts !== "string" ||
      !ts ||
      typeof text !== "string" ||
      isRetiredNewCommand(text) ||
      (thread_ts !== undefined && typeof thread_ts !== "string")
    ) {
      await ack();
      return;
    }
    const thread = thread_ts ?? null;
    if (
      event.subtype === "file_share" &&
      (!channel.startsWith("D") || !humanFileShare(body, event, text, installation))
    ) {
      await ack();
      return;
    }
    const origin =
      event.subtype === "file_share"
        ? "human_file"
        : event.app_id || event.bot_id || event.bot_profile || event.subtype
          ? "app"
          : "own_message";
    const files = nativeFiles(event.files);
    const privatePeer = await verifiedPeer({ web, installation, channel });
    if (!privatePeer || privatePeer !== user) {
      await ack();
      return;
    }
    if (origin === "own_message" && ordinaryChannel && isOrdinaryControl(text)) {
      await ordinaryChannel({ body, event, ack }, privatePeer);
      return;
    }
    const dm = {
      channel,
      user,
      ts,
      thread: thread_ts,
      text,
      privatePeer,
      files,
      origin,
    };
    await capture(
      {
        office: { platform: "slack", conversationId: channel },
        installation,
        user,
        peer: privatePeer,
        kind: "direct",
        occurrence: `slack:${channel}:${ts}`,
        origin,
      },
      {
        thread,
        text,
        offerInstall: installOffer(options, dm),
        offerGitHubLogin:
          origin === "own_message"
            ? githubLoginSender(options, channel, thread, privatePeer)
            : undefined,
        replyWithButton:
          origin === "own_message" ? slackButtonSender(web, channel, thread) : undefined,
        hasAttachments: files === undefined || files.length > 0,
        materialize: verifiedDmFiles(options, dm),
        reply: slackReply(web, channel, thread, () => options.current?.(installation)),
      },
    );
    await ack();
  };
}
interface SlashListenerOptions extends Pick<
  ActionListenerOptions,
  "web" | "capture" | "installation"
> {
  slash: PersonalSlashRouting;
  botUser: string;
  current: SlackReceiptTransport["current"];
}
function slashListener({
  slash,
  web,
  installation,
  botUser,
  current,
  capture,
}: SlashListenerOptions) {
  return async (args: SlackSocketEventArgs) => {
    const { body, envelope_id } = args;
    const entry = isRecord(body) ? personalSlashCommand(body.command) : undefined;
    if (!entry) return slash.ordinary(args);
    if (!isRecord(body)) return args.ack();
    const { team_id, channel_id: channel, user_id: user, trigger_id, text } = body;
    if (entry.name === "login" && typeof channel === "string" && /^[CG]/.test(channel))
      return slash.ordinary(args);
    await args.ack();
    if (
      team_id !== installation ||
      !current?.(installation) ||
      typeof channel !== "string" ||
      !channel.startsWith("D") ||
      typeof user !== "string" ||
      !user.trim() ||
      user === botUser ||
      typeof envelope_id !== "string" ||
      !envelope_id.trim() ||
      typeof trigger_id !== "string" ||
      !trigger_id.trim() ||
      (text !== undefined && typeof text !== "string")
    )
      return;
    const peer = await verifiedPeer({ web, installation, channel });
    if (peer !== user || !current(installation)) return;
    const occurrence =
      "slack:slash:" +
      createHash("sha256")
        .update(JSON.stringify([envelope_id, trigger_id]))
        .digest("hex");
    if (!slash.claim?.(installation, occurrence)) return;
    const command =
      "/" + entry.name + (entry.slackRoute?.includeText && text?.trim() ? " " + text.trim() : "");
    await capture(
      {
        office: { platform: "slack", conversationId: channel },
        installation,
        user,
        peer,
        kind: "direct",
        occurrence,
        origin: "own_message",
      },
      {
        text: command,
        thread: null,
        materialize: async () => [],
        reply: slackReply(web, channel, null, () => current?.(installation)),
      },
    );
  };
}
export async function listenSlackReceipts({
  socket,
  web,
  installIntake,
  installHost,
  handoffs,
  slash,
  download,
  current,
  ordinaryChannel,
  ordinaryAction,
  workSignal,
  stream,
  renderReply,
  messagingInfo,
}: SlackReceiptTransport) {
  const auth = await web.auth.test();
  const installation = auth.team_id;
  const botUser = auth.user_id;
  if (!auth.ok || !installation?.trim() || !botUser?.trim())
    throw new Error("Slack intake requires an authenticated installation");
  const approvals =
    installHost && ordinaryAction && current
      ? installConfirmation(installHost, web.chat, () => current(installation))
      : undefined;
  const facts = new WeakMap<VerifiedInteraction, EdgeFacts>();
  const receipts: MessageListenerOptions["receipts"] = new WeakMap();
  const enter = installIntake?.((actual) => {
    const r = receipts.get(actual);
    return r && current?.(r.installation) ? r : undefined;
  });
  const deliveries = new WeakMap<VerifiedInteraction, Delivery>();
  let installed = false;
  return Object.freeze({
    recovery: {
      ...slackRecovery(installation, { web, current, workSignal, renderReply, stream }),
      messagingInfo,
    },
    evidence: (handle: VerifiedInteraction) => facts.get(handle),
    delivery: (handle: VerifiedInteraction) => deliveries.get(handle),
    install(receive: (handle: VerifiedInteraction) => Promise<void>) {
      if (installed) throw new Error("Listener already installed");
      installed = true;
      const capture: ActionListenerOptions["capture"] = async (f, delivery) => {
        const h = Object.freeze({}) as VerifiedInteraction;
        facts.set(h, Object.freeze({ ...f, office: Object.freeze(f.office) }));
        deliveries.set(h, Object.freeze(delivery));
        await receive(h);
      };
      if (slash)
        socket.on(
          "slash_commands",
          slashListener({ slash, web, installation, botUser, current, capture }),
        );
      if (ordinaryAction) {
        const listener = ownerActionListener({
          web,
          installation,
          approvals,
          handoffs,
          current,
          ordinary: ordinaryAction,
          capture,
        });
        socket.on("block_actions", listener);
        socket.on("interactive", listener);
      }
      socket.on(
        "message",
        messageListener({
          web,
          enter,
          receipts,
          approvals,
          download,
          current,
          ordinaryChannel,
          installation,
          botUser,
          capture,
        }),
      );
    },
  });
}

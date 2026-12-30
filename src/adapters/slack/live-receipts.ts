import type { SlackIntakeMessage } from "../../office/types.js";
import { bindSlackIntake } from "./intake-receipts.js";
import { actionsBlock, interactiveCard, plainButton } from "./cards.js";
import { confirmedPost, confirmedThreadPost } from "./confirm-delivery.js";
import { isSlackSharedChannelType } from "./input.js";
import { isSlackMessageTs } from "./session.js";
import { slackDiagnosticParts } from "./response-lifecycle.js";
import { privateResponseParts } from "../response-parts.js";
import type { WorkSignal, PrivateStream } from "../../runtime/types.js";
import type { NativeDisplay, NativeDelivery, NativeRecovery } from "../types.js";
import { loginActions, loginDecisionAction } from "../enrollment-commands.js";
import { OWNER_BUTTON_PREFIX, nativeOwnerButton } from "../owner-button.js";
import type { EdgeFacts, VerifiedInteraction } from "../../identity/types.js";
import { WebAPIPlatformError, type ChatPostMessageResponse, type WebClient } from "@slack/web-api";
import type {
  SlackSocketConnection,
  SlackSocketEventArgs,
  SlackWebApi,
  SlackMessagingBotOptions,
  InstallHost,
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
      !confirmedPost(sent, channel) ||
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
  if (!web.chat.update) return;
  return async (message: string, text: string, buttons?: readonly string[]) => {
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
  };
}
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
  { web, current, workSignal, renderReply, stream, messagingInfo }: SlackReceiptTransport,
  approvals: ReceiptListeners["approvals"],
) {
  const currentRoute = () => current?.(installation) !== false;
  return {
    platform: "slack",
    retired: () => !currentRoute(),
    planFinalParts: (text: string) => privateResponseParts("slack", text),
    installation,
    async locateFile({ office: channel, thread, kind, peer }) {
      const files = web.files;
      if (!files || !currentRoute()) return;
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
      if (!currentRoute()) return;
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
    async deliverSharedFailure(channel, thread, occurrence, text) {
      const sent = await web.chat.postMessage({ channel, thread_ts: thread ?? occurrence, text });
      if (!confirmedPost(sent, channel)) throw new Error("Slack did not confirm the setup notice");
    },
    async locate(channel, thread, occurrence) {
      const peer = await verifiedPeer({ web, installation, channel });
      if (!peer) return undefined;
      const prefix = `slack:${channel}:`;
      const incoming = occurrence.startsWith(prefix) ? occurrence.slice(prefix.length) : "";
      const diagnosticThread = thread ?? (isSlackMessageTs(incoming) ? incoming : null);
      return {
        peer,
        githubSetup:
          current && isSlackMessageTs(incoming)
            ? {
                offerLogin: loginSender({ web, installation, current }, channel, thread, peer),
                prepareInstallOffer: approvals?.offer({
                  installation,
                  channel,
                  thread,
                  owner: peer,
                  occurrence: incoming,
                }),
              }
            : undefined,
        confirmLogin: loginConfirmationSender({ web, current, installation }, channel, thread),
        stream: thread ? stream?.(channel, thread, peer, installation) : undefined,
        signal: workSignal
          ? (kind: WorkSignal, active: () => boolean) =>
              workSignal(channel, thread, occurrence, kind, () => active() && currentRoute())
          : undefined,
        postDiagnostic: slackDiagnostic(web, channel, diagnosticThread, currentRoute, renderReply),
        editPreview: privateSlackEdit(web, channel, currentRoute, renderReply),
        reply: slackReply(web, channel, thread, currentRoute, renderReply),
      };
    },
    messagingInfo,
  } satisfies NativeRecovery;
}

interface DirectReceipt extends Pick<EdgeFacts, "peer" | "occurrence" | "origin" | "click"> {
  channel: string;
  peer: string;
}

type DirectDelivery = Omit<NativeDelivery, "reply" | "materialize" | "ephemeral"> &
  Partial<Pick<NativeDelivery, "materialize">>;
type CaptureDirect = (receipt: DirectReceipt, delivery: DirectDelivery) => Promise<void>;

interface Installation extends Pick<SlackReceiptTransport, "web" | "current"> {
  installation: string;
}

const loginLabels = new Map([
  ["github", "GitHub"],
  ["gmail", "Gmail"],
  ["google_cloud", "Google Cloud"],
  ["googlecalendar", "Google Calendar"],
  ["googlechat", "Google Chat"],
  ["googledocs", "Google Docs"],
  ["googledrive", "Google Drive"],
  ["googleforms", "Google Forms"],
  ["googlemeet", "Google Meet"],
  ["googlesheets", "Google Sheets"],
  ["googleslides", "Google Slides"],
  ["googletasks", "Google Tasks"],
  ["sentry", "Sentry"],
]);

function loginPresentation(service: string) {
  return {
    name: loginLabels.get(service) ?? `“${service}”`,
    actions: service === "github" ? loginActions.github : loginActions.other,
  };
}

async function postLoginCard(
  { web, current, installation }: Installation,
  card: ReturnType<typeof interactiveCard>,
) {
  if (!current?.(installation)) throw Error("Slack installation retired");
  const send = web.postOnce ?? web.chat.postMessage.bind(web.chat);
  const sent = await send({ ...card, mrkdwn: false, parse: "none" });
  if (!current(installation) || !confirmedThreadPost(sent, card.channel, card.thread_ts ?? null))
    throw Error("Slack did not confirm login prompt");
  return sent.ts;
}

function loginConfirmationSender(route: Installation, channel: string, thread: string | null) {
  return (account: string | undefined, version: string, fallback: string, service: string) => {
    const { name, actions } = loginPresentation(service);
    const resume = service === "github" && !!account;
    const prompt = account
      ? `Is ${account} your ${name} account? Confirm only if you signed in.`
      : `${name} didn't identify the account. Confirm only if you just signed in with your own account.`;
    return postLoginCard(
      route,
      interactiveCard(
        { channel, thread },
        fallback,
        resume ? `${prompt} Mikan will continue the original request if safe.` : prompt,
        plainButton(resume ? "Confirm and continue" : "Confirm", actions.confirm, {
          style: "primary",
          value: version,
        }),
        plainButton("Cancel", actions.cancel, { value: version }),
      ),
    );
  };
}

function loginSender(route: Installation, channel: string, thread: string | null, peer: string) {
  return async (url: string, service: string) => {
    if (
      !route.current?.(route.installation) ||
      (await verifiedPeer({ ...route, channel })) !== peer
    )
      throw Error("Login destination changed");
    const { name, actions } = loginPresentation(service);
    const label = `Connect ${name}`;
    const text = `${label} to work on this request. Use only your account, then confirm it in this DM. This link expires in 10 minutes. Ignore it to decline.`;
    await postLoginCard(
      route,
      interactiveCard(
        { channel, thread },
        text,
        text,
        plainButton(label.length <= 75 ? label : "Sign in", actions.signin, { url }),
      ),
    );
  };
}

function slackButtonSender(
  web: SlackReceiptTransport["web"],
  channel: string,
  thread: string | null,
): NonNullable<NativeDelivery["replyWithButton"]> {
  return async (text, button) => {
    const sent = await web.chat.postMessage({
      channel,
      thread_ts: thread ?? undefined,
      text,
      blocks: [
        actionsBlock(
          plainButton(button.actionId, OWNER_BUTTON_PREFIX + button.actionId, {
            value: button.value,
          }),
        ),
      ],
    });
    if (!confirmedPost(sent, channel)) throw new Error("Slack did not confirm the owner button");
    return { channel: sent.channel, message: sent.ts };
  };
}
function personalAction(a: unknown): a is Record<string, unknown> & { action_id: string } {
  return (
    isRecord(a) &&
    typeof a.action_id === "string" &&
    (a.action_id.startsWith(OWNER_BUTTON_PREFIX) || !!loginDecisionAction(a.action_id))
  );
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

function nativeFiles(value: unknown, download: SlackReceiptTransport["download"]) {
  const files = [];
  for (const file of Array.isArray(value) ? value : []) {
    if (!isRecord(file) || typeof file.id !== "string" || typeof file.name !== "string") return;
    const url = file.url_private_download ?? file.url_private;
    if (typeof url !== "string" || !url) return;
    files.push({
      nativeId: file.id,
      name: file.name,
      download: (dest: string) => {
        if (!download) throw new Error("No file transport");
        return download(url, dest);
      },
    });
  }
  return files;
}

interface ReceivedFiles {
  input: NonNullable<ReturnType<typeof readDirectEvent>>;
  origin: DirectReceipt["origin"];
  files: ReturnType<typeof nativeFiles>;
}

function receivedFiles(
  { intake, installation, transport: { current } }: ReceiptListeners,
  { input: { channel, user, ts, thread_ts: thread, text }, origin, files }: ReceivedFiles,
) {
  const items = files ?? [];
  const entry: SlackIntakeMessage = {
    channel,
    installation,
    user,
    ts,
    thread,
    text,
    directPeer: user,
    control: origin === "own_message" ? true : undefined,
    verifiedSlackFileShare: origin === "human_file" ? true : undefined,
    files: items.map((file) => file.name),
    items,
    bot: false,
  };
  const proof = intake?.(entry);
  let staged: ReturnType<NativeDelivery["materialize"]> | undefined;
  const materialize: NativeDelivery["materialize"] = async () => {
    if (files?.length === 0) return [];
    if (!proof || !current?.(installation) || (!entry.control && !entry.verifiedSlackFileShare))
      throw new Error("Inactive Slack file receipt");
    if (!files) return undefined;
    return (staged ??= proof.enter(async (receipt) => {
      const { saved, failed } = await receipt.stageFiles();
      return failed.length ? undefined : saved;
    }));
  };
  return { hasAttachments: files?.length !== 0, materialize };
}
function readDirectEvent(
  body: Record<string, unknown>,
  event: Record<string, unknown>,
  installation: string,
  botUser: string,
) {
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
    return;
  }
  if (
    event.subtype === "file_share" &&
    (!channel.startsWith("D") || !humanFileShare(body, event, text, installation))
  ) {
    return;
  }
  return { channel, user, ts, thread_ts, text };
}
interface ReceiptListeners {
  transport: SlackReceiptTransport;
  installation: string;
  botUser: string;
  approvals: ReturnType<typeof installConfirmation> | undefined;
  intake: ReturnType<typeof bindSlackIntake>;
  capture: CaptureDirect;
}

function ownerPrompts(
  options: ReceiptListeners,
  channel: string,
  thread: string | null,
  peer: string,
) {
  const {
    transport: { web, current },
    installation,
  } = options;
  return {
    offerLogin: loginSender({ web, installation, current }, channel, thread, peer),
    replyWithButton: slackButtonSender(web, channel, thread),
  };
}

function ownerActionListener(
  options: ReceiptListeners,
  ordinary: NonNullable<SlackReceiptTransport["ordinaryAction"]>,
) {
  const {
    transport: { web, handoffs },
    installation,
    approvals,
    capture,
  } = options;
  return async (args: SlackSocketEventArgs) => {
    const body = args.body;
    if (!isRecord(body) || !Array.isArray(body.actions)) return ordinary(args);
    if (
      body.actions.some(
        (action) =>
          isRecord(action) &&
          (action.action_id === loginActions.github.signin ||
            action.action_id === loginActions.other.signin),
      )
    )
      return args.ack();
    const a = body.actions.find(personalAction);
    if (!a) return ordinary(args);
    await args.ack();
    if (
      body.type !== "block_actions" ||
      body.actions.length !== 1 ||
      a.type !== "button" ||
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
    const occurrence = isSlackMessageTs(a.action_ts)
      ? a.action_ts
      : typeof body.trigger_id === "string"
        ? body.trigger_id.trim()
        : "";
    if (
      !occurrence ||
      typeof channel !== "string" ||
      !channel ||
      typeof message !== "string" ||
      !message ||
      channel !== body.container.channel_id ||
      message !== body.container.message_ts ||
      (thread !== null && typeof thread !== "string") ||
      (body.message.thread_ts ?? null) !== thread
    )
      return;
    const login = loginDecisionAction(a.action_id);
    if (login && (!/^[0-9a-f-]{36}$/.test(a.value) || !channel.startsWith("D"))) return;
    const hosted = a.action_id === installAction || handoffActions.includes(a.action_id);
    const button =
      login || hosted
        ? { actionId: a.action_id, value: a.value }
        : nativeOwnerButton(`${a.action_id}:${a.value}`);
    if (!button) return;
    const peer = await verifiedPeer({ web, installation, channel });
    if (!peer || peer !== body.user.id || (login && !options.transport.current?.(installation)))
      return;
    if (hosted) {
      const route = { installation, channel, owner: peer, thread };
      if (a.action_id === installAction)
        return void approvals?.confirm(route, body.message, a.value);
      return handoffs?.click(route, message, a.action_id, a.value, (text, handoffOccurrence) =>
        capture(
          { channel, peer, occurrence: handoffOccurrence, origin: "own_message" },
          {
            text,
            thread: null,
            ...ownerPrompts(options, channel, null, peer),
          },
        ),
      );
    }
    await capture(
      {
        channel,
        peer,
        origin: "owner_action",
        occurrence: `button:${channel}:${occurrence}`,
        click: Object.freeze({ ...button, channel, message }),
      },
      { text: "", thread },
    );
  };
}

function installReceiptListeners(options: ReceiptListeners) {
  const { transport, installation, botUser, approvals, capture } = options;
  const { socket, web, slash, ordinaryAction, ordinaryChannel, download } = transport;
  if (slash) socket.on("slash_commands", personalSlashListener(options, slash));
  if (ordinaryAction) {
    const handleAction = ownerActionListener(options, ordinaryAction);
    socket.on("block_actions", handleAction);
    socket.on("interactive", handleAction);
  }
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
      if (ordinaryChannel && isSlackSharedChannelType(event.channel_type))
        await ordinaryChannel({ body, event, ack });
      else await ack();
      return;
    }
    const input = readDirectEvent(body, event, installation, botUser);
    if (!input) {
      await ack();
      return;
    }
    const { channel, user, ts, thread_ts, text } = input;
    const thread = thread_ts ?? null;
    const origin =
      event.subtype === "file_share"
        ? "human_file"
        : event.app_id || event.bot_id || event.bot_profile || event.subtype
          ? "app"
          : "own_message";
    const files = nativeFiles(event.files, download);
    const privatePeer = await verifiedPeer({ web, installation, channel });
    if (!privatePeer || privatePeer !== user) {
      await ack();
      return;
    }
    if (origin === "own_message" && ordinaryChannel && isOrdinaryControl(text)) {
      await ordinaryChannel({ body, event, ack }, privatePeer);
      return;
    }
    const fromOwner = origin === "own_message";
    await capture(
      { channel, peer: privatePeer, occurrence: `slack:${channel}:${ts}`, origin },
      {
        thread,
        text,
        prepareInstallOffer:
          fromOwner && files?.length === 0
            ? approvals?.offer({
                installation,
                channel,
                thread,
                owner: user,
                occurrence: ts,
              })
            : undefined,
        ...(fromOwner
          ? ownerPrompts(options, channel, thread, privatePeer)
          : { offerLogin: undefined, replyWithButton: undefined }),
        ...receivedFiles(options, { input, origin, files }),
      },
    );
    await ack();
  });
}

function personalSlashListener(
  { transport: { web, current }, installation, botUser, capture }: ReceiptListeners,
  slash: PersonalSlashRouting,
) {
  const active = () => current?.(installation);
  return async (args: SlackSocketEventArgs) => {
    const { body, envelope_id } = args;
    if (!isRecord(body)) return slash.ordinary(args);
    const entry = personalSlashCommand(body.command);
    if (!entry) return slash.ordinary(args);
    const { team_id, channel_id: channel, user_id: user, trigger_id, text } = body;
    if (entry.name === "login" && typeof channel === "string" && /^[CG]/.test(channel))
      return slash.ordinary(args);
    await args.ack();
    if (
      team_id !== installation ||
      !active() ||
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
    if (peer !== user || !active()) return;
    const occurrence =
      "slack:slash:" +
      createHash("sha256")
        .update(JSON.stringify([envelope_id, trigger_id]))
        .digest("hex");
    if (!slash.claim?.(installation, occurrence)) return;
    const command =
      "/" + entry.name + (entry.slackRoute?.includeText && text?.trim() ? " " + text.trim() : "");
    await capture(
      { channel, peer, occurrence, origin: "own_message" },
      {
        text: command,
        thread: null,
      },
    );
  };
}

export async function listenSlackReceipts(transport: SlackReceiptTransport) {
  const { web, installIntake, installHost, current, ordinaryAction } = transport;
  const auth = await web.auth.test();
  const installation = auth.team_id;
  const botUser = auth.user_id;
  if (!auth.ok || !installation?.trim() || !botUser?.trim())
    throw new Error("Slack intake requires an authenticated installation");
  const approvals =
    installHost && ordinaryAction && current
      ? installConfirmation(installHost, web.chat, () => current(installation))
      : undefined;
  const interactions = new WeakMap<
    VerifiedInteraction,
    { facts: EdgeFacts; delivery: NativeDelivery }
  >();
  const intake = bindSlackIntake(installIntake, current);
  let installed = false;
  return Object.freeze({
    recovery: slackRecovery(installation, transport, approvals),
    evidence: (handle: VerifiedInteraction) => interactions.get(handle)?.facts,
    delivery: (handle: VerifiedInteraction) => interactions.get(handle)?.delivery,
    install(receive: (handle: VerifiedInteraction) => Promise<void>) {
      if (installed) throw new Error("Listener already installed");
      installed = true;
      const capture: CaptureDirect = async (
        { channel, peer, occurrence, origin, click },
        delivery,
      ) => {
        const h = Object.freeze({}) as VerifiedInteraction;
        const facts: EdgeFacts = Object.freeze({
          office: Object.freeze({ platform: "slack", conversationId: channel }),
          installation,
          user: peer,
          peer,
          kind: "direct",
          occurrence,
          origin,
          ...(click === undefined ? {} : { click }),
        });
        const { thread } = delivery;
        const action = origin === "owner_action";
        const reply = slackReply(
          web,
          channel,
          thread,
          action ? undefined : () => current?.(installation),
        );
        const ephemeral = async (text: string) => {
          await web.chat.postEphemeral?.({
            channel,
            user: peer,
            thread_ts: thread ?? undefined,
            text,
          });
        };
        interactions.set(h, {
          facts,
          delivery: Object.freeze({
            ...delivery,
            materialize: delivery.materialize ?? (async () => []),
            ...(action ? { ephemeral } : {}),
            reply,
          }),
        });
        await receive(h);
      };
      installReceiptListeners({ transport, installation, botUser, approvals, intake, capture });
    },
  });
}

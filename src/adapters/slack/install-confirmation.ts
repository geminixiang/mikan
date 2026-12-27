import { randomUUID } from "node:crypto";
import { isRecord } from "../../unknown-values.js";
import type {
  InstallHost,
  InstallReview,
  InstallRoute,
  InstallTarget,
  SlackWebApi,
} from "./types.js";
import type { NativeDelivery } from "../types.js";

export const installAction = "mikan:install:confirm";
const confirmLabel = "Confirm installation";
const validMs = 300_000;
const changed =
  "The files or the account changed after this request was shown, so nothing was installed. Ask again to review the current state.";
interface Pending {
  target: InstallTarget;
  expected: InstallReview;
  message: string;
  expires: number;
  summary: string;
  originOpen: () => boolean;
}
function matches(message: Record<string, unknown>, summary: string, value: string) {
  if (message.text !== summary) return false;
  const blocks = message.blocks;
  if (!Array.isArray(blocks) || blocks.length !== 2) return false;
  const [section, actions] = blocks;
  if (
    !isRecord(section) ||
    section.type !== "section" ||
    !isRecord(section.text) ||
    section.text.type !== "plain_text" ||
    section.text.text !== summary ||
    !isRecord(actions) ||
    actions.type !== "actions" ||
    !Array.isArray(actions.elements) ||
    actions.elements.length !== 1
  )
    return false;
  const [button] = actions.elements;
  return (
    isRecord(button) &&
    button.type === "button" &&
    button.action_id === installAction &&
    button.value === value &&
    isRecord(button.text) &&
    button.text.text === confirmLabel
  );
}
function reviewText({ manager, directory, source }: InstallTarget, expected: InstallReview) {
  const npm = manager === "npm";
  return [
    "Install locked dependencies with your Google Cloud access?",
    npm ? "npm ci --ignore-scripts" : "uv sync --locked --no-build",
    "Directory: " + directory,
    "Private source: " + source,
    npm
      ? "Other packages: registry.npmjs.org only"
      : "Other packages: any wheel address in uv.lock (not checked by the host)",
    "Account: " + expected.label,
    "Lock SHA-256: " + expected.digest,
    "Manifest SHA-256: " + expected.manifestDigest,
    "Install scripts and source builds stay off. The packages are copied into this conversation's computer.",
    "Expires in 5 minutes.",
  ].join("\n");
}
function sameReview(live: InstallReview, expected: InstallReview) {
  return (
    live.account === expected.account &&
    live.generation === expected.generation &&
    live.label === expected.label &&
    live.digest === expected.digest &&
    live.manifestDigest === expected.manifestDigest
  );
}
function prompt(target: InstallTarget, summary: string, value: string) {
  return {
    channel: target.channel,
    thread_ts: target.thread ?? undefined,
    text: summary,
    mrkdwn: false,
    parse: "none" as const,
    unfurl_links: false,
    unfurl_media: false,
    blocks: [
      { type: "section", text: { type: "plain_text", text: summary } },
      {
        type: "actions",
        elements: [
          {
            type: "button",
            text: { type: "plain_text", text: confirmLabel },
            action_id: installAction,
            value,
          },
        ],
      },
    ],
  };
}
export function installConfirmation<Reviewed extends InstallReview>(
  host: InstallHost<Reviewed>,
  chat: Pick<SlackWebApi["chat"], "postMessage">,
  current: () => boolean,
) {
  const pending = new Map<string, Pending>();
  const reporter = (target: InstallTarget) => async (text: string) => {
    if (!current()) return;
    await chat.postMessage({
      channel: target.channel,
      thread_ts: target.thread ?? undefined,
      text,
      mrkdwn: false,
      parse: "none",
      unfurl_links: false,
      unfurl_media: false,
    });
  };
  function offer(route: InstallRoute): NativeDelivery["offerInstall"] {
    if (!host.available()) return;
    return async (intent, active, originOpen) => {
      const target = Object.freeze({ ...route, ...intent });
      const review = host.review(target);
      if (typeof review === "string") throw Error(review);
      if (!active() || !current()) throw Error("Inactive install proposal");
      const { account, generation, label, digest, manifestDigest } = review;
      const expected = Object.freeze({ account, generation, label, digest, manifestDigest });
      const summary = reviewText(target, expected);
      const value = randomUUID();
      const expires = Date.now() + validMs;
      const sent = await chat.postMessage(prompt(target, summary, value));
      if (
        !active() ||
        !current() ||
        !sent.ok ||
        sent.channel !== target.channel ||
        !sent.ts ||
        (sent.message?.thread_ts ?? null) !== target.thread ||
        Date.now() >= expires
      )
        throw Error("Unconfirmed install review");
      pending.set(value, { target, expected, message: sent.ts, expires, summary, originOpen });
      setTimeout(() => pending.delete(value), expires - Date.now()).unref();
    };
  }
  function confirm(
    route: Omit<InstallRoute, "occurrence">,
    message: Record<string, unknown>,
    value: string,
  ) {
    const entry = pending.get(value);
    if (!entry) return;
    const { target, expected, expires, summary } = entry;
    if (
      route.installation !== target.installation ||
      route.channel !== target.channel ||
      route.owner !== target.owner ||
      route.thread !== target.thread ||
      message.ts !== entry.message ||
      (message.thread_ts ?? null) !== target.thread
    )
      return;
    pending.delete(value);
    const open = () => entry.originOpen() && current() && Date.now() < expires;
    if (!open() || !matches(message, summary, value)) return;
    const report = reporter(target);
    const live = host.review(target);
    if (typeof live === "string" || !sameReview(live, expected)) {
      void report(changed).catch(() => undefined);
      return;
    }
    if (open()) host.dispatch(target, live, report);
  }
  return { offer, confirm };
}

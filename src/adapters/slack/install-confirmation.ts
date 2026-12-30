import { actionsBlock, plainButton, plainSection } from "./cards.js";
import { confirmedThreadPost } from "./confirm-delivery.js";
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
const lateFeedbackMs = 300_000;
const expired =
  "This installation request expired or closed. Nothing was installed. Ask for a new review.";
const invalid =
  "I couldn’t verify the installation card. Nothing was installed. Ask for a new review.";
const changed =
  "The files or the account changed after this request was shown, so nothing was installed. Ask again to review the current state.";
interface Pending {
  target: InstallTarget;
  expected: InstallReview;
  message: string;
  remaining: () => number;
  feedbackDeadline: number;
  summary: string;
  originOpen: () => boolean;
}
function matches(message: Record<string, unknown>, summary: string, value: string) {
  if (message.text !== summary && message.text !== summary.replaceAll("\n", " ")) return false;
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
    "Private source: " + (expected.source ?? source),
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
    live.source === expected.source &&
    live.account === expected.account &&
    live.generation === expected.generation &&
    live.label === expected.label &&
    live.digest === expected.digest &&
    live.manifestDigest === expected.manifestDigest
  );
}
function reviewMessage(target: InstallTarget, text: string) {
  return {
    channel: target.channel,
    thread_ts: target.thread ?? undefined,
    text,
    mrkdwn: false,
    parse: "none" as const,
    unfurl_links: false,
    unfurl_media: false,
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
    await chat.postMessage(reviewMessage(target, text));
  };
  function offer(route: InstallRoute): NativeDelivery["prepareInstallOffer"] {
    if (!host.available()) return;
    return (intent, active, originOpen) => {
      const target = Object.freeze({ ...route, ...intent });
      const review = host.review(target);
      if (typeof review === "string") throw Error(review);
      if (!active() || !current()) throw Error("Inactive install proposal");
      const { account, generation, label, digest, manifestDigest, source } = review;
      const expected = Object.freeze({
        account,
        generation,
        label,
        digest,
        manifestDigest,
        source,
      });
      const summary = reviewText(target, expected);
      const value = randomUUID();
      const card = {
        ...reviewMessage(target, summary),
        blocks: [
          plainSection(summary),
          actionsBlock(plainButton(confirmLabel, installAction, { value })),
        ],
      };
      return async () => {
        if (!active() || !current()) throw Error("Inactive install proposal");
        const expires = Date.now() + validMs;
        const deadline = performance.now() + validMs;
        const feedbackDeadline = deadline + lateFeedbackMs;
        const remaining = () => Math.min(expires - Date.now(), deadline - performance.now());
        const sent = await chat.postMessage(card);
        if (
          !active() ||
          !current() ||
          !confirmedThreadPost(sent, target.channel, target.thread) ||
          remaining() <= 0
        )
          throw Error("Unconfirmed install review");
        pending.set(value, {
          target,
          expected,
          message: sent.ts,
          remaining,
          feedbackDeadline,
          summary,
          originOpen,
        });
        setTimeout(() => pending.delete(value), feedbackDeadline - performance.now()).unref();
      };
    };
  }
  function confirm(
    route: Omit<InstallRoute, "occurrence">,
    message: Record<string, unknown>,
    value: string,
  ) {
    const entry = pending.get(value);
    if (!entry) return;
    const { target, expected, remaining, summary } = entry;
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
    if (performance.now() >= entry.feedbackDeadline) return;
    const open = () => entry.originOpen() && current() && remaining() > 0;
    const report = reporter(target);
    const notify = (text: string) => void report(text).catch(() => undefined);
    if (!open()) return notify(expired);
    if (!matches(message, summary, value)) return notify(invalid);
    const live = host.review(target);
    if (typeof live === "string" || !sameReview(live, expected)) return notify(changed);
    if (!open()) return notify(expired);
    if (host.dispatch(target, live, report) === "accepted")
      notify("Installation request accepted. I’ll report the result here.");
  }
  return { offer, confirm };
}

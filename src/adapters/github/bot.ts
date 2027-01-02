import { connectPublicListener } from "../public-occurrence.js";
import type {
  ConversationKind,
  GithubConversationRef,
  GithubParticipationReceipt,
} from "../../office/types.js";
import type { MessagingBot, MessagingEventHandler, MessagingInfo } from "../../runtime/types.js";
import * as log from "../../log.js";
import { resolveChatSessionKey } from "../../sessions/session-key.js";
import { MessagingQueueMap, splitText } from "../shared.js";
import { matchMagicWord, processMessageIntake } from "../intake.js";
import { readGithubActivity } from "./activity.js";
import { GithubClient, GITHUB_MAX_COMMENT_LENGTH, githubRetry } from "./client.js";
import { createGithubResponder, formatGithubContinuation } from "./context.js";
import { GithubOps } from "./github-ops.js";
import { permissionMeets, repoIsAllowed, userIsAllowed } from "./policy.js";
import {
  buildGithubConversationId,
  createOfficeAddress,
  parseGithubConversationId,
} from "../../office/index.js";
import { GITHUB_ISSUE_BODY_TS, githubReviewCommentTs, parseReviewCommentTs } from "./ids.js";
import type {
  GithubActivity,
  GithubApi,
  GithubBotConfig,
  GithubCapability,
  GithubEvent,
  GithubIntakeReceipt,
  GithubParticipation,
  GithubReactionContent,
  GithubReviewAnchor,
  GithubTrigger,
  GithubWebhookDelivery,
} from "./types.js";
import { errorMessage } from "../../unknown-values.js";

const PERMISSION_CACHE_TTL_MS = 5 * 60 * 1000;

const BODY_TRIGGER_WINDOW_MS = 10 * 60 * 1000;

const GITHUB_REACTIONS: Record<string, GithubReactionContent> = {
  "+1": "+1",
  thumbsup: "+1",
  "-1": "-1",
  thumbsdown: "-1",
  laugh: "laugh",
  smile: "laugh",
  confused: "confused",
  heart: "heart",
  hooray: "hooray",
  tada: "hooray",
  rocket: "rocket",
  eyes: "eyes",
  saluting_face: "eyes",
};

interface ReceivedActivity {
  activity: GithubActivity;
  guid: string;
  ref: GithubConversationRef;
  conversationId: string;
}

const MAX_DIFF_HUNK_CHARS = 1500;
const MAX_THREAD_TURNS = 10;
const MAX_THREAD_TURN_CHARS = 500;

function triggerText(trigger: GithubTrigger, { text, sender }: GithubActivity): string {
  switch (trigger) {
    case "assign":
      return `[Assigned to you by @${sender.login}]\n\n${text}`;
    case "review":
      return `[Review requested by @${sender.login}]\n\n${text}`;
    case "mention":
    case "followup":
      return text;
  }
}

export class GithubMessagingBot implements MessagingBot {
  private readonly client: GithubApi;
  private readonly handler: MessagingEventHandler;
  readonly #policy: GithubBotConfig["policy"];
  readonly ops: GithubOps;
  #identity: { login: string; installation: string } | null = null;
  private readonly queues = new MessagingQueueMap("GitHub");
  private permissionCache = new Map<string, { allowed: boolean; expiresAt: number }>();
  private bodyTriggers = new Map<string, number>();
  private stopped = true;

  #intakeReceipts = new WeakMap<object, GithubIntakeReceipt>();
  #receipts = new WeakMap<object, GithubParticipationReceipt>();
  readonly #participation:
    | ReturnType<NonNullable<GithubBotConfig["connectParticipation"]>>
    | undefined;
  readonly #appendVerified: ReturnType<NonNullable<GithubBotConfig["installIntake"]>> | undefined;
  readonly #publicReceipt: ReturnType<typeof connectPublicListener> | undefined;
  constructor(handler: MessagingEventHandler, config: GithubBotConfig, client?: GithubApi) {
    config.installNoticeTarget?.(
      this.queues.noticeTarget({
        platform: "github",
        closed: () => this.stopped,
        kind: this.conversationKindOf.bind(this),
        post: this.postMessage.bind(this),
      }),
    );
    this.#publicReceipt = config.connectPublic
      ? connectPublicListener("github", config.connectPublic, () => this.#identity?.installation)
      : undefined;
    this.#participation = config.connectParticipation?.((receipt) => this.#receipts.get(receipt));
    this.#appendVerified = config.installIntake?.((actual) =>
      this.stopped ? undefined : this.#intakeReceipts.get(actual),
    );
    this.handler = handler;
    config.installWebhook?.((delivery) => this.#receiveVerified(delivery));
    this.#policy = config.policy;
    this.client = client ?? new GithubClient({ token: config.token });
    this.ops = new GithubOps(this.client);
  }

  get capabilities(): ReadonlySet<GithubCapability> {
    return this.#policy.capabilities;
  }

  async start(): Promise<void> {
    const user = await this.client.getAuthenticatedUser();
    if (!user.login?.trim()) throw new Error("GitHub transport login is unavailable");
    if (!Number.isSafeInteger(user.id) || user.id <= 0)
      throw new Error("Missing authenticated GitHub account ID");
    this.#intakeReceipts = new WeakMap();
    this.#receipts = new WeakMap();
    this.permissionCache.clear();
    this.#identity = Object.freeze({ login: user.login, installation: String(user.id) });
    this.stopped = false;
    log.logConnected("GitHub");
    log.logInfo(
      `GitHub bot started as @${user.login}, answering in ${this.#policy.repos.join(", ")}`,
    );
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.#receipts = new WeakMap();
    await this.queues.close();
  }

  async postMessage(channel: string, text: string): Promise<string> {
    const ref = parseGithubConversationId(channel);
    const parts = splitText(text, GITHUB_MAX_COMMENT_LENGTH, formatGithubContinuation);
    const firstId = await this.postComment(ref, parts[0] ?? text);
    for (const part of parts.slice(1)) {
      await this.postComment(ref, part);
    }
    return String(firstId);
  }

  async updateMessage(channel: string, ts: string, text: string): Promise<void> {
    const { owner, repo } = parseGithubConversationId(channel);
    await githubRetry(() => this.client.updateIssueComment(owner, repo, Number(ts), text));
  }

  async addReaction(channel: string, messageTs: string, emoji: string): Promise<void> {
    const { owner, repo, number } = parseGithubConversationId(channel);
    const content = GITHUB_REACTIONS[emoji.replace(/^:|:$/g, "")];
    if (!content) {
      throw new Error(
        `GitHub does not support reaction '${emoji}' (supported: ${Object.keys(GITHUB_REACTIONS).join(", ")})`,
      );
    }
    const reviewCommentId = parseReviewCommentTs(messageTs);
    await githubRetry(() => {
      if (messageTs === GITHUB_ISSUE_BODY_TS) {
        return this.client.createIssueReaction(owner, repo, number, content);
      }
      if (reviewCommentId !== null) {
        return this.client.createReviewCommentReaction(owner, repo, reviewCommentId, content);
      }
      return this.client.createCommentReaction(owner, repo, Number(messageTs), content);
    });
  }

  conversationKindOf(): ConversationKind {
    return "shared";
  }

  getMessagingInfo(): MessagingInfo {
    return {
      name: "github",
      trustModel: "membership",
      formattingGuide:
        "## GitHub Formatting (GitHub Flavored Markdown)\n" +
        "Standard Markdown plus tables, task lists, fenced code blocks, and ```suggestion blocks.\n" +
        "Reference issues/PRs as #123 and users as @login (mentions notify people — use sparingly).",
      channels: [],
      users: [],
    };
  }

  async postComment(ref: GithubConversationRef, text: string): Promise<number> {
    const comment = await githubRetry(() =>
      this.client.createIssueComment(ref.owner, ref.repo, ref.number, text),
    );
    return comment.id;
  }

  async deleteComment(ref: GithubConversationRef, commentId: number): Promise<void> {
    await githubRetry(() => this.client.deleteIssueComment(ref.owner, ref.repo, commentId));
  }

  async #receiveVerified(delivery: GithubWebhookDelivery): Promise<void> {
    if (this.stopped || !this.#identity || !delivery.guid?.trim()) return;
    const activity = readGithubActivity(delivery);
    if (!activity) return;
    try {
      const { owner, repo } = activity.repo;
      const ref = { owner, repo, number: activity.number };
      const conversationId = buildGithubConversationId(ref);
      const receipt = Object.freeze({});
      this.#receipts.set(receipt, {
        installation: this.#identity.installation,
        login: this.#identity.login,
        control: matchMagicWord(this.stripMention(activity.text)) === "stop",
        conversation: conversationId,
      });
      try {
        const binding = this.#participation?.(receipt);
        if (!binding) return;
        const received = { activity, guid: delivery.guid, ref, conversationId };
        await this.#handleActivity(received, binding);
      } finally {
        this.#receipts.delete(receipt);
      }
    } catch (err) {
      log.logWarning(
        `GitHub: failed to handle ${delivery.event} for ${activity.repo.owner}/${activity.repo.repo}#${activity.number}`,
        errorMessage(err),
      );
    }
  }

  private isAgent(login: string): boolean {
    return login.toLowerCase() === this.#identity?.login.toLowerCase();
  }

  private triggerOf(activity: GithubActivity, participating: boolean): GithubTrigger | null {
    switch (activity.kind) {
      case "assigned":
        return activity.target !== null && this.isAgent(activity.target) ? "assign" : null;
      case "review_requested":
        return activity.target !== null && this.isAgent(activity.target) ? "review" : null;
      case "opened":
      case "comment":
      case "review_comment":
        if (this.mentionPattern()?.test(activity.text)) return "mention";
        return activity.kind !== "opened" && participating ? "followup" : null;
      default:
        return activity.kind satisfies never;
    }
  }

  private claimBodyTrigger(conversationId: string) {
    const now = Date.now();
    for (const [key, expiresAt] of this.bodyTriggers) {
      if (expiresAt <= now) this.bodyTriggers.delete(key);
    }
    if (this.bodyTriggers.has(conversationId)) return;
    const expiresAt = now + BODY_TRIGGER_WINDOW_MS;
    this.bodyTriggers.set(conversationId, expiresAt);
    return () => {
      if (this.bodyTriggers.get(conversationId) === expiresAt)
        this.bodyTriggers.delete(conversationId);
    };
  }

  async #handleActivity(received: ReceivedActivity, binding: GithubParticipation): Promise<void> {
    const { activity, ref, conversationId } = received;
    const { login } = activity.sender;
    const { participating } = binding;
    const identity = this.#identity;
    const policy = this.#policy;
    if (activity.sender.isBot || this.isAgent(login)) return;
    if (!repoIsAllowed(policy, activity.repo)) return;
    const trigger = this.triggerOf(activity, participating);
    if (trigger === null || !policy.triggers.has(trigger)) return;
    if (!userIsAllowed(policy, login)) {
      log.logInfo(`GitHub: ignoring ${conversationId} from ${login} (not in github.users)`);
      return;
    }
    if (!(await this.hasTriggerPermission(ref, login))) {
      log.logInfo(
        `GitHub: ignoring ${conversationId} from ${login} (below ${policy.minPermission} permission)`,
      );
      return;
    }
    if (this.stopped || this.#identity !== identity) return;
    await this.#handleIncoming(received, binding, trigger);
  }

  private mentionPattern(): RegExp | null {
    const login = this.#identity?.login;
    return login ? new RegExp(`@${login}(?![\\w-])`, "gi") : null;
  }

  private stripMention(text: string): string {
    const pattern = this.mentionPattern();
    return (pattern ? text.replace(pattern, "") : text).trim();
  }

  private async hasTriggerPermission(ref: GithubConversationRef, user: string): Promise<boolean> {
    const cacheKey = `${ref.owner}/${ref.repo}#${user.toLowerCase()}`;
    const cached = this.permissionCache.get(cacheKey);
    if (cached && Date.now() < cached.expiresAt) return cached.allowed;
    let allowed: boolean;
    try {
      const role = await githubRetry(() =>
        this.client.getCollaboratorPermission(ref.owner, ref.repo, user),
      );
      allowed = permissionMeets(this.#policy, role);
    } catch (err) {
      log.logWarning(
        `GitHub: permission lookup failed for ${user} on ${ref.owner}/${ref.repo}; denying trigger`,
        errorMessage(err),
      );
      return false;
    }
    this.permissionCache.set(cacheKey, {
      allowed,
      expiresAt: Date.now() + PERMISSION_CACHE_TTL_MS,
    });
    return allowed;
  }

  async #handleIncoming(
    received: ReceivedActivity,
    binding: GithubParticipation,
    trigger: GithubTrigger,
  ): Promise<void> {
    const { participating } = binding;
    const { activity, ref, conversationId, guid } = received;
    const { ts, review, sender } = activity;
    const user = sender.login;
    const cleanedText = this.stripMention(triggerText(trigger, activity));
    const stop = matchMagicWord(cleanedText) === "stop";
    const bodyEvent = ts === GITHUB_ISSUE_BODY_TS;
    const sessionKey = resolveChatSessionKey({
      conversationId,
      conversationKind: "shared",
    });

    const identity = this.#identity;
    if (!identity || !this.#appendVerified) return;
    const active = () => !this.stopped && this.#identity === identity;
    const release = bodyEvent ? this.claimBodyTrigger(conversationId) : undefined;
    if (bodyEvent && !release) return;
    const actual = Object.freeze({});
    this.#intakeReceipts.set(
      actual,
      Object.freeze({
        installation: identity.installation,
        login: identity.login,
        ref: Object.freeze({ ...ref }),
        ts,
        user,
        date: activity.createdAt,
        text: cleanedText,
        firstContact: !participating,
        skipLog: !participating && stop,
        bodyEvent,
        active,
        send: (text: string) =>
          githubRetry(() => this.client.createIssueComment(ref.owner, ref.repo, ref.number, text)),
        fetchBody: () => githubRetry(() => this.client.getIssue(ref.owner, ref.repo, ref.number)),
      }),
    );
    let admitted;
    try {
      if (!binding.admit()) return;
      admitted = await this.#appendVerified(actual);
      if (!admitted) return;
    } finally {
      if (!admitted) release?.();
      this.#intakeReceipts.delete(actual);
    }
    if (!active()) return;

    const messageText = review
      ? await this.formatReviewMessage(ref, review, cleanedText)
      : cleanedText;

    if (!active()) return;
    const eventBase: GithubEvent = {
      type: bodyEvent ? "issue" : "message",
      address: createOfficeAddress("github", conversationId),
      conversationKind: "shared",
      ts,
      sessionKey,
      user,
      userName: user,
      text: messageText,
    };

    await processMessageIntake({
      eventBase,
      commitPublic: stop
        ? undefined
        : this.#publicReceipt?.({
            conversation: conversationId,
            kind: "shared",
            type: eventBase.type,
            occurrence: ts,
            nativeId: guid,
            nativeHumanInput: sender.nativeHumanInput,
            actor: user,
            actorName: user,
            text: messageText,
            materialize: async () => [],
            bot: this,
            responder: createGithubResponder(
              eventBase,
              this,
              typeof admitted === "function" ? admitted : undefined,
            ),
          }),
      addressed: true,
      magicWord: { text: cleanedText, addressed: trigger !== "followup", scopeFallback: "never" },
      busyPolicy: "queue",
      processAttachments: async () => [],
      queueKey: conversationId,
      enqueue: (queueKey, work) => this.queues.get(queueKey).admit(work),
      handler: this.handler,
      bot: this,
    });
  }

  private async formatReviewMessage(
    ref: GithubConversationRef,
    review: GithubReviewAnchor,
    cleanedText: string,
  ): Promise<string> {
    const location = review.line !== null ? `${review.path}:${review.line}` : review.path;
    const parts = [`[PR review comment ${githubReviewCommentTs(review.commentId)} on ${location}]`];
    if (review.diffHunk) {
      const hunk =
        review.diffHunk.length > MAX_DIFF_HUNK_CHARS
          ? `…${review.diffHunk.slice(-MAX_DIFF_HUNK_CHARS)}`
          : review.diffHunk;
      parts.push(`\`\`\`diff\n${hunk}\n\`\`\``);
    }
    if (review.inReplyToId !== undefined) {
      const turns = await this.reviewThreadContext(ref, review.inReplyToId, review.commentId);
      if (turns.length > 0) {
        parts.push(`Thread so far:\n${turns.join("\n")}`);
      }
    }
    parts.push(cleanedText);
    return parts.join("\n");
  }

  private async reviewThreadContext(
    ref: GithubConversationRef,
    rootId: number,
    beforeId: number,
  ): Promise<string[]> {
    try {
      const all = await githubRetry(() =>
        this.client.listPullReviewComments(ref.owner, ref.repo, ref.number),
      );
      const turns = all
        .filter(
          (comment) =>
            (comment.id === rootId || comment.in_reply_to_id === rootId) && comment.id < beforeId,
        )
        .slice(-MAX_THREAD_TURNS)
        .map((comment) => {
          const body =
            comment.body.length > MAX_THREAD_TURN_CHARS
              ? `${comment.body.slice(0, MAX_THREAD_TURN_CHARS)}…`
              : comment.body;
          return `@${comment.user.login}: ${body}`;
        });
      if (all.partial)
        turns.push("Thread context may be incomplete: GitHub has more review comments.");
      return turns;
    } catch (err) {
      log.logWarning(
        `GitHub: could not fetch review thread context for ${ref.owner}/${ref.repo}#${ref.number}`,
        errorMessage(err),
      );
      return [];
    }
  }
}

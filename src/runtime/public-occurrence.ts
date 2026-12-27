import { SessionStore } from "../sessions/session-store.js";
import { isRetiredNewCommand } from "../adapters/commands/manifest.js";
import { ComputerProvisioningFailure } from "../sandbox/provisioning-failure.js";
import { sharedReplyPeer } from "./file-outbox.js";
import { incompleteAttachmentNotice, startFailureNotice } from "./turn-start-error.js";
import type { PlatformName } from "../office/types.js";
import type { ReceiptRun, PublicInput, NativeCommandSettings } from "./types.js";
import { createOfficeAddress } from "../office/index.js";
import { resolveChatSessionKey } from "../sessions/session-key.js";
import type { ConversationRuntimeOptions, FileTarget, RunSessionOptions } from "./types.js";

export type PublicLookup<H> = (
  actual: H,
) => Readonly<PublicInput & { platform: PlatformName; installation: string }> | undefined;
type Scope = Pick<
  ReceiptRun,
  "chat" | "officeView" | "sessionStorage" | "workspaceProjection" | "slackBlockKitStore"
> & { commandSettings?(): NativeCommandSettings | undefined };
interface Instruction {
  family: "model" | "autoreply";
  args: readonly string[];
  registered(provider: string, model: string): boolean;
  refresh(): boolean;
}
type ConnectPublicOffice = (
  lookup: (record: object) =>
    | {
        office: { platform: PlatformName; conversationId: string };
        kind: "direct" | "shared";
        instruction?: Instruction;
        installation?: string;
        threadId?: string;
        sessionKey: string;
      }
    | undefined,
) => <T>(record: object, consume: (scope: Scope) => Promise<T>) => Promise<T>;
type PublicFailure = (
  facts: NonNullable<ReturnType<PublicLookup<unknown>>>,
  notice?: string,
  retry?: "native-route-only",
) => Promise<void>;
type PublicClaim = (
  id: string,
  slack?: { key: string; user: string; action: boolean },
  staging?: NonNullable<ReturnType<PublicLookup<unknown>>>,
) => boolean | ((phase: "dispatching" | "accepted" | "failed" | "maintenance") => boolean);
export type MountPublicRun = (
  connect: <H>(
    lookup: PublicLookup<H>,
    claim: PublicClaim,
    bindOffice?: ConnectPublicOffice,
    failure?: PublicFailure,
  ) => (actual: H) => () => Promise<void>,
) => void;
import { githubPresentation } from "./github-presentation.js";
interface PublicOffice {
  instruction?(facts: NonNullable<ReturnType<PublicLookup<unknown>>>): Instruction | undefined;
  bindGithubIssue?: ConversationRuntimeOptions["bindGithubIssue"];
  jobs?: ConversationRuntimeOptions["publicJobs"];
  teamGitHub?: ConversationRuntimeOptions["teamGitHub"];
  teamMetabase?: ConversationRuntimeOptions["teamMetabase"];
  continueInDm?: ConversationRuntimeOptions["continueInDm"];
  connect: ConnectPublicOffice;
}
interface PublicDelivery {
  actual: unknown;
  facts: NonNullable<ReturnType<PublicLookup<unknown>>>;
  sessionKey: string;
  officeAccess?: PublicOffice;
}
function presentation(
  facts: NonNullable<ReturnType<PublicLookup<unknown>>>,
  capabilities?: ReadonlySet<string>,
) {
  if (facts.platform === "github" && facts.kind === "shared")
    return githubPresentation(facts.conversation, capabilities);
  const info = facts.bot.getMessagingInfo();
  return facts.type === "session_view"
    ? { ...info, diagnostics: { showUsageSummary: false } }
    : info;
}
type Message = RunSessionOptions["context"]["message"];
interface PublicAdmission {
  readonly slackDelivery?: string;
  readonly stagedAttachments: boolean;
  readonly fileOnly: boolean;
  admitsLinkCommand(options: RunSessionOptions): boolean;
  projection: NonNullable<Message["projection"]>;
  githubIssue?: object;
  blockKit?: Message["blockKit"];
  job?: Message["publicJob"];
  teamGitHub?: Message["teamGitHub"];
  teamMetabase?: Message["teamMetabase"];
  continueInDm?: Message["continueInDm"];
  viewer?: Pick<Message, "address" | "sessionKey" | "userId" | "userName">;
}
interface SettingsOccurrence {
  settings: NativeCommandSettings;
  event: RunSessionOptions["event"];
  text: string;
  platform: PlatformName;
  conversation: string;
  actor: string;
  kind: PublicInput["kind"];
  responder: PublicInput["responder"];
}
const commands = new WeakMap<Message, SettingsOccurrence>();
export function consumeSettingsOccurrence({ context, event }: RunSessionOptions) {
  const grant = commands.get(context.message);
  if (
    !grant ||
    grant.event !== event ||
    event.text !== grant.text ||
    event.address.platform !== grant.platform ||
    event.address.conversationId !== grant.conversation ||
    event.user !== grant.actor ||
    event.conversationKind !== grant.kind ||
    context.responder !== grant.responder
  )
    return undefined;
  commands.delete(context.message);
  return grant.settings;
}
function historyOperations(scope: Scope) {
  return { chat: Object.freeze({ read: scope.chat.read }), sessionStorage: scope.sessionStorage };
}
const chatReaders = new WeakMap<
  Message,
  {
    address: string;
    platform: PlatformName;
    sessionKey: string;
    chat: Pick<ReceiptRun["chat"], "read">;
    sessionStorage: ReceiptRun["sessionStorage"];
  }
>();
export function admittedSessionHistory(
  message: Message,
  address: { platform: PlatformName; conversationId: string },
  sessionKey: string,
) {
  const bound = chatReaders.get(message);
  if (!bound) return undefined;
  if (
    bound.address !== address.conversationId ||
    bound.platform !== address.platform ||
    bound.sessionKey !== sessionKey
  )
    throw new Error("Foreign session history");
  return bound;
}
const admissions = new WeakMap<Message, PublicAdmission>();
export function publicAdmission(message: Message) {
  return admissions.get(message);
}
interface DispatchAdmission extends PublicDelivery {
  stagedAttachments: boolean;
  turn: RunSessionOptions;
  dispatch: (turn: RunSessionOptions, file?: FileTarget) => Promise<void | boolean>;
  requestId: string;
}
function linkCommandAdmission(
  facts: DispatchAdmission["facts"],
  origin: RunSessionOptions["event"],
): PublicAdmission["admitsLinkCommand"] {
  return ({ event, context }) =>
    facts.nativeHumanInput === true &&
    !!facts.actor &&
    facts.type !== "session_view" &&
    event === origin &&
    context.responder === facts.responder &&
    event.text === facts.text &&
    event.user === facts.actor &&
    event.address.platform === facts.platform &&
    event.address.conversationId === facts.conversation;
}
function admittedViewer(
  facts: DispatchAdmission["facts"],
  address: Message["address"],
  sessionKey: string,
) {
  if (facts.type === "session_view" || facts.verifiedSlackFileShare) return undefined;
  return Object.freeze({
    address: Object.freeze({ ...address }),
    sessionKey,
    userId: facts.actor,
    userName: facts.actorName,
  });
}
function fileTarget(facts: DispatchAdmission["facts"]): FileTarget | undefined {
  if (
    !["dm", "message", "mention", "slack_action"].includes(facts.type) ||
    !["slack", "telegram", "discord"].includes(facts.platform)
  )
    return;
  const { platform, installation, conversation: office, occurrence, kind } = facts;
  return {
    platform,
    installation,
    office,
    occurrence,
    kind,
    thread:
      facts.thread ??
      facts.parentMessageId ??
      (platform === "slack" && facts.replyInThread ? occurrence : null),
    peer:
      kind === "direct"
        ? facts.actor
        : sharedReplyPeer(platform, facts.thread, facts.parentMessageId),
  };
}
function slackDelivery(facts: DispatchAdmission["facts"]) {
  return facts.platform === "slack" && facts.occurrence === facts.nativeId
    ? JSON.stringify([facts.platform, facts.installation, facts.conversation, facts.nativeId])
    : undefined;
}
function liveTeamTurn(
  { facts, requestId, sessionKey }: DispatchAdmission,
  scope: Scope,
  current: () => boolean,
) {
  if (
    facts.platform !== "slack" ||
    facts.kind !== "shared" ||
    facts.nativeHumanInput !== true ||
    !facts.actor ||
    facts.nativeId !== facts.occurrence ||
    !(facts.type === "message" || facts.type === "mention")
  )
    return;
  return {
    installation: facts.installation,
    channel: facts.conversation,
    actor: facts.actor,
    text: facts.text,
    thread: facts.thread,
    occurrence: facts.occurrence,
    requestId,
    current,
    session: () => SessionStore.engineRegistration(scope.sessionStorage(), sessionKey),
  };
}
async function dispatchAdmitted(admission: DispatchAdmission) {
  const { actual, facts, sessionKey, officeAccess, turn, dispatch, requestId, stagedAttachments } =
    admission;
  const { address } = turn.context;
  const { kind, type, thread } = facts;
  if (!officeAccess)
    return type === "session_view" || facts.verifiedSlackFileShare ? undefined : dispatch(turn);
  if (!actual || typeof actual !== "object") return;
  const instruction =
    facts.nativeHumanInput && facts.actor && type !== "session_view"
      ? officeAccess.instruction?.(facts)
      : undefined;
  const enter = officeAccess.connect((candidate) =>
    candidate === actual
      ? {
          office: address,
          kind,
          sessionKey,
          installation: type === "session_view" ? undefined : facts.installation,
          threadId: thread,
          instruction,
        }
      : undefined,
  );
  let live = true;
  try {
    return await enter(actual, async (scope) => {
      const message = {
        ...turn.context.message,
        projection: scope.workspaceProjection(),
        githubIssue:
          address.platform === "github" && kind === "shared" && type !== "session_view"
            ? officeAccess.bindGithubIssue?.(scope.officeView().address.conversationId, () => live)
            : undefined,
        blockKit:
          address.platform === "slack" && type !== "session_view"
            ? scope.slackBlockKitStore()
            : undefined,
      };
      const jobs =
        kind === "shared" && type !== "session_view"
          ? officeAccess.jobs?.({
              address,
              sessionKey,
              thread,
              requestId,
              current: () => live,
              withOffice: (fn) => enter(actual, fn),
            })
          : undefined;
      const team = liveTeamTurn(admission, scope, () => live);
      const settings = instruction ? scope.commandSettings?.() : undefined;
      if (settings)
        commands.set(message, {
          event: turn.event,
          settings,
          text: facts.text,
          platform: facts.platform,
          conversation: facts.conversation,
          actor: facts.actor,
          kind: facts.kind,
          responder: facts.responder,
        });
      chatReaders.set(message, {
        address: facts.conversation,
        platform: facts.platform,
        sessionKey,
        ...historyOperations(scope),
      });
      admissions.set(message, {
        stagedAttachments,
        fileOnly: facts.verifiedSlackFileShare === true,
        slackDelivery: slackDelivery(facts),
        admitsLinkCommand: linkCommandAdmission(facts, turn.event),
        projection: message.projection,
        githubIssue: message.githubIssue,
        blockKit: message.blockKit,
        job: jobs,
        teamGitHub: team && officeAccess.teamGitHub?.(team),
        teamMetabase: team && officeAccess.teamMetabase?.live(team),
        continueInDm: team && officeAccess.continueInDm?.(team),
        viewer: admittedViewer(facts, address, sessionKey),
      });
      try {
        return await dispatch(
          { ...turn, context: { ...turn.context, message } },
          fileTarget(facts),
        );
      } finally {
        chatReaders.delete(message);
        commands.delete(message);
        admissions.delete(message);
      }
    });
  } finally {
    live = false;
  }
}
interface PublicRunDelivery {
  githubCapabilities?: ReadonlySet<string>;
  failure?: PublicFailure;
}
async function claimAndMaterialize(
  facts: DispatchAdmission["facts"],
  deliveryId: string,
  sessionKey: string,
  claim: PublicClaim,
  failure?: PublicFailure,
) {
  const { kind, platform, type, actor } = facts;
  const humanFiles =
    facts.nativeHumanInput || (platform === "slack" && facts.verifiedSlackFileShare);
  const admitted = claim(
    deliveryId,
    platform === "slack" && facts.nativeId === facts.occurrence
      ? { key: sessionKey, user: actor, action: type === "slack_action" }
      : undefined,
    kind === "shared" &&
      humanFiles &&
      facts.hasAttachments &&
      ["message", "mention"].includes(type) &&
      ["telegram", "slack", "discord"].includes(platform)
      ? facts
      : undefined,
  );
  if (!admitted) {
    await failure?.(facts);
    return;
  }
  if (kind === "shared" && facts.hasAttachments && typeof admitted !== "function") return;
  let files;
  try {
    files = await facts.materialize();
  } catch (error) {
    if (typeof admitted === "function") admitted("failed");
    throw error;
  }
  const staging = typeof admitted === "function" ? admitted : undefined;
  if (staging && !staging(files ? "dispatching" : "failed")) return;
  if (!files && humanFiles)
    await failure?.(
      facts,
      typeof admitted === "function" ? undefined : incompleteAttachmentNotice,
      "native-route-only",
    );
  return files && { files, staging };
}
export function bindPublicRun<H>(
  lookup: PublicLookup<H>,
  dispatch: DispatchAdmission["dispatch"],
  claim: PublicClaim,
  officeAccess?: PublicOffice,
  { githubCapabilities, failure }: PublicRunDelivery = {},
) {
  return (actual: H) => {
    const facts = lookup(actual);
    let used = false;
    return async function commit() {
      if (arguments.length || used || !facts?.nativeId?.trim()) return;
      used = true;
      const { platform, conversation, thread, kind, occurrence, type, actor } = facts;
      const { actorName, text, bot, responder } = facts;
      if (!facts.verifiedSlackFileShare && isRetiredNewCommand(text)) return;
      const deliveryId = JSON.stringify([
        platform,
        facts.installation,
        conversation,
        facts.nativeId,
      ]);
      const address = createOfficeAddress(platform, conversation);
      const sessionKey = resolveChatSessionKey({
        conversationId: conversation,
        conversationKind: kind,
        threadTs:
          facts.telegramTopic !== undefined && platform === "telegram"
            ? `topic-${facts.telegramTopic}`
            : (thread ?? facts.parentMessageId),
        scopeDirectThreads: type === "session_view" || platform === "slack",
      });
      const requestId =
        platform === "slack" && facts.nativeId === occurrence
          ? `slack:${conversation}:${occurrence}`
          : deliveryId;
      const batch = await claimAndMaterialize(facts, deliveryId, sessionKey, claim, failure);
      if (!batch) return;
      const { files, staging } = batch;
      let accepted = false;
      try {
        const attachments = files.map(({ name, workspaceFile }) => ({
          name,
          workspaceFile,
        }));
        const event = {
          type,
          address,
          sessionKey,
          requestId,
          conversationKind: kind,
          ts: occurrence,
          thread_ts: thread,
          user: actor,
          text,
          attachments,
        };
        const message = {
          id: occurrence,
          address,
          sessionKey,
          requestId,
          conversationKind: kind,
          threadTs: thread,
          userId: actor,
          userName: actorName,
          text,
          attachments,
        };
        accepted =
          (await dispatchAdmitted({
            stagedAttachments: !!staging,
            actual,
            facts,
            sessionKey,
            officeAccess,
            requestId,
            dispatch,
            turn: {
              event,
              bot,
              context: {
                address,
                message,
                responder,
                platform: presentation(facts, githubCapabilities),
              },
            },
          })) === true;
      } catch (error) {
        if (staging && error instanceof ComputerProvisioningFailure) {
          if (staging("maintenance")) await failure?.(facts, undefined, "native-route-only");
        } else if (!staging) await failure?.(facts, startFailureNotice(error));
        throw error;
      } finally {
        staging?.(accepted ? "accepted" : "failed");
      }
    };
  };
}

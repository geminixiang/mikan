import type { PlatformToolScope } from "../harness/tools/types.js";
import type { AdmittedTools } from "../harness/types.js";
import { githubPresentation } from "./github-presentation.js";
import { SessionStore } from "../sessions/session-store.js";
import { isRetiredNewCommand } from "../adapters/commands/manifest.js";
import { ComputerProvisioningFailure } from "../sandbox/provisioning-failure.js";
import { sharedReplyPeer } from "./file-outbox.js";
import { incompleteAttachmentNotice, startFailureNotice } from "./turn-start-error.js";
import type { PlatformName, SettingsInstruction } from "../office/types.js";
import type { storedOfficeRecords } from "../office/scope.js";
import type {
  ReceiptOffice,
  PublicFacts,
  PublicLookup,
  NativeCommandSettings,
  TurnJournal,
} from "./types.js";
import { conversationInput } from "./conversation-input.js";
import { resolveChatSessionKey } from "../sessions/session-key.js";
import type { ConversationRuntimeOptions, FileTarget, RunSessionOptions } from "./types.js";

type ConnectPublicOffice = ReturnType<typeof storedOfficeRecords>;
type PublicFailure = TurnJournal["publicFailure"];
type PublicClaim = (
  id: string,
  slack?: Parameters<TurnJournal["claimPublic"]>[1],
  staging?: Parameters<TurnJournal["claimPublic"]>[2],
) => ReturnType<TurnJournal["claimPublic"]>;
export type MountPublicRun = (
  connect: <H>(
    lookup: PublicLookup<H>,
    claim: PublicClaim,
    bindOffice?: ConnectPublicOffice,
    failure?: PublicFailure,
  ) => (actual: H) => () => Promise<void>,
) => void;
interface PublicOffice extends Pick<ConversationRuntimeOptions, "bindGithubIssue" | "teamTools"> {
  instruction?(facts: PublicFacts): SettingsInstruction | undefined;
  jobs?: ConversationRuntimeOptions["publicJobs"];
  connect: ConnectPublicOffice;
}
function presentation(facts: PublicFacts, capabilities?: ReadonlySet<string>) {
  if (facts.platform === "github" && facts.kind === "shared")
    return githubPresentation(facts.conversation, capabilities);
  const info = facts.bot.getMessagingInfo();
  return facts.type === "session_view"
    ? { ...info, diagnostics: { showUsageSummary: false } }
    : info;
}
type Message = RunSessionOptions["context"]["message"];
interface PublicAdmission {
  readonly viewerSubmission?: PublicFacts["viewerSubmission"];
  readonly platformScope: PlatformToolScope;
  readonly slackDelivery?: string;
  readonly stagedAttachments: boolean;
  readonly fileOnly: boolean;
  admitsLinkCommand(options: RunSessionOptions): boolean;
  projection: NonNullable<Message["projection"]>;
  readonly tools: AdmittedTools;
  viewer?: Pick<Message, "address" | "sessionKey" | "userId" | "userName">;
}
type CheckSettings = (turn: RunSessionOptions) => NativeCommandSettings | undefined;

function matchesCommand(
  { event, context }: RunSessionOptions,
  origin: RunSessionOptions["event"],
  facts: Pick<PublicFacts, "text" | "platform" | "conversation" | "actor" | "responder">,
) {
  return (
    event === origin &&
    event.text === facts.text &&
    event.address.platform === facts.platform &&
    event.address.conversationId === facts.conversation &&
    event.user === facts.actor &&
    context.responder === facts.responder
  );
}
function linkCommandAdmission(facts: PublicFacts, origin: RunSessionOptions["event"]) {
  return (input: RunSessionOptions) =>
    facts.nativeHumanInput === true &&
    !!facts.actor &&
    facts.type !== "session_view" &&
    matchesCommand(input, origin, facts);
}
export function consumeSettingsOccurrence(turn: RunSessionOptions) {
  const { message } = turn.context;
  const admission = activeAdmissions.get(message);
  if (!admission) return;
  const settings = admission.settings?.(turn);
  if (settings) admission.settings = undefined;
  return settings;
}
interface HistoryReader extends Pick<ReceiptOffice, "sessionStorage"> {
  chat: Pick<ReceiptOffice["chat"], "read">;
  address: string;
  platform: PlatformName;
  sessionKey: string;
}
const activeAdmissions = new WeakMap<
  Message,
  { admission: PublicAdmission; history: HistoryReader; settings?: CheckSettings }
>();
export function admittedSessionHistory(
  message: Message,
  address: Message["address"],
  sessionKey: string,
) {
  const bound = activeAdmissions.get(message)?.history;
  if (!bound) return undefined;
  if (
    bound.address !== address.conversationId ||
    bound.platform !== address.platform ||
    bound.sessionKey !== sessionKey
  )
    throw new Error("Foreign session history");
  return bound;
}
export function publicAdmission(message: Message) {
  return activeAdmissions.get(message)?.admission;
}
interface DispatchAdmission {
  actual: unknown;
  facts: PublicFacts;
  sessionKey: string;
  officeAccess?: PublicOffice;
  stagedAttachments: boolean;
  turn: RunSessionOptions;
  dispatch: (turn: RunSessionOptions, file?: FileTarget) => Promise<void | boolean>;
  requestId: string;
}
function admittedViewer(facts: PublicFacts, address: Message["address"], sessionKey: string) {
  if (facts.type === "session_view" || facts.verifiedSlackFileShare) return undefined;
  return Object.freeze({
    address: Object.freeze({ ...address }),
    sessionKey,
    userId: facts.actor,
    userName: facts.actorName,
  });
}
const filePlatforms = new Set(["slack", "telegram", "discord"]);
function fileTarget(facts: PublicFacts): FileTarget | undefined {
  if (
    !["dm", "message", "mention", "slack_action"].includes(facts.type) ||
    !filePlatforms.has(facts.platform)
  )
    return;
  const { platform, installation, conversation: office, occurrence, kind } = facts;
  const { thread, parentMessageId } = facts;
  const topic = platform === "telegram" && facts.telegramTopic !== undefined;
  const slackRoot = platform === "slack" && facts.replyInThread ? occurrence : null;
  return {
    platform,
    installation,
    office,
    occurrence: topic ? (parentMessageId ?? occurrence) : occurrence,
    kind,
    thread: topic ? `topic-${facts.telegramTopic}` : (thread ?? parentMessageId ?? slackRoot),
    peer: kind === "direct" ? facts.actor : sharedReplyPeer(platform, thread, parentMessageId),
  };
}
function nativeSlack(facts: PublicFacts) {
  return facts.platform === "slack" && facts.occurrence === facts.nativeId;
}
function deliveryKey({ platform, installation, conversation, nativeId }: PublicFacts) {
  return JSON.stringify([platform, installation, conversation, nativeId]);
}
function liveTeamTurn(
  { facts, requestId, sessionKey }: DispatchAdmission,
  scope: ReceiptOffice,
  current: () => boolean,
) {
  if (
    !nativeSlack(facts) ||
    facts.kind !== "shared" ||
    facts.nativeHumanInput !== true ||
    !facts.actor ||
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
  const viewer = type === "session_view";
  if (!officeAccess) return viewer || facts.verifiedSlackFileShare ? undefined : dispatch(turn);
  if (!actual || typeof actual !== "object") return;
  const instruction =
    facts.nativeHumanInput && facts.actor && !viewer
      ? officeAccess.instruction?.(facts)
      : undefined;
  const enter = officeAccess.connect((candidate) =>
    candidate === actual
      ? {
          office: address,
          kind,
          sessionKey,
          installation: viewer ? undefined : facts.installation,
          chatView: viewer && address.platform === "slack" ? "at-admission" : undefined,
          threadId: thread,
          instruction,
        }
      : undefined,
  );
  let live = true;
  try {
    return await enter(actual, async (scope) => {
      const shared = kind === "shared" && !viewer;
      const projection = scope.workspaceProjection();
      const platformScope = {
        githubIssue:
          address.platform === "github" && shared
            ? officeAccess.bindGithubIssue?.(scope.officeView().address.conversationId, () => live)
            : undefined,
        blockKit: address.platform === "slack" && !viewer ? scope.slackBlockKitStore() : undefined,
      };
      const message = { ...turn.context.message, projection };
      const jobs = shared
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
      const origin = turn.event;
      let checkSettings: CheckSettings | undefined;
      if (settings) {
        const { text, platform, conversation, actor, kind: commandKind, responder } = facts;
        const snapshot = { text, platform, conversation, actor, responder };
        checkSettings = (input) =>
          matchesCommand(input, origin, snapshot) && input.event.conversationKind === commandKind
            ? settings
            : undefined;
      }
      const history = {
        address: facts.conversation,
        platform: facts.platform,
        sessionKey,
        chat: Object.freeze({ read: scope.chat.read }),
        sessionStorage: scope.sessionStorage,
      };
      const tools = team ? (officeAccess.teamTools?.(team) ?? []) : [];
      const viewerSubmission = viewer ? facts.viewerSubmission : undefined;
      if (viewerSubmission && !(await viewerSubmission.current())) return;
      activeAdmissions.set(message, {
        history,
        settings: checkSettings,
        admission: {
          viewerSubmission,
          stagedAttachments,
          fileOnly: facts.verifiedSlackFileShare === true,
          slackDelivery: nativeSlack(facts) ? deliveryKey(facts) : undefined,
          admitsLinkCommand: linkCommandAdmission(facts, origin),
          projection,
          platformScope,
          tools: Object.freeze(jobs ? [jobs, ...tools] : [...tools]),
          viewer: admittedViewer(facts, address, sessionKey),
        },
      });
      try {
        return await dispatch(
          { ...turn, context: { ...turn.context, message } },
          fileTarget(facts),
        );
      } finally {
        activeAdmissions.delete(message);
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
  facts: PublicFacts,
  deliveryId: string,
  sessionKey: string,
  claim: PublicClaim,
  failure?: PublicFailure,
) {
  const { kind, platform, type, actor, conversation, occurrence, viewerSubmission } = facts;
  const humanFiles =
    facts.nativeHumanInput || (platform === "slack" && facts.verifiedSlackFileShare);
  const stageFiles =
    kind === "shared" &&
    humanFiles &&
    facts.hasAttachments &&
    ["message", "mention"].includes(type) &&
    filePlatforms.has(platform);
  const requestId = nativeSlack(facts) ? `slack:${conversation}:${occurrence}` : deliveryId;
  const admitted = claim(
    deliveryId,
    nativeSlack(facts)
      ? { key: sessionKey, user: actor, action: type === "slack_action" }
      : undefined,
    type === "session_view" && viewerSubmission
      ? { viewerScope: viewerSubmission.scope, occurrence, requestId }
      : stageFiles
        ? facts
        : undefined,
  );
  if (!admitted) {
    await failure?.(facts);
    return;
  }
  const staging = typeof admitted === "function" ? admitted : undefined;
  if (kind === "shared" && facts.hasAttachments && !staging) return;
  let files;
  try {
    files = await facts.materialize();
  } catch (error) {
    staging?.("failed");
    throw error;
  }
  if (staging && !staging(files ? "dispatching" : "failed")) return;
  if (!files && humanFiles)
    await failure?.(facts, staging ? undefined : incompleteAttachmentNotice, "native-route-only");
  return files && { files, staging, requestId };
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
      const deliveryId = deliveryKey(facts);
      const route = { conversationId: conversation, conversationKind: kind };
      const base = conversationInput({ platform, ...route, text });
      const topicThread =
        platform === "telegram" && facts.telegramTopic !== undefined
          ? `topic-${facts.telegramTopic}`
          : undefined;
      const sessionKey = resolveChatSessionKey({
        ...route,
        threadTs: topicThread ?? thread ?? facts.parentMessageId,
        scopeDirectThreads:
          type === "session_view" ||
          platform === "slack" ||
          (topicThread !== undefined && thread === topicThread),
      });
      const batch = await claimAndMaterialize(facts, deliveryId, sessionKey, claim, failure);
      if (!batch) return;
      const { files, staging, requestId } = batch;
      let accepted = false;
      try {
        const attachments = files.map(({ name, workspaceFile }) => ({ name, workspaceFile }));
        const input = { ...base, sessionKey, requestId, attachments };
        const event = { type, ...input, ts: occurrence, thread_ts: thread, user: actor };
        const message = {
          id: occurrence,
          ...input,
          threadTs: thread,
          userId: actor,
          userName: actorName,
        };
        const platformInfo = presentation(facts, githubCapabilities);
        const context = { address: base.address, message, responder, platform: platformInfo };
        const result = await dispatchAdmitted({
          stagedAttachments: !!staging && type !== "session_view",
          actual,
          facts,
          sessionKey,
          officeAccess,
          requestId,
          dispatch,
          turn: { event, bot, context },
        });
        accepted = result === true;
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

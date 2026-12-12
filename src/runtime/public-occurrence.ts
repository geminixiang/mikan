import type { PlatformName } from "../office/types.js";
import type { ReceiptRun, PublicInput } from "./types.js";
import { createOfficeAddress } from "../office/index.js";
import { resolveChatSessionKey } from "../sessions/session-key.js";
import type { RunSessionOptions } from "./types.js";

export type PublicLookup<H> = (
  actual: H,
) => Readonly<PublicInput & { platform: PlatformName; installation: string }> | undefined;
type Scope = Pick<ReceiptRun, "officeView" | "sessionStorage" | "workspaceProjection">;
type ConnectResetOffice = (
  lookup: (record: object) =>
    | {
        office: { platform: PlatformName; conversationId: string };
        kind: "direct" | "shared";
        resetKey?: string;
        installation?: string;
        sessionKey: string;
      }
    | undefined,
) => <T>(record: object, consume: (scope: Scope) => Promise<T>) => Promise<T>;
export type MountPublicRun = (
  connect: <H>(
    lookup: PublicLookup<H>,
    claim: (key: string) => boolean,
    bindOffice?: ConnectResetOffice,
  ) => (actual: H) => () => Promise<void>,
) => void;
import { githubPresentation } from "./github-presentation.js";
interface PublicReset {
  connect: ConnectResetOffice;
  run: (scope: Scope, key: string) => Promise<string>;
}
interface ResetDelivery {
  actual: unknown;
  facts: NonNullable<ReturnType<PublicLookup<unknown>>>;
  sessionKey: string;
  reset?: PublicReset;
}
async function resetPublicSession({ actual, facts, sessionKey, reset }: ResetDelivery) {
  if (
    !reset ||
    !actual ||
    typeof actual !== "object" ||
    facts.kind !== "shared" ||
    !facts.actor ||
    !["message", "mention", "command", "private_command", "dm"].includes(facts.type)
  )
    return;
  const registration = Object.freeze({
    office: createOfficeAddress(facts.platform, facts.conversation),
    kind: facts.kind,
    installation: facts.installation,
    resetKey: sessionKey,
    sessionKey,
  });
  const enter = reset.connect((candidate) => (candidate === actual ? registration : undefined));
  await facts.responder.respond(await enter(actual, (scope) => reset.run(scope, sessionKey)));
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
export function bindPublicRun<H>(
  lookup: PublicLookup<H>,
  dispatch: (turn: RunSessionOptions) => Promise<void>,
  claim: (key: string) => boolean,
  reset?: PublicReset,
  githubCapabilities?: ReadonlySet<string>,
) {
  return (actual: H) => {
    const facts = lookup(actual);
    let used = false;
    return async function commit() {
      if (arguments.length || used || !facts?.nativeId?.trim()) return;
      used = true;
      const {
        platform,
        conversation,
        thread,
        kind,
        occurrence,
        actor,
        actorName,
        text,
        bot,
        responder,
        type,
      } = facts;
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
        messageId: occurrence,
        threadTs: thread,
        persistentTopLevel: type === "session_view" || platform !== "telegram",
        scopeDirectThreads: type === "session_view" || platform === "slack",
      });
      const requestId =
        platform === "slack" && facts.nativeId === occurrence
          ? `slack:${conversation}:${occurrence}`
          : deliveryId;
      if (!claim(deliveryId)) return;
      if (text.trim() === "/new") return resetPublicSession({ actual, facts, sessionKey, reset });
      const attachments = (await facts.materialize()).map(({ name, workspaceFile }) => ({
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
      const deliver = (projection?: ReturnType<Scope["workspaceProjection"]>) =>
        dispatch({
          event,
          bot,
          context: {
            address,
            message: { ...message, projection },
            responder,
            platform: presentation(facts, githubCapabilities),
          },
        });
      if (!reset) return type === "session_view" ? undefined : deliver();
      if (!actual || typeof actual !== "object") return;
      const installation = type === "session_view" ? undefined : facts.installation;
      const registration = { office: address, kind, sessionKey, installation };
      const enter = reset.connect((candidate) => (candidate === actual ? registration : undefined));
      await enter(actual, (scope) => deliver(scope.workspaceProjection()));
    };
  };
}

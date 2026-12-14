import { logWarning } from "../log.js";
import { assertSessionKeyBelongsToConversation } from "../sessions/session-key.js";
import type { PlatformName } from "../office/types.js";
import type {
  BindNoticeTarget,
  ConnectNotices,
  ConversationMessage,
  Deliver,
  Notice,
  NoticeLookup,
  NoticeRegistration,
  NoticeRoute,
  NoticeTarget,
  QueueOutcome,
  RegisteredDestination,
} from "./types.js";

export function createRegistrationSource(connect: ConnectNotices) {
  const records = new WeakMap<RegisteredDestination, NoticeRegistration>();
  const open = connect((actual) => records.get(actual));
  return (registration: NoticeRegistration) => {
    const actual = Object.freeze({}) as RegisteredDestination;
    records.set(
      actual,
      Object.freeze({ ...registration, address: Object.freeze({ ...registration.address }) }),
    );
    try {
      return open(actual);
    } finally {
      records.delete(actual);
    }
  };
}
export function noticeId(facts: NoticeRegistration) {
  return JSON.stringify([
    "notice",
    facts.address.platform,
    facts.address.conversationId,
    facts.kind,
    facts.occurrence,
    facts.fireId,
  ]);
}
interface NoticeJournal {
  pendingNotices(platform: string): { facts: NoticeRegistration; notice: Notice }[];
  deferNotice(id: string, facts: NoticeRegistration, notice: Notice): boolean;
  admitNotice(id: string, offer: () => QueueOutcome): QueueOutcome;
}
type NoticeOffice = (
  lookup: (
    record: RegisteredDestination,
  ) =>
    | { office: NoticeRoute["address"]; kind: NoticeTarget["kind"]; sessionKey: string }
    | undefined,
) => <T>(
  record: RegisteredDestination,
  consume: (scope: {
    workspaceProjection(): NonNullable<ConversationMessage["projection"]>;
  }) => Promise<T>,
) => Promise<T>;
type InstallationConflict = (
  office: NoticeRoute["address"],
  installation: string | undefined,
) => boolean;
export function noticeTransportRegistry(
  journal: NoticeJournal,
  connectOffice: NoticeOffice,
  installationConflict: InstallationConflict,
) {
  const readyPlatforms = new Set<PlatformName>();
  const waiting = new Map<string, Set<(outcome: QueueOutcome) => void>>();
  function waitForTransport(
    facts: NoticeRegistration,
    notice: Notice,
  ): Promise<QueueOutcome> | undefined {
    if (readyPlatforms.has(facts.address.platform)) return;
    const id = noticeId(facts);
    if (!journal.deferNotice(id, facts, notice)) return Promise.resolve("accepted");
    return new Promise((resolve) => {
      const receivers = waiting.get(id) ?? new Set();
      receivers.add(resolve);
      waiting.set(id, receivers);
    });
  }
  const active = new WeakMap<RegisteredDestination, NoticeRoute>();
  const transports = new Map<PlatformName, ReturnType<BindNoticeTarget>>();
  return {
    async ready(platform: PlatformName, connect: ConnectNotices) {
      readyPlatforms.add(platform);
      const register = createRegistrationSource(connect);
      for (const { facts, notice } of journal.pendingNotices(platform)) {
        const outcome = await register(facts)(notice);
        const id = noticeId(facts);
        for (const resolve of waiting.get(id) ?? []) resolve(outcome);
        waiting.delete(id);
      }
    },
    install(platform: PlatformName, bind: BindNoticeTarget) {
      if (transports.has(platform)) throw new Error("Notice transport already installed");
      transports.set(
        platform,
        bind((actual) => {
          const route = active.get(actual);
          return route?.address.platform === platform ? route : undefined;
        }),
      );
    },
    connect(lookup: NoticeLookup, execute: NoticeDeliveryOptions["execute"]) {
      return bindRegisteredNotice({
        lookup,
        bind: (actual, route) => {
          active.set(actual, route);
          try {
            return transports.get(route.address.platform)?.(actual);
          } finally {
            active.delete(actual);
          }
        },
        execute,
        journal,
        waitForTransport,
        installationConflict,
        connectOffice,
      });
    },
  };
}
interface NoticeDeliveryOptions {
  installationConflict: InstallationConflict;
  lookup: NoticeLookup;
  bind: (actual: RegisteredDestination, route: NoticeRoute) => NoticeTarget | undefined;
  execute: (message: ConversationMessage) => Promise<string | undefined>;
  journal: NoticeJournal;
  waitForTransport: (
    facts: NoticeRegistration,
    notice: Notice,
  ) => Promise<QueueOutcome> | undefined;
  connectOffice: NoticeOffice;
}
function bindRegisteredNotice({
  lookup,
  bind,
  execute,
  journal,
  waitForTransport,
  installationConflict,
  connectOffice,
}: NoticeDeliveryOptions) {
  return (actual: RegisteredDestination): Deliver => {
    const facts = lookup(actual);
    if (!facts) return async () => "closed";
    const { address, kind, occurrence, sessionKey, thread } = facts;
    assertSessionKeyBelongsToConversation(sessionKey, address.conversationId);
    const target = bind(actual, Object.freeze({ address, sessionKey, thread }));
    const requestId = noticeId(facts);
    function fail(message: string, error: unknown): never {
      if (kind !== "scheduled") throw error;
      logWarning(message);
      throw new Error(message);
    }
    let accepted = false;
    return async function deliver(notice: Notice) {
      if (
        arguments.length !== 1 ||
        accepted ||
        !notice ||
        Reflect.ownKeys(notice).some((k) => k !== "kind" && k !== "text") ||
        notice.kind !== kind ||
        typeof notice.text !== "string"
      )
        return "closed";
      const text = notice.text;
      let used = false;
      let outcome: QueueOutcome = "closed";
      async function commit() {
        if (arguments.length || used) return;
        used = true;
        await Promise.resolve();
        if (outcome !== "accepted" || !target) return;
        let result: string | undefined;
        try {
          const enter = connectOffice((candidate) =>
            candidate === actual ? { office: address, sessionKey, kind: target!.kind } : undefined,
          );
          result = await enter(actual, (scope) =>
            execute({
              projection: scope.workspaceProjection(),
              address,
              sessionKey,
              id: occurrence,
              requestId,
              threadTs: thread,
              conversationKind: target.kind,
              userId: kind === "scheduled" ? "EVENT" : "JOB",
              text,
            }),
          );
        } catch (error) {
          fail("Scheduled event work failed", error);
        }
        if (result === undefined) return;
        try {
          await target.reply(result);
        } catch (error) {
          fail("Scheduled event reply delivery unconfirmed", error);
        }
      }
      accepted = true;
      try {
        const pending = waitForTransport(facts!, { kind, text });
        if (pending) return await pending;
        if (
          target &&
          kind === "scheduled" &&
          (address.platform === "slack" || address.platform === "telegram")
        ) {
          try {
            if (installationConflict(address, target.installation)) {
              accepted = false;
              return "closed";
            }
          } catch {
            logWarning("Scheduled event installation check unavailable");
            accepted = false;
            return "closed";
          }
        }
        outcome = journal.admitNotice(requestId, () => target?.offer(commit) ?? "closed");
        accepted = outcome === "accepted";
        return outcome;
      } catch (error) {
        accepted = false;
        throw error;
      }
    };
  };
}

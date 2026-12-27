import { logWarning } from "../log.js";
import {
  assertSessionKeyBelongsToConversation,
  scheduledRunEventOf,
} from "../sessions/session-key.js";
import type { BoundSessionStorage, PlatformName } from "../office/types.js";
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
    sessionStorage(): BoundSessionStorage;
    chat: { append(entry: Readonly<{ text: string; ts?: string }>): Promise<void> };
  }) => Promise<T>,
) => Promise<T>;
interface ScheduledRunFacts {
  address: NoticeRoute["address"];
  kind: NoticeTarget["kind"];
  installation: string | undefined;
  occurrence: string;
  sessionKey: string;
  requestId: string;
  text: string;
  current(): boolean;
  sessionStorage(): BoundSessionStorage;
}
type ScheduledTools = (run: ScheduledRunFacts) => ConversationMessage["teamMetabase"];
type InstallationConflict = (
  office: NoticeRoute["address"],
  installation: string | undefined,
) => boolean;
export function noticeTransportRegistry(
  journal: NoticeJournal,
  connectOffice: NoticeOffice,
  installationConflict: InstallationConflict,
  scheduledTools?: ScheduledTools,
) {
  const readyPlatforms = new Set<PlatformName>();
  type Receivers = Map<string, Set<(outcome: QueueOutcome) => void>>;
  const waiting = new Map<PlatformName, Receivers>();
  function waitForTransport(
    facts: NoticeRegistration,
    notice: Notice,
  ): Promise<QueueOutcome> | undefined {
    const { platform } = facts.address;
    if (readyPlatforms.has(platform)) return;
    const id = noticeId(facts);
    if (!journal.deferNotice(id, facts, notice)) return Promise.resolve("accepted");
    return new Promise((resolve) => {
      const held: Receivers = waiting.get(platform) ?? new Map();
      const receivers = held.get(id) ?? new Set();
      receivers.add(resolve);
      held.set(id, receivers);
      waiting.set(platform, held);
    });
  }
  const active = new WeakMap<RegisteredDestination, NoticeRoute>();
  const transports = new Map<PlatformName, ReturnType<BindNoticeTarget>>();
  return {
    async ready(platform: PlatformName, connect: ConnectNotices) {
      readyPlatforms.add(platform);
      const register = createRegistrationSource(connect);
      const held: Receivers = waiting.get(platform) ?? new Map();
      waiting.delete(platform);
      try {
        for (const { facts, notice } of journal.pendingNotices(platform)) {
          const outcome = await register(facts)(notice);
          const id = noticeId(facts);
          for (const resolve of held.get(id) ?? []) resolve(outcome);
          held.delete(id);
        }
      } finally {
        for (const receivers of held.values()) for (const resolve of receivers) resolve("closed");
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
        scheduledTools,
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
  scheduledTools?: ScheduledTools;
}
interface ScheduledAnswer {
  enter: ReturnType<NoticeOffice>;
  actual: RegisteredDestination;
  sessionKey: string;
  answer: string;
  posted: unknown;
}
async function recordScheduledAnswer({
  enter,
  actual,
  sessionKey,
  answer,
  posted,
}: ScheduledAnswer) {
  if (scheduledRunEventOf(sessionKey) === undefined) return;
  const entry = typeof posted === "string" ? { text: answer, ts: posted } : { text: answer };
  await enter(actual, (scope) => scope.chat.append(entry)).catch(() =>
    logWarning("Scheduled answer was not recorded in chat history"),
  );
}
interface AdmittedNotice {
  enter: ReturnType<NoticeOffice>;
  actual: RegisteredDestination;
  facts: NoticeRegistration;
  target: NoticeTarget;
  requestId: string;
  text: string;
  execute: NoticeDeliveryOptions["execute"];
  scheduledTools?: ScheduledTools;
}
async function executeAdmitted({
  enter,
  actual,
  facts,
  target,
  requestId,
  text,
  execute,
  scheduledTools,
}: AdmittedNotice) {
  const { address, kind, occurrence, sessionKey, thread } = facts;
  let live = true;
  try {
    return await enter(actual, (scope) =>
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
        teamMetabase:
          kind === "scheduled"
            ? scheduledTools?.({
                address,
                kind: target.kind,
                installation: target.installation,
                occurrence,
                sessionKey,
                requestId,
                text,
                current: () => live,
                sessionStorage: () => scope.sessionStorage(),
              })
            : undefined,
      }),
    );
  } finally {
    live = false;
  }
}
function bindRegisteredNotice({
  lookup,
  bind,
  execute,
  journal,
  waitForTransport,
  installationConflict,
  connectOffice,
  scheduledTools,
}: NoticeDeliveryOptions) {
  return (actual: RegisteredDestination): Deliver => {
    const facts = lookup(actual);
    if (!facts) return async () => "closed";
    const { address, kind, sessionKey, thread } = facts;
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
        const enter = connectOffice((candidate) =>
          candidate === actual ? { office: address, sessionKey, kind: target!.kind } : undefined,
        );
        try {
          result = await executeAdmitted({
            enter,
            actual,
            facts: facts!,
            target,
            requestId,
            text,
            execute,
            scheduledTools,
          });
        } catch (error) {
          fail("Scheduled event work failed", error);
        }
        if (result === undefined) return;
        let posted: unknown;
        try {
          posted = await target.reply(result);
        } catch (error) {
          fail("Scheduled event reply delivery unconfirmed", error);
        }
        await recordScheduledAnswer({ enter, actual, sessionKey, answer: result, posted });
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

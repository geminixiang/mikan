import type { AdmittedTools } from "../harness/types.js";
import { logWarning } from "../log.js";
import {
  assertSessionKeyBelongsToConversation,
  platformThreadOf,
} from "../sessions/session-key.js";
import type { officeInstallations } from "../office/installations.js";
import type { connectOfficeRecords } from "../office/scope.js";
import type { BoundSessionStorage, PlatformName } from "../office/types.js";
import type {
  BindNoticeTarget,
  ConnectNotices,
  ExecuteNotice,
  Deliver,
  Notice,
  TurnJournal,
  NoticeLookup,
  NoticeRegistration,
  NoticeRoute,
  NoticeTarget,
  QueueOutcome,
  RegisteredDestination,
  ScheduledTurn,
} from "./types.js";

function destinationScope<Route extends NoticeRoute>() {
  const records = new WeakMap<RegisteredDestination, Route>();
  return {
    lookup: (actual: RegisteredDestination) => records.get(actual),
    open<R>(
      actual: RegisteredDestination,
      route: Route,
      bind: (actual: RegisteredDestination) => R,
    ) {
      records.set(actual, route);
      try {
        return bind(actual);
      } finally {
        records.delete(actual);
      }
    },
  };
}
export function bindDestination<Route extends NoticeRoute, Result>(
  connect: (
    lookup: (actual: RegisteredDestination) => Route | undefined,
  ) => (actual: RegisteredDestination) => Result,
) {
  const scope = destinationScope<Route>();
  const bind = connect(scope.lookup);
  return (route: Route) => scope.open(Object.freeze({}) as RegisteredDestination, route, bind);
}
export function createRegistrationSource(connect: ConnectNotices) {
  const open = bindDestination(connect);
  return (registration: NoticeRegistration) =>
    open(Object.freeze({ ...registration, address: Object.freeze({ ...registration.address }) }));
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
type NoticeJournal = Pick<TurnJournal, "pendingNotices" | "deferNotice" | "admitNotice">;
type Installations = ReturnType<typeof officeInstallations>;
interface ScheduledRunFacts extends ScheduledTurn {
  sessionStorage(): BoundSessionStorage;
}
type ScheduledTools = (run: ScheduledRunFacts) => AdmittedTools | undefined;
function noticeTransports(journal: NoticeJournal) {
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
  const active = destinationScope<NoticeRoute>();
  const transports = new Map<PlatformName, ReturnType<BindNoticeTarget>>();
  const bindTarget = (actual: RegisteredDestination, route: NoticeRoute) =>
    active.open(actual, route, (key) => transports.get(route.address.platform)?.(key));
  return {
    bindTarget,
    waitForTransport,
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
          const route = active.lookup(actual);
          return route?.address.platform === platform ? route : undefined;
        }),
      );
    },
  };
}
interface NoticeExecution {
  actual: RegisteredDestination;
  facts: NoticeRegistration;
  route: NoticeRoute;
  execute: ExecuteNotice;
  scheduledTools?: ScheduledTools;
}
type EnterOffice = ReturnType<typeof connectOfficeRecords<RegisteredDestination>>;
async function recordScheduledAnswer(
  actual: RegisteredDestination,
  enter: EnterOffice,
  answer: string,
  posted: unknown,
) {
  const entry = typeof posted === "string" ? { text: answer, ts: posted } : { text: answer };
  await enter(actual, (scope) => scope.chat.append(entry)).catch(() =>
    logWarning("Scheduled answer was not recorded in chat history"),
  );
}
async function executeAdmitted(
  { actual, facts, route, execute, scheduledTools }: NoticeExecution,
  enter: EnterOffice,
  target: NoticeTarget,
  requestId: string,
  text: string,
) {
  const { address, sessionKey, thread } = route;
  const { kind, occurrence } = facts;
  const request = { address, sessionKey, requestId, text };
  let live = true;
  try {
    return await enter(actual, (scope) =>
      execute(
        {
          projection: scope.workspaceProjection(),
          ...request,
          id: occurrence,
          threadTs: thread,
          conversationKind: target.kind,
          userId: kind === "scheduled" ? "EVENT" : "JOB",
        },
        kind === "scheduled"
          ? scheduledTools?.({
              ...request,
              kind: target.kind,
              installation: target.installation,
              occurrence,
              scheduleDefinitionHash: facts.scheduleDefinitionHash,
              current: () => live,
              sessionStorage: () => scope.sessionStorage(),
            })
          : undefined,
      ),
    );
  } finally {
    live = false;
  }
}
function noticeRoute({ address, sessionKey, thread }: NoticeRegistration): NoticeRoute {
  assertSessionKeyBelongsToConversation(sessionKey, address.conversationId);
  const suffix = platformThreadOf(sessionKey);
  const parentMessageId = address.platform === "discord" && !thread ? suffix : undefined;
  if (address.platform === "telegram" && suffix?.startsWith("topic-")) thread = suffix;
  return Object.freeze({ address, sessionKey, thread, parentMessageId });
}

export function noticeTransportRegistry(
  journal: NoticeJournal,
  connectOffice: Installations["officeRecords"],
  installationConflict: Installations["conflictsWithScheduledInstallation"],
  scheduledTools?: ScheduledTools,
) {
  const { ready, install, bindTarget, waitForTransport } = noticeTransports(journal);
  return {
    ready,
    install,
    connect(lookup: NoticeLookup, execute: NoticeExecution["execute"]) {
      return (actual: RegisteredDestination): Deliver => {
        const facts = lookup(actual);
        if (!facts) return async () => "closed";
        const route = noticeRoute(facts);
        return bindRegisteredNotice({ actual, facts, route, execute, scheduledTools });
      };
    },
  };
  function bindRegisteredNotice(options: NoticeExecution): Deliver {
    const { actual, facts, route } = options;
    const { address, kind, sessionKey } = facts;
    const target = bindTarget(actual, route);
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
        const threadId = route.thread ?? route.parentMessageId;
        const enter = connectOffice<RegisteredDestination>((candidate) =>
          candidate === actual
            ? { office: address, sessionKey, threadId, kind: target.kind }
            : undefined,
        );
        try {
          result = await executeAdmitted(options, enter, target, requestId, text);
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
        if (kind === "scheduled") await recordScheduledAnswer(actual, enter, result, posted);
      }
      accepted = true;
      try {
        const pending = waitForTransport(facts, { kind, text });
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
  }
}

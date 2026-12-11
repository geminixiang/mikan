import { randomUUID } from "node:crypto";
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
export function noticeTransportRegistry() {
  const active = new WeakMap<RegisteredDestination, NoticeRoute>();
  const transports = new Map<PlatformName, ReturnType<BindNoticeTarget>>();
  return {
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
    connect(
      lookup: NoticeLookup,
      execute: (message: ConversationMessage) => Promise<string | undefined>,
    ) {
      return bindRegisteredNotice(
        lookup,
        (actual, route) => {
          active.set(actual, route);
          try {
            return transports.get(route.address.platform)?.(actual);
          } finally {
            active.delete(actual);
          }
        },
        execute,
      );
    },
  };
}
function bindRegisteredNotice(
  lookup: NoticeLookup,
  bind: (actual: RegisteredDestination, route: NoticeRoute) => NoticeTarget | undefined,
  execute: (message: ConversationMessage) => Promise<string | undefined>,
) {
  return (actual: RegisteredDestination): Deliver => {
    const facts = lookup(actual);
    if (!facts) return async () => "closed";
    const { address, kind, occurrence, sessionKey, thread } = facts;
    assertSessionKeyBelongsToConversation(sessionKey, address.conversationId);
    const target = bind(actual, Object.freeze({ address, sessionKey, thread }));
    if (!target) return async () => "closed";
    const { offer, reply, kind: conversationKind } = target;
    const requestId = randomUUID();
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
        if (outcome !== "accepted") return;
        const result = await execute({
          address,
          sessionKey,
          id: occurrence,
          requestId,
          threadTs: thread,
          conversationKind,
          userId: kind === "scheduled" ? "EVENT" : "JOB",
          text,
        });
        if (result !== undefined) await reply(result);
      }
      accepted = true;
      try {
        outcome = offer(commit);
        accepted = outcome === "accepted";
        return outcome;
      } catch (error) {
        accepted = false;
        throw error;
      }
    };
  };
}

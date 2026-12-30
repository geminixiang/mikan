import type { VerifiedInteraction } from "../identity/types.js";
import { matchCommand, slashForms } from "./commands/manifest.js";
import type { NativeDelivery, NativeSource } from "./types.js";

const LOGIN_COMMANDS = slashForms("login");

type EnrollmentCommand = Readonly<{
  command: "enroll" | "forget" | "confirm" | "usage";
  family: string;
  confirmation?: string;
}>;
const USAGE: EnrollmentCommand = Object.freeze({ command: "usage", family: "" });

type Syntax = "native" | "literal";

export function enrollmentCommandOf(
  text: string,
  syntax: Syntax = "native",
): EnrollmentCommand | undefined {
  const matched = matchCommand(text, LOGIN_COMMANDS);
  if (!matched || (syntax === "literal" && !/^\/login(?:\s|$)/.test(text.trim()))) return undefined;
  const [first, second, ...extra] = matched.args;
  const verb = syntax === "literal" ? first : first?.toLowerCase();
  const family = verb === "confirm" || verb === "forget" ? second : first;
  if (!family || (syntax === "literal" && !/^[a-z][a-z0-9_]*$/.test(family))) return USAGE;
  if (verb === "confirm") {
    const [confirmation] = extra;
    return extra.length === 1 && confirmation && /^[0-9a-f-]{36}$/.test(confirmation)
      ? { command: "confirm", family, confirmation }
      : USAGE;
  }
  if (verb === "forget") return extra.length ? USAGE : { command: "forget", family };
  return second ? USAGE : { command: "enroll", family };
}

export function enrollmentDelivery(delivery: NativeDelivery | undefined, syntax?: Syntax) {
  if (!delivery) return;
  const command = enrollmentCommandOf(delivery.text, syntax);
  return command && { ...command, thread: delivery.thread, reply: delivery.reply };
}

export const loginActions = {
  github: {
    signin: "mikan.github.signin",
    confirm: "mikan.github.confirm",
    cancel: "mikan.github.cancel",
  },
  other: {
    signin: "mikan.login.signin",
    confirm: "mikan.login.confirm",
    cancel: "mikan.login.cancel",
  },
} as const;

export function loginDecisionAction(actionId: string) {
  return Object.values(loginActions).find(
    ({ confirm, cancel }) => actionId === confirm || actionId === cancel,
  );
}

export function loginDecisionOf(source: NativeSource | undefined, actual: VerifiedInteraction) {
  const facts = source?.evidence(actual),
    delivery = source?.delivery(actual);
  if (
    !facts ||
    !delivery ||
    facts.origin !== "owner_action" ||
    facts.office.platform !== "slack" ||
    facts.kind !== "direct" ||
    !facts.peer ||
    facts.peer !== facts.user ||
    !facts.click ||
    facts.click.channel !== facts.office.conversationId
  )
    return;
  const { actionId, message, value } = facts.click;
  const actions = loginDecisionAction(actionId);
  if (!actions || !message || !value || !facts.occurrence) return;
  return Object.freeze({
    decision: actionId === actions.confirm ? "confirm" : "cancel",
    ...(actions === loginActions.github ? { service: "github" } : {}),
    version: value,
    message,
    installation: facts.installation,
    user: facts.user,
    office: facts.office.conversationId,
    thread: delivery.thread,
    occurrence: facts.occurrence,
  });
}
export function divertEnrollmentCommands(
  source: NativeSource,
  route: (actual: VerifiedInteraction) => Promise<void>,
  decide?: (actual: VerifiedInteraction) => Promise<string | undefined>,
  syntax: Syntax = "native",
): NativeSource {
  return {
    ...source,
    install(receive) {
      source.install(async (actual) => {
        const delivery = source.delivery(actual);
        if (decide && delivery && loginDecisionOf(source, actual)) {
          const response = await decide(actual);
          if (response) await delivery.ephemeral?.(response);
          return;
        }
        const command = delivery && enrollmentCommandOf(delivery.text, syntax);
        if (command === undefined) return receive(actual);
        if (syntax === "native" || command.command !== "usage") return route(actual);
      });
    },
  };
}

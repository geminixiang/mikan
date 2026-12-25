import type { VerifiedInteraction } from "../identity/types.js";
import { matchCommand, slashForms } from "./commands/manifest.js";
import type { NativeSource } from "./types.js";

const LOGIN_COMMANDS = slashForms("login");

type EnrollmentCommand = Readonly<{
  command: "enroll" | "forget" | "confirm" | "usage";
  family: string;
  confirmation?: string;
}>;
const USAGE: EnrollmentCommand = Object.freeze({ command: "usage", family: "" });

export function enrollmentCommandOf(text: string): EnrollmentCommand | undefined {
  const matched = matchCommand(text, LOGIN_COMMANDS);
  if (!matched) return undefined;
  const [first, second, ...extra] = matched.args;
  if (first?.toLowerCase() === "confirm")
    return second && extra.length === 1 && /^[0-9a-f-]{36}$/.test(extra[0]!)
      ? { command: "confirm", family: second, confirmation: extra[0] }
      : USAGE;
  if (first?.toLowerCase() === "forget") {
    return second && extra.length === 0 ? { command: "forget", family: second } : USAGE;
  }
  return first && !second ? { command: "enroll", family: first } : USAGE;
}

export function githubDecisionOf(source: NativeSource | undefined, actual: VerifiedInteraction) {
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
  const decision =
    actionId === "mikan.github.confirm"
      ? "confirm"
      : actionId === "mikan.github.cancel"
        ? "cancel"
        : undefined;
  if (!decision || !message || !value || !facts.occurrence) return;
  return Object.freeze({
    decision,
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
): NativeSource {
  return {
    ...source,
    install(receive) {
      source.install(async (actual) => {
        const delivery = source.delivery(actual);
        if (decide && delivery && githubDecisionOf(source, actual)) {
          const response = await decide(actual);
          if (response) await delivery.ephemeral?.(response);
          return;
        }
        if (!delivery || enrollmentCommandOf(delivery.text) === undefined) return receive(actual);
        return route(actual);
      });
    },
  };
}

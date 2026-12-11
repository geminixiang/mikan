import type { VerifiedInteraction } from "../identity/types.js";
import { matchCommand, slashForms } from "./commands/manifest.js";
import type { NativeSource } from "./types.js";

const LOGIN_COMMANDS = slashForms("login");

type EnrollmentCommand = Readonly<{ command: "enroll" | "forget" | "usage"; family: string }>;
const USAGE: EnrollmentCommand = Object.freeze({ command: "usage", family: "" });

export function enrollmentCommandOf(text: string): EnrollmentCommand | undefined {
  const matched = matchCommand(text, LOGIN_COMMANDS);
  if (!matched) return undefined;
  const [first, second, ...extra] = matched.args;
  if (first?.toLowerCase() === "forget") {
    return second && extra.length === 0 ? { command: "forget", family: second } : USAGE;
  }
  return first && !second ? { command: "enroll", family: first } : USAGE;
}

export function divertEnrollmentCommands(
  source: NativeSource,
  route: (actual: VerifiedInteraction) => Promise<void>,
): NativeSource {
  return {
    ...source,
    install(receive) {
      source.install(async (actual) => {
        const delivery = source.delivery(actual);
        if (!delivery || enrollmentCommandOf(delivery.text) === undefined) return receive(actual);
        return route(actual);
      });
    },
  };
}

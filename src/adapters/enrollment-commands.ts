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

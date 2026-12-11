import type { VerifiedInteraction } from "../identity/types.js";
import { matchCommand, slashForms } from "./commands/manifest.js";
import type { NativeSource } from "./types.js";

const LOGIN_COMMANDS = slashForms("login");
const UNAVAILABLE = "Personal accounts are unavailable on this installation right now.";
const USAGE =
  "Send `/login <service>` here to connect your own account, or `/login forget <service>` to stop using it.";

type EnrollmentCommand = Readonly<{ command: "enroll" | "forget"; family: string }> | "usage";
type RouteEnrollment = (actual: VerifiedInteraction) => Promise<void>;

export function enrollmentCommandOf(text: string): EnrollmentCommand | undefined {
  const matched = matchCommand(text, LOGIN_COMMANDS);
  if (!matched) return undefined;
  const [first, second, ...extra] = matched.args;
  if (first?.toLowerCase() === "forget") {
    return second && extra.length === 0 ? { command: "forget", family: second } : "usage";
  }
  return first && !second ? { command: "enroll", family: first } : "usage";
}

export function divertEnrollmentCommands(
  source: NativeSource,
  router: () => RouteEnrollment | undefined,
): NativeSource {
  return {
    ...source,
    install(receive) {
      source.install(async (actual) => {
        const delivery = source.delivery(actual);
        const command = delivery && enrollmentCommandOf(delivery.text);
        if (!delivery || command === undefined) return receive(actual);
        const route = router();
        if (!route) return delivery.reply(UNAVAILABLE);
        if (command === "usage") return delivery.reply(USAGE);
        return route(actual);
      });
    },
  };
}

import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { repositoryName } from "../vault/connector-binding/team-github.js";
import { guardedTeamCall } from "./team-guard.js";
import type { PersonalInvocation, TeamWork } from "./types.js";

interface ChannelTurn extends TeamWork {
  installation: string;
  channel: string;
  actor: string;
  text: string;
  thread: string | undefined;
  occurrence: string;
}
export type HandoffRequest = ChannelTurn & Static<typeof parameters>;
interface Ports {
  engine: PersonalInvocation;
  available(): boolean;
  verify(team: string, channel: string, user: string): Promise<boolean>;
  send(request: HandoffRequest): Promise<keyof typeof replies>;
}
const parameters = Type.Object(
  {
    repository: Type.String({ pattern: repositoryName.source }),
    task: Type.String({ minLength: 1, maxLength: 300 }),
    summary: Type.Optional(Type.String({ maxLength: 600 })),
  },
  { additionalProperties: false },
);
const replies = {
  sent: 'Sent. Nothing runs with their account until they press Start in their direct messages. Finish what you can read here, then end your reply with exactly: "This needs your personal access, so I sent it to your direct messages."',
  unknown:
    'The card may have reached the requester. Reply with exactly: "I may have sent this to your direct messages. Please check there first."',
  failed:
    'The host could not message the requester. Reply with exactly: "Please ask me for this in a direct message."',
};
export function continueInDmTool({ engine, available, verify, send }: Ports) {
  return (turn: ChannelTurn) => {
    if (!available()) return;
    let offered = false;
    return engine.wrap({
      name: "continue_in_dm",
      description:
        "Call once when finishing this request needs the requester's own GitHub account: a push, a pull request, another write, or a private repository this channel cannot read. The host sends the requester a card in their direct messages; nothing runs with their account until they press Start there. repository is owner/name, task is one sentence, summary is what you found here.",
      parameters,
      async execute(args, _api, context) {
        if (!Value.Check(parameters, args) || !turn.current()) throw Error("Invalid handoff");
        if (offered) throw Error("A card was already sent for this message.");
        const result = await guardedTeamCall({
          engine,
          work: turn,
          signal: context.abortSignal ?? AbortSignal.timeout(30000),
          permitted: () => true,
          verify: () => verify(turn.installation, turn.channel, turn.actor),
          async call() {
            offered = true;
            return replies[await send({ ...turn, ...args })];
          },
        });
        return { output: [{ type: "text", text: result }], details: undefined };
      },
    });
  };
}

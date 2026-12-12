import { vi } from "vitest";
import type { publicOfficeSnapshots } from "../../office/public-snapshots.js";
import { connectPublicListener } from "../../adapters/public-occurrence.js";
import { bindPublicRun } from "../../runtime/public-occurrence.js";
import type { PublicInput } from "../../runtime/types.js";
import type { PublicOccurrence } from "../../adapters/types.js";
import type {
  MessagingBot,
  ConversationResponder,
  RunSessionOptions,
} from "../../runtime/types.js";

export function publicOccurrenceFixture(
  claim: (key: string) => boolean = () => true,
  snapshots?: ReturnType<typeof publicOfficeSnapshots>,
  installation = "T1",
  consume?: (turn: RunSessionOptions) => Promise<void>,
  platform: "slack" | "github" = "slack",
) {
  let reopen!: (actual: PublicOccurrence) => () => Promise<void>;
  const dispatched: RunSessionOptions[] = [];
  const handles: PublicOccurrence[] = [];
  const bot: MessagingBot = {
    start: async () => {},
    stop: async () => {},
    postMessage: async () => "1",
    updateMessage: async () => {},
    conversationKindOf: () => "shared",
    getMessagingInfo: () => ({ name: "slack", channels: [], users: [], formattingGuide: "" }),
  };
  const bind = connectPublicListener(
    platform,
    (source) =>
      (reopen = bindPublicRun<PublicOccurrence>(
        (handle) => {
          handles.push(handle);
          return snapshots ? snapshots.nativeIngress(source.lookup)(handle) : source.lookup(handle);
        },
        async (turn) => {
          dispatched.push(turn);
          await consume?.(turn);
        },
        claim,
        snapshots
          ? {
              connect: snapshots.officeRecords,
              run: async () => {
                throw new Error("Unexpected reset");
              },
            }
          : undefined,
        { githubCapabilities: new Set(["triage"] as const) },
      )),
    () => installation,
  );
  const receipt = (
    office: string,
    thread: string,
    command?: Pick<PublicInput, "kind" | "actor" | "text" | "type">,
  ) => {
    const input: PublicInput = {
      conversation: office,
      thread,
      occurrence: "9",
      nativeId: "9",
      actor: command?.actor ?? "actor-" + office,
      text: command?.text ?? office,
      kind: command?.kind ?? "shared",
      type: command?.type ?? "message",
      materialize: async () => [],
      responder: {
        respond: vi.fn(),
        replaceResponse: vi.fn(),
        respondDiagnostic: vi.fn(),
        setTyping: vi.fn(),
        setWorking: vi.fn(),
        uploadFile: vi.fn(),
        deleteResponse: vi.fn(),
      } satisfies ConversationResponder,
      bot,
    };
    return bind(input);
  };
  return { receipt, dispatched, handles, reopen };
}

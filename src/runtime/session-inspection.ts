import type { SessionEntry } from "../sessions/types.js";
import type { InspectSession, TranscriptLine } from "./types.js";

function visibleLine(entry: SessionEntry): TranscriptLine[] {
  if (entry.type !== "message") return [];
  const { role, content } = entry.message;
  if (role !== "user" && role !== "assistant" && role !== "toolResult") return [];
  const text =
    typeof content === "string"
      ? content
      : content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
  return text ? [Object.freeze({ kind: role === "toolResult" ? "tool" : role, text })] : [];
}
export class SessionLinkUnavailable extends Error {
  constructor() {
    super("Session link no longer available");
  }
}
interface InstanceReader {
  captured: string | Promise<string | undefined>;
  admitted(request: string): Promise<boolean | undefined>;
  current(): Promise<boolean>;
  inspect(): Promise<{ getEntries(): Promise<SessionEntry[]> } | undefined>;
}
export function bindInspectSession<R extends InstanceReader, L extends object>(
  bindOriginal: (link: L) => R,
) {
  return function register(link: L) {
    if (arguments.length !== 1) throw new Error("Unexpected session selector");
    const original = bindOriginal(link);
    const inspectSession: InspectSession = async function (range) {
      if (
        arguments.length !== 1 ||
        !range ||
        typeof range !== "object" ||
        Reflect.ownKeys(range).length !== 2 ||
        !Object.hasOwn(range, "offset") ||
        !Object.hasOwn(range, "limit")
      )
        throw new Error("Invalid session inspection range");
      const { offset, limit } = range;
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 0)
        throw new Error("Invalid session inspection range");
      const snapshot = await original.inspect();
      if (!snapshot) throw new SessionLinkUnavailable();
      const entries = await snapshot.getEntries();
      if (!(await original.current())) throw new SessionLinkUnavailable();
      return Object.freeze(entries.flatMap(visibleLine).slice(offset, offset + limit));
    };
    return Object.freeze({
      current: original.current,
      inspectSession,
      captured: original.captured,
      async admitted(request: string) {
        const result = await original.admitted(request);
        if (result === undefined) throw new SessionLinkUnavailable();
        return result;
      },
    });
  };
}

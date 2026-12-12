import type { pinOfficeChat } from "./chat-file.js";

type ChatLine = Readonly<{ text: string }>;
type Bounds = Readonly<{ offset: number; limit: number }>;
export interface BoundChat {
  append(entry: ChatLine): Promise<void>;
  read(range: Bounds): Promise<readonly ChatLine[]>;
}

function field(object: unknown, key: string) {
  if (!object || typeof object !== "object" || !Object.hasOwn(object, key)) return undefined;
  return Object.getOwnPropertyDescriptor(object, key)?.value;
}
export function bindChat(
  file: ReturnType<typeof pinOfficeChat> | undefined,
  current: () => void,
): BoundChat {
  return Object.freeze({
    async append(entry: ChatLine) {
      const text: unknown = field(entry, "text");
      if (
        arguments.length !== 1 ||
        typeof text !== "string" ||
        Reflect.ownKeys(entry).length !== 1 ||
        !file
      )
        throw new Error("Invalid chat entry");
      current();
      file.append(`${JSON.stringify({ text })}\n`);
    },
    async read(range: Bounds) {
      const offset = field(range, "offset"),
        limit = field(range, "limit");
      if (
        arguments.length !== 1 ||
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        !Number.isSafeInteger(limit) ||
        limit < 0 ||
        Reflect.ownKeys(range).length !== 2 ||
        !file
      )
        throw new Error("Invalid chat range");
      current();
      const lines: ChatLine[] = [];
      let skipped = 0;
      for (const line of file.read().split("\n")) {
        if (lines.length >= limit) break;
        try {
          const text: unknown = field(JSON.parse(line), "text");
          if (typeof text === "string" && skipped++ >= offset) lines.push(Object.freeze({ text }));
        } catch {
          continue;
        }
      }
      return Object.freeze(lines);
    },
  });
}

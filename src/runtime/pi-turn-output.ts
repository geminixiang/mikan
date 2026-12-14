import { AsyncLocalStorage } from "node:async_hooks";

type DriverEvent = Readonly<{ kind: "partial" | "answer" | "status"; text: string }>;
export type Emit = (event: DriverEvent) => Promise<void>;
const executing = new AsyncLocalStorage<object>();
const MAX_OUTPUT_CHARS = 131072;
export async function executeTurnOutput(
  current: () => boolean,
  execute: (emit: Emit, finish: Emit) => Promise<void>,
  preview?: (text: string) => Promise<void>,
) {
  const instance = Object.freeze({});
  let open = true;
  let response: string | undefined;
  try {
    const sink = (partial: boolean): Emit =>
      async function emit(event) {
        if (
          arguments.length !== 1 ||
          !open ||
          executing.getStore() !== instance ||
          !current() ||
          !event ||
          typeof event !== "object" ||
          Reflect.ownKeys(event).length !== 2
        )
          return;
        const kind = Object.getOwnPropertyDescriptor(event, "kind")?.value;
        const text: unknown = Object.getOwnPropertyDescriptor(event, "text")?.value;
        if (typeof text !== "string" || (kind !== "answer" && kind !== "partial")) return;
        const base = kind === "answer" ? "" : (response ?? "");
        if (base.length + text.length > MAX_OUTPUT_CHARS) return;
        response = base + text;
        if (partial) await preview?.(response);
      };
    await executing.run(instance, () => execute(sink(true), sink(false)));
    return response;
  } finally {
    open = false;
  }
}

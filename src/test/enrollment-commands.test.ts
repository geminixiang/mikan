import { describe, expect, test, vi } from "vitest";
import { divertEnrollmentCommands, enrollmentCommandOf } from "../adapters/enrollment-commands.js";
import type { NativeSource } from "../adapters/types.js";
import type { VerifiedInteraction } from "../identity/types.js";

const UNAVAILABLE = "Personal accounts are unavailable on this installation right now.";

function nativeSource(text: string) {
  const reply = vi.fn(async (_text: string) => {});
  let receive: ((actual: VerifiedInteraction) => Promise<void>) | undefined;
  const actual = Object.freeze({}) as VerifiedInteraction;
  const source: NativeSource = {
    evidence: () => undefined,
    delivery: (handle) =>
      handle === actual ? { text, thread: null, materialize: async () => [], reply } : undefined,
    install: (next) => {
      receive = next;
    },
  };
  return { source, actual, reply, deliver: () => receive!(actual) };
}

describe("enrollment commands", () => {
  test.each([
    ["/login openai", { command: "enroll", family: "openai" }],
    ["/login forget openai", { command: "forget", family: "openai" }],
    ["/login", "usage"],
    ["/login forget", "usage"],
  ] as const)("%j is an enrollment command", (text, parsed) => {
    expect(enrollmentCommandOf(text)).toEqual(parsed);
  });

  test("other text is not an enrollment command", () => {
    expect(enrollmentCommandOf("please log in to github")).toBeUndefined();
  });
});

describe("C1's live intake diverts enrollment commands before any work", () => {
  test("a login command reaches the mounted vault router and never the model", async () => {
    const native = nativeSource("/login openai");
    const route = vi.fn(async () => {});
    const work = vi.fn(async () => {});
    divertEnrollmentCommands(native.source, () => route).install(work);

    await native.deliver();

    expect(route).toHaveBeenCalledWith(native.actual);
    expect(work).not.toHaveBeenCalled();
    expect(native.reply).not.toHaveBeenCalled();
  });

  test.each(["/login openai", "/login forget openai", "/login"])(
    "%j while the vault is unavailable gets exactly the unavailable reply, no link",
    async (text) => {
      const native = nativeSource(text);
      const work = vi.fn(async () => {});
      divertEnrollmentCommands(native.source, () => undefined).install(work);

      await native.deliver();

      expect(native.reply.mock.calls).toEqual([[UNAVAILABLE]]);
      expect(work).not.toHaveBeenCalled();
    },
  );

  test("a bare /login while the vault is mounted explains the command without a link", async () => {
    const native = nativeSource("/login");
    const route = vi.fn(async () => {});
    divertEnrollmentCommands(native.source, () => route).install(vi.fn());

    await native.deliver();

    expect(route).not.toHaveBeenCalled();
    expect(native.reply).toHaveBeenCalledTimes(1);
    expect(native.reply.mock.calls[0]?.[0]).toContain("/login <service>");
    expect(native.reply.mock.calls[0]?.[0]).not.toMatch(/https?:/);
  });

  test("an ordinary message goes to the live work path unchanged", async () => {
    const native = nativeSource("summarize this thread");
    const route = vi.fn(async () => {});
    const work = vi.fn(async () => {});
    divertEnrollmentCommands(native.source, () => route).install(work);

    await native.deliver();

    expect(work).toHaveBeenCalledWith(native.actual);
    expect(route).not.toHaveBeenCalled();
  });
});

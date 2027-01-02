import { describe, expect, test, vi } from "vitest";
import { divertEnrollmentCommands, enrollmentCommandOf } from "../adapters/enrollment-commands.js";
import type { NativeSource } from "../adapters/types.js";
import type { VerifiedInteraction } from "../identity/types.js";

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
    ["/login", { command: "usage", family: "" }],
    ["/login forget", { command: "usage", family: "" }],
  ] as const)("%j is an enrollment command", (text, parsed) => {
    expect(enrollmentCommandOf(text)).toEqual(parsed);
  });

  test("other text is not an enrollment command", () => {
    expect(enrollmentCommandOf("please log in to github")).toBeUndefined();
  });
});

describe("C1's live intake diverts enrollment commands to the router, never replying itself", () => {
  test.each(["/login openai", "/login forget openai", "/login"])(
    "%j reaches the router and never the model",
    async (text) => {
      const native = nativeSource(text);
      const route = vi.fn(async () => {});
      const work = vi.fn(async () => {});
      divertEnrollmentCommands(native.source, route).install(work);

      await native.deliver();

      expect(route).toHaveBeenCalledWith(native.actual);
      expect(work).not.toHaveBeenCalled();
      expect(native.reply).not.toHaveBeenCalled();
    },
  );

  test("an ordinary message goes to the live work path unchanged", async () => {
    const native = nativeSource("summarize this thread");
    const route = vi.fn(async () => {});
    const work = vi.fn(async () => {});
    divertEnrollmentCommands(native.source, route).install(work);

    await native.deliver();

    expect(work).toHaveBeenCalledWith(native.actual);
    expect(route).not.toHaveBeenCalled();
  });
});

test.each([
  ["/pi-login github", false],
  ["/login confirm github 00000000-0000-0000-0000-000000000000", false],
  ["/login forget github", true],
] as const)(
  "project DM %s preserves unlink without offering a managed login",
  async (text, forget) => {
    const native = nativeSource(text);
    const route = vi.fn(async () => {});
    native.source.evidence = () => ({
      office: { platform: "slack", conversationId: "D1" },
      kind: "direct",
      origin: "own_message",
      user: "U1",
      peer: "U1",
      installation: "T1",
      occurrence: "1",
    });
    divertEnrollmentCommands(
      native.source,
      route,
      undefined,
      "native",
      (a) => a.conversationId === "D1",
    ).install(async () => {
      throw Error("Unexpected model");
    });
    await native.deliver();
    expect(route).toHaveBeenCalledTimes(forget ? 1 : 0);
    if (!forget) expect(native.reply).toHaveBeenCalledWith(expect.stringContaining("SSH"));
  },
);

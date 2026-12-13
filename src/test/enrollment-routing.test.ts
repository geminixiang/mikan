import { describe, expect, test, vi } from "vitest";
import { enrollmentRouting } from "../runtime/enrollment-routing.js";

const UNAVAILABLE = "Personal accounts are unavailable. Ask the operator to check OpenConnector.";

function verifiedSource(overrides: { kind?: string; origin?: string } = {}) {
  const reply = vi.fn(async (_text: string) => {});
  const cause = {};
  let command: "enroll" | "forget" | "usage" = "enroll";
  const actual = {};
  const routing = enrollmentRouting<object, object>({
    evidence: (handle) =>
      handle === actual
        ? {
            origin: overrides.origin ?? "own_message",
            kind: overrides.kind ?? "direct",
            occurrence: "1.000100",
            peer: "U1",
            installation: "T1",
            user: "U1",
            office: { platform: "slack", conversationId: "D1" },
          }
        : undefined,
    delivery: (handle) =>
      handle === actual ? { thread: null, command, family: "openai", reply } : undefined,
    attestDM: () => cause,
    bindAdmission: () => ({ admits: (c) => c === cause }),
    causeOwner: () => ({ platform: "slack", installation: "T1", user: "U1" }),
    causeOffice: () => ({ platform: "slack", conversationId: "D1" }),
  });
  return {
    routing,
    reply,
    send: async (next: typeof command) => {
      command = next;
      await routing.route(actual);
    },
  };
}

describe("every /login answer goes through the reviewed receipt router", () => {
  test.each(["enroll", "forget", "usage"] as const)(
    "without OpenConnector, %s explains that accounts are disabled",
    async (command) => {
      const source = verifiedSource();

      await source.send(command);

      expect(source.reply.mock.calls).toEqual([["Personal accounts are not enabled here."]]);
    },
  );

  test("once mounted, a bare /login gets the usage line from the router and the vault sees nothing", async () => {
    const source = verifiedSource();
    const vault = vi.fn(async () => "https://mikan.example.com/enroll/one");
    source.routing.installReceipt(vault);

    await source.send("usage");

    expect(vault).not.toHaveBeenCalled();
    expect(source.reply).toHaveBeenCalledTimes(1);
    expect(source.reply.mock.calls[0]?.[0]).toContain("/pi-login forget <service>");
    expect(source.reply.mock.calls[0]?.[0]).not.toMatch(/https?:/);
  });

  test("once mounted, an enrollment reaches the vault and its link goes back through the router", async () => {
    const source = verifiedSource();
    source.routing.installReceipt(async () => "https://mikan.example.com/enroll/one");

    await source.send("enroll");

    expect(source.reply.mock.calls).toEqual([["https://mikan.example.com/enroll/one"]]);
  });

  test("a mount that fails falls back to the unavailable reply", async () => {
    const source = verifiedSource();
    source.routing.installReceipt(async () => "https://mikan.example.com/enroll/one");
    source.routing.unavailable();

    await source.send("enroll");

    expect(source.reply.mock.calls).toEqual([[UNAVAILABLE]]);
  });

  test.each([
    ["a channel", { kind: "shared" }],
    ["an app message", { origin: "app" }],
  ])("%s gets no reply at all, not even unavailable", async (_case, overrides) => {
    const source = verifiedSource(overrides);

    await source.send("enroll");

    expect(source.reply).not.toHaveBeenCalled();
  });
});

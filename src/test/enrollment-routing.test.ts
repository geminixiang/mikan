import {
  copyFileSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { mountPersonalVault } from "../vault/personal-kernel.js";
import { issueTestLink } from "./fixtures/host-links.js";
import { privateReceiptFixture } from "./fixtures/vault-private-receipt.js";
import {
  endpoint,
  adminToken,
  fixtureJournalFiles,
  openConnectorFixture,
} from "./fixtures/open-connector/dispatch.js";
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

  test("unclassified startup errors never become operator or DM text", async () => {
    const source = verifiedSource();
    const warning = source.routing.unavailable(Error("private provider body /private-canary"));
    expect(warning).toBe(
      "Personal accounts are unavailable. Check the OpenConnector /mcp endpoint, admin access, LINK_URL and private vault permissions.",
    );
    await source.send("enroll");
    expect(source.reply).toHaveBeenCalledWith(expect.not.stringContaining("private"));
  });

  test.each([
    ["public-mint-intents.json", "{not-json", "could not read the mint journal"],
    [
      "open-connector-mint-intents.json",
      JSON.stringify({ version: 1, endpoint, issuerIdentity: "fixture", intents: {} }),
      "unsupported or invalid format",
    ],
    [
      "public-mint-intents.json",
      JSON.stringify({
        version: 2,
        endpoint,
        issuerIdentity: "fixture",
        intents: { "private-canary": null },
      }),
      "unsupported or invalid format",
    ],
    [
      "open-connector-mint-intents.json",
      JSON.stringify({ version: 2, endpoint, issuerIdentity: "private-canary", intents: {} }),
      "mint journal belongs to a different deployment",
    ],
    [
      "public-mint-intents.json",
      JSON.stringify({
        version: 2,
        endpoint,
        issuerIdentity: "fixture",
        intents: { ["mikan-public:" + "a".repeat(36)]: null },
      }),
      "could not reconcile outstanding token records",
    ],
  ])(
    "a refused %s leaves the synthetic copy intact and gives safe next steps",
    async (file, contents, reason) => {
      const root = mkdtempSync(join(realpathSync(tmpdir()), "mikan-startup-"));
      onTestFinished(() => rmSync(root, { recursive: true, force: true }));
      writeFileSync(join(root, "original"), contents, { mode: 0o600 });
      copyFileSync(join(root, "original"), join(root, file));
      const files = fixtureJournalFiles(root);
      const dm = await privateReceiptFixture(root);
      const error = await mountPersonalVault({
        endpoint,
        adminToken,
        issuerIdentity: "fixture",
        journalFiles: files,
        publicJournalFiles: files,
        fetch: openConnectorFixture().fetch,
        stateDir: root,
        signingKey: Buffer.alloc(32, 3),
        pageOrigin: "https://mikan.example.com",
        clock: Date.now,
        issueLinkToken: issueTestLink,
        ownerAdmission: () => undefined,
        computerAdmission: () => undefined,
        connectNotices: () => {
          throw Error("unexpected mount");
        },
        ...dm.enrollment,
      }).then(
        () => {
          throw Error("unexpected mount");
        },
        (e: unknown) => e,
      );
      const warning = dm.enrollment.unavailable(error);
      expect(await dm.loginSlash("one", "github")).toBe(
        "Personal accounts are unavailable. Ask your operator to check the startup warning before trying login again. Ordinary chat still works.",
      );
      expect(warning).toContain(reason);
      expect(warning).not.toContain("private-canary");
      await dm.another("two");
      await dm.close("Ordinary answer");
      expect(dm.messages).toContainEqual({ channel: "dm-two", text: "Ordinary answer" });
      expect(readFileSync(join(root, file), "utf8")).toBe(contents);
    },
  );

  test.each([
    ["a channel", { kind: "shared" }],
    ["an app message", { origin: "app" }],
  ])("%s gets no reply at all, not even unavailable", async (_case, overrides) => {
    const source = verifiedSource(overrides);

    await source.send("enroll");

    expect(source.reply).not.toHaveBeenCalled();
  });
});

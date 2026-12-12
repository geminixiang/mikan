import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { connectOfficeRecords } from "../office/scope.js";
import { createIdentity } from "../identity/index.js";
import type { EdgeFacts, VerifiedInteraction } from "../identity/types.js";
import { mountLiveReceipts } from "../runtime/live-receipts.js";
import { startTurnJournal } from "../runtime/turn-journal.js";

interface Click {
  message: string;
  channel: string;
  actionId: string;
  value: string;
}
type Facts = EdgeFacts & { click?: Click };
const cleanup: (() => void)[] = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "mikan-button-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  let click: Click | undefined;
  const runs: string[] = [];
  const ephemeral = vi.fn(async (_text: string) => {});
  async function boot() {
    const facts = new WeakMap<VerifiedInteraction, Facts>();
    const evidence = (handle: VerifiedInteraction) => facts.get(handle);
    const journal = startTurnJournal(join(root, "journal"), connectOfficeRecords, evidence);
    cleanup.push(journal.close);
    const identity = createIdentity({ evidence, clock: Date.now, hostRecords: journal.facts });
    let listener!: (h: VerifiedInteraction) => Promise<void>;
    const queue: (() => Promise<void>)[] = [];
    await mountLiveReceipts({
      source: {
        evidence,
        delivery: () => ({
          ephemeral,
          thread: null,
          text: "request",
          materialize: async () => [],
          reply: async () => {},
          async replyWithButton(_text: string, button: { actionId: string; value: string }) {
            click = { ...button, channel: "dm", message: "confirmed-1" };
            return { channel: "dm", message: "confirmed-1" };
          },
        }),
        install: (receive) => {
          listener = receive;
        },
      },
      journal,
      ...identity,
      queue: (commit) => {
        queue.push(commit);
      },
      async consume(_input, run) {
        runs.push(run.occurrence);
        if (run.occurrence === "issue") {
          await run.issueButton?.("Confirm", "approve");
        }
        return undefined;
      },
    });
    return {
      close: journal.close,
      async receive(occurrence: string, clicked?: Click, user = "owner") {
        const handle = Object.freeze({}) as VerifiedInteraction;
        facts.set(handle, {
          office: { platform: "slack", conversationId: "dm" },
          installation: "install",
          peer: user,
          user,
          kind: "direct",
          origin: clicked ? "owner_action" : "own_message",
          occurrence,
          click: clicked,
        });
        await listener(handle);
        await Promise.all(queue.splice(0).map((commit) => commit()));
      },
    };
  }
  const live = await boot();
  await live.receive("issue");
  expect(click, "Run must issue a button through the bound transport").toBeDefined();
  return { click: click!, live, boot, runs, ephemeral };
}

test.each(["forged nonce", "other message", "other user"])(
  "rejects %s without burning the owner's button",
  async (attack) => {
    const { live, click, runs } = await fixture();
    await live.receive(
      "bad",
      {
        ...click,
        value: attack === "forged nonce" ? "fake" : click.value,
        message: attack === "other message" ? "other" : click.message,
      },
      attack === "other user" ? "stranger" : "owner",
    );
    await live.receive("valid", click);
    expect(runs).toEqual(["issue", "valid"]);
  },
);
test.each(["expired", "used"])(
  "only the original participant gets an ephemeral next step for a %s proposal",
  async (state) => {
    const { live, click, runs, ephemeral } = await fixture();
    if (state === "used") await live.receive("approved", click);
    const clock = vi
      .spyOn(Date, "now")
      .mockReturnValue(Date.now() + (state === "expired" ? 7 * 86400000 : 0));
    try {
      await live.receive("other", click, "stranger");
      await live.receive("wrong-message", { ...click, message: "other" });
      await live.receive("invented", { ...click, value: "unissued" });
      expect(ephemeral).not.toHaveBeenCalled();
      await live.receive("retry", click);
      expect(ephemeral).toHaveBeenCalledExactlyOnceWith(
        "This button is no longer available. Ask me for a new proposal.",
      );
      expect(runs).toEqual(state === "used" ? ["issue", "approved"] : ["issue"]);
    } finally {
      clock.mockRestore();
    }
  },
);
test("two simultaneous native clicks and a later click admit exactly one work item", async () => {
  const { live, click, runs } = await fixture();
  await Promise.all([live.receive("click-a", click), live.receive("click-b", click)]);
  await live.receive("later", click);
  expect(runs).toHaveLength(2);
  expect(["click-a", "click-b"]).toContain(runs[1]);
});
test("after restart an unspent button works and a spent one stays spent", async () => {
  const { live, click, boot, runs } = await fixture();
  live.close();
  const restarted = await boot();
  await restarted.receive("valid", click);
  restarted.close();
  await (await boot()).receive("new-occurrence", click);
  expect(runs).toEqual(["issue", "valid"]);
});

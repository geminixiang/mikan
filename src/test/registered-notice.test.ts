import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ActorExecutionResolver } from "../sandbox/workspace-launch.js";
import { installSessionStorage } from "../sessions/session-store.js";
import { storedOfficeRecords, connectOfficeRecords } from "../office/scope.js";
import { startTurnJournal } from "../runtime/turn-journal.js";
import { expect, test, onTestFinished } from "vitest";
import { createRegistrationSource, noticeTransportRegistry } from "../runtime/registered-notice.js";
import type { ConversationMessage, QueueOutcome } from "../runtime/types.js";
import { createWorkspace } from "./workspace-fixture.js";

function host(fail?: "work" | "reply") {
  const commits: (() => Promise<void>)[] = [];
  const replies: string[] = [];
  const messages: ConversationMessage[] = [];
  let outcome: QueueOutcome = "accepted";
  const dir = mkdtempSync(join(tmpdir(), "notice-"));
  const journal = startTurnJournal(join(dir, "journal.sqlite"), connectOfficeRecords);
  onTestFinished(() => {
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const workspace = createWorkspace({ root: dir, stateDir: dir });
  const transports = noticeTransportRegistry(
    journal,
    storedOfficeRecords(dir, installSessionStorage, workspace),
    () => false,
  );
  transports.install("slack", (inspect) => (actual) => {
    const route = inspect(actual);
    if (!route) return undefined;
    return {
      kind: "shared",
      offer(commit) {
        commits.push(commit);
        return outcome;
      },
      reply: async (text) => {
        replies.push(route.address.conversationId + ":" + text);
        if (fail === "reply") throw new Error("synthetic private reply error");
      },
    };
  });
  const connect: import("../runtime/types.js").ConnectNotices = (lookup) =>
    transports.connect(lookup, async (message) => {
      const decision = await new ActorExecutionResolver(undefined).resolve({
        ...message,
        projection: message.projection,
      });
      expect(decision.projection.readableConversationIds).toEqual([message.address.conversationId]);
      messages.push(message);
      if (fail === "work") throw new Error("synthetic private work error");
      return message.text;
    });
  void transports.ready("slack", connect);
  const register = createRegistrationSource(connect);
  const occurrence = (office: string) =>
    register({
      address: { platform: "slack", conversationId: office },
      sessionKey: office,
      kind: "scheduled",
      occurrence: "event:alarm",
      fireId: "alarm-1",
      thread: undefined,
    });
  return {
    occurrence,
    commits,
    replies,
    messages,
    setOutcome: (value: QueueOutcome) => {
      outcome = value;
    },
  };
}
test("queued notices cannot redirect input, session, or reply; Run constructs the nonpersonal message", async () => {
  const h = host(),
    a = h.occurrence("C1"),
    b = h.occurrence("C2");
  const notice = { kind: "scheduled" as const, text: "one" };
  const redirected = { ...notice, sessionKey: "C2", userId: "owner" };
  expect(await a(redirected)).toBe("closed");
  expect(h.commits).toHaveLength(0);
  expect(await a(notice)).toBe("accepted");
  notice.text = "changed";
  expect(await b({ kind: "scheduled", text: "two" })).toBe("accepted");
  await Reflect.apply(h.commits[0]!, undefined, [h.commits[1]]);
  expect(h.messages).toEqual([]);
  await h.commits[1]!();
  await Promise.all([h.commits[0]!(), h.commits[0]!()]);
  expect(h.replies).toEqual(["C2:two", "C1:one"]);
  expect(
    h.messages.map((m) => [
      m.sessionKey,
      m.address.conversationId,
      m.userId,
      m.text,
      "personal" in m,
      m.taskFence,
    ]),
  ).toEqual([
    ["C2", "C2", "EVENT", "two", false, undefined],
    ["C1", "C1", "EVENT", "one", false, undefined],
  ]);
  expect(h.messages[0]?.requestId).toBeTruthy();
  expect(h.messages[0]?.requestId).not.toBe(h.messages[1]?.requestId);
  expect(await a(notice)).toBe("closed");
});
test.each([
  ["work", "Scheduled event work failed"],
  ["reply", "Scheduled event reply delivery unconfirmed"],
] as const)(
  "scheduled %s failure rejects without the original error",
  async (phase, diagnostic) => {
    const h = host(phase);
    expect(await h.occurrence("C1")({ kind: "scheduled", text: "notice" })).toBe("accepted");
    const commit = h.commits[0]!;
    const failure = commit();
    await expect(failure).rejects.toMatchObject({ message: diagnostic });
    await expect(failure).rejects.not.toHaveProperty("cause");
    await commit();
    expect(h.messages).toHaveLength(1);
    expect(h.replies).toHaveLength(phase === "work" ? 0 : 1);
  },
);
test.each(["full", "closed"] as const)(
  "a %s queue cannot later dispatch its rejected commit",
  async (outcome) => {
    const h = host(),
      deliver = h.occurrence("C1");
    h.setOutcome(outcome);
    expect(await deliver({ kind: "scheduled", text: "notice" })).toBe(outcome);
    await h.commits[0]!();
    expect(h.messages).toEqual([]);
    h.setOutcome("accepted");
    expect(await deliver({ kind: "scheduled", text: "notice" })).toBe("accepted");
    await h.commits[1]!();
    expect(h.messages).toHaveLength(1);
  },
);

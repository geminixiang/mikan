import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, expect, vi, onTestFinished } from "vitest";
import { createWorkspace } from "./workspace-fixture.js";
import { officeInstallations } from "../office/installations.js";
import { SessionStore, installSessionStorage } from "../sessions/session-store.js";
import { startTurnJournal } from "../runtime/turn-journal.js";

import { withTestSession } from "./fixtures/history-session.js";
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "receipt-reads-"));
  const workspace = createWorkspace({
    root: join(root, "workspace"),
    stateDir: join(root, "state"),
  });
  const snapshots = officeInstallations(workspace, installSessionStorage);
  const journal = startTurnJournal(join(root, "state", "run.sqlite"), snapshots.officeRecords);
  onTestFinished(() => {
    journal.close();
    rmSync(root, { recursive: true, force: true });
  });
  const office = workspace.office({ platform: "slack", conversationId: "C1" });
  office.ensure();
  const native = {
    installation: "install",
    channel: "C1",
    ts: "100.02",
    thread: "100.01",
    text: "hello",
    files: [],
    user: "U1",
    bot: false,
  };
  const actual = {};
  const install = (
    facts: Omit<typeof native, "thread"> & {
      thread?: string;
      interaction?: Readonly<Record<string, unknown>>;
    },
  ) =>
    snapshots.installSlackIntake(
      (x) => (x === actual ? Object.freeze(facts) : undefined),
      journal.slackReceiptReads({
        receiptSubmission: SessionStore.receiptSubmission,
      }),
    );
  const enter = install(native);
  return { office, snapshots, journal, actual, native, enter, install };
}
test.each(["100.01", undefined])(
  "recent chat keeps the last twelve complete lines in %s",
  async (thread) => {
    const { office, actual, native, install } = fixture();
    const bot = { ts: "101", user: "bot", threadTs: thread, isMessagingBot: true };
    const suffix = "🍊".repeat(40000);
    const later = Array.from({ length: 11 }, (_, i) => ({
      ts: String(102 + i),
      threadTs: thread,
      userName: "Bob",
      text: String(i),
    }));
    const rows = [
      { ts: "99", text: "older", threadTs: thread, displayName: { toString: null } },
      { ts: "100.01", threadTs: "100.01", text: "parent" },
      { ...bot, text: "start " },
      { ts: "100.03", threadTs: "sibling", text: "other" },
      { ...bot, text: suffix },
      { ts: native.ts, threadTs: thread, text: "current" },
      ...later,
    ];
    writeFileSync(
      office.logPath,
      rows.map((row) => JSON.stringify(row)).join("\r\nmalformed\nnull\n"),
    );
    await install({ ...native, thread })(actual, async (receipt) => {
      expect(receipt.readRecent()).toEqual([
        { ts: bot.ts, text: "start " + suffix, speaker: "mikan", isMikan: true },
        ...later.map(({ ts, text }) => ({ ts, text, speaker: "Bob", isMikan: false })),
      ]);
    });
  },
);
test("recent chat matches escaped thread IDs and ignores lookalikes outside the thread", async () => {
  const { office, enter, actual } = fixture();
  writeFileSync(
    office.logPath,
    [
      String.raw`{"ts":"100\u002e01","text":"parent"}`,
      `{"ts":"102","threadTs":"100.010","text":"100.01"}`,
      `{"threadTs":"100.01","ts":"103","text":"invalid"`,
      String.raw`{"ts":"104","threadTs":"100.0\u0031","text":"reply"}`,
      String.raw`{"ts":"105","threadTs":"other","text":"a\nb"}`,
    ].join("\n"),
  );
  await enter(actual, async (receipt) => {
    expect(receipt.readRecent().map(({ text }) => text)).toEqual(["parent", "reply"]);
  });
});
test("a receipt reads only its own request state; metadata, selectors and an expired receipt prove nothing", async () => {
  const { office, actual, enter } = fixture();
  await (await SessionStore.open(office, "C1:foreign")).close();
  writeFileSync(
    office.logPath,
    JSON.stringify({
      ts: "answer",
      threadTs: "100.01",
      replyTo: "100.02",
      sessionKey: "C1:100.01",
      user: "bot",
      isMessagingBot: true,
      text: "done",
    }) + "\n",
  );
  let stale!: () => Promise<string>;
  await enter(actual, async (receipt) => {
    stale = receipt.requestState;
    expect(await receipt.requestState()).toBe("unseen");
    await expect(Reflect.apply(receipt.requestState, undefined, ["answer"])).rejects.toThrow();
  });
  await expect(stale()).rejects.toThrow();
});
test("staging publishes only verified receipt files once; selectors and expired receipts are refused", async () => {
  const { actual, native, install, office } = fixture();
  const download = vi.fn(async (path: string) => writeFileSync(path, "native bytes"));
  const facts = { ...native, items: [{ name: "actual.txt", download }] };
  let stale!: () => Promise<unknown>;
  await install(facts)(actual, async (receipt) => {
    stale = receipt.stageFiles;
    await expect(Reflect.apply(receipt.stageFiles, receipt, ["C-other"])).rejects.toThrow();
    const [first, again] = await Promise.all([receipt.stageFiles(), receipt.stageFiles()]);
    expect(first).toEqual(again);
    expect(first.saved[0]?.name).toBe("actual.txt");
    expect(first.saved[0]?.workspaceFile).not.toContain(office.dir);
    expect(download).toHaveBeenCalledTimes(1);
  });
  await expect(stale()).rejects.toThrow();
});
test("expired intake cannot publish a file whose download is still in flight", async () => {
  const { actual, install, native, office } = fixture();
  let resumeDownload!: () => void;
  const gate = new Promise<void>((resolve) => {
    resumeDownload = resolve;
  });
  const facts = {
    ...native,
    items: [
      {
        name: "late.txt",
        async download(path: string) {
          await gate;
          writeFileSync(path, "late");
        },
      },
    ],
  };
  let result!: Promise<unknown>;
  await install(facts)(actual, async (receipt) => {
    result = receipt.stageFiles();
  });
  resumeDownload();
  await expect(result).rejects.toThrow();
  expect(readdirSync(office.dir).filter((name) => name.startsWith("attachment-"))).toEqual([]);
});
test("only a confirmed reply to the original submitted occurrence is answered on replay", async () => {
  const { office, snapshots, journal, actual, native, enter, install } = fixture();
  const sessionKey = "C1:100.01",
    id = JSON.stringify(["slack", "install", "C1", "100.02"]);
  await (await SessionStore.open(office, sessionKey)).close();
  let target!: object, retired!: () => Promise<string>;
  await enter(actual, async (receipt) => {
    target = receipt;
    retired = receipt.requestState;
    expect(await receipt.requestState()).toBe("unseen");
  });
  await expect(retired()).rejects.toThrow();
  expect(() =>
    journal.claimPublic(id, { key: "C1:foreign", user: native.user, action: false }),
  ).toThrow();
  expect(journal.claimPublic(id, { key: sessionKey, user: native.user, action: false })).toBe(true);
  await withTestSession({ office, sessionKey }, async (storage) => {
    const engine = await SessionStore.engineRegistration(storage, sessionKey);
    journal.registerSlackSubmission(id, sessionKey, engine!.instance);
  });
  writeFileSync(
    office.logPath,
    JSON.stringify({
      user: "bot",
      isMessagingBot: true,
      ts: "answer",
      replyTo: native.ts,
      sessionKey,
      text: "answered",
    }) + "\n",
  );
  await install(native)(actual, async (r) => expect(await r.requestState()).toBe("admitted"));
  const proof = {},
    sent = { target, installation: "install", channel: "C1", thread: "100.01", ts: "confirmed" };
  const confirm = snapshots.installSlackReply((p) => (p === proof ? sent : undefined));
  expect(() => confirm({})).toThrow();
  confirm(proof).append("answer");
  await install(native)(actual, async (r) => expect(await r.requestState()).toBe("answered"));
  await expect(
    install({ ...native, thread: "foreign" })(actual, async (r) => r.requestState()),
  ).rejects.toThrow();
  await install({
    ...native,
    ts: "action:100.02",
    interaction: { actionId: "approve", messageTs: "42" },
  })(actual, async (r) => expect(await r.requestState()).toBe("unseen"));
  await expect(
    install({
      ...native,
      ts: "action:100.02",
      interaction: { actionId: "other", messageTs: "42" },
    })(actual, async (r) => r.requestState()),
  ).rejects.toThrow();
  const replacement = await SessionStore.open(office, sessionKey);
  await replacement.reset();
  await replacement.close();
  await expect(install(native)(actual, async (r) => r.requestState())).rejects.toThrow(/replaced/i);
});

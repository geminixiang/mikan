import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, expect, vi, onTestFinished } from "vitest";
import { createWorkspace } from "./workspace-fixture.js";
import { publicOfficeSnapshots } from "../office/public-snapshots.js";
import { SessionStore, installSessionStorage } from "../sessions/session-store.js";
import { startTurnJournal } from "../runtime/turn-journal.js";

import { withTestSession } from "./fixtures/history-session.js";
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "receipt-reads-"));
  const workspace = createWorkspace({
    root: join(root, "workspace"),
    stateDir: join(root, "state"),
  });
  const snapshots = publicOfficeSnapshots(workspace, installSessionStorage);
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
  const active = vi.fn(() => false);
  const install = (
    facts: Omit<typeof native, "thread"> & {
      thread?: string;
      interaction?: Readonly<Record<string, unknown>>;
    },
  ) =>
    snapshots.installSlackIntake(
      (x) => (x === actual ? Object.freeze(facts) : undefined),
      journal.slackReceiptReads({
        active: active,
        historyExists: SessionStore.historyExists,
        receiptSubmission: SessionStore.receiptSubmission,
      }),
    );
  const enter = install(native);
  return { office, snapshots, journal, actual, native, active, enter, install };
}
test("routing reads only the authenticated native thread; metadata, selectors and an expired receipt prove nothing", async () => {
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
  let stale!: () => Promise<boolean>;
  await enter(actual, async (receipt) => {
    stale = receipt.threadExists;
    expect(await receipt.threadExists()).toBe(false);
    expect(await receipt.requestState()).toBe("unseen");
    await expect(Reflect.apply(receipt.threadExists, undefined, ["foreign"])).rejects.toThrow();
    await expect(Reflect.apply(receipt.requestState, undefined, ["answer"])).rejects.toThrow();
    await (await SessionStore.open(office, "C1:100.01")).close();
    expect(await receipt.threadExists()).toBe(true);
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
test("a native thread can match an active session without transcript creation; no native thread is always false", async () => {
  const { office, install, actual, native, active } = fixture();
  active.mockReturnValue(true);
  await install(native)(actual, async (r) => expect(await r.threadExists()).toBe(true));
  expect(active).toHaveBeenCalledExactlyOnceWith(office.address, "C1:100.01");
  expect(await SessionStore.exists(office, "C1:100.01")).toBe(false);
  await install({ ...native, ts: "200", thread: undefined })(actual, async (r) =>
    expect(await r.threadExists()).toBe(false),
  );
  expect(active).toHaveBeenCalledOnce();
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

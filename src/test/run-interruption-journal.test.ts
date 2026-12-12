import { mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createIdentity } from "../identity/index.js";
import { identityFixture } from "./identity-fixture.js";
import { SessionStore, installSessionStorage } from "../sessions/session-store.js";
import { storedOfficeRecords, type OfficeScope } from "../office/scope.js";
import { createWorkspace } from "../office/index.js";
import { materializeWorkspace } from "../office/scope.js";
import { startTurnJournal } from "../runtime/turn-journal.js";

let root: string;
const receipt = Object.freeze({
  platform: "slack",
  installation: "install-a",
  privateOfficeId: "dm-a",
  privatePeerId: "peer-a",
  ownerUserId: "peer-a",
  occurrenceId: "event-a",
  replyThreadId: "thread-a",
  inputRef: "input-a",
  encodedCause: "fixture",
});
const journals: ReturnType<typeof startTurnJournal>[] = [];
const path = () => join(root, "host.sqlite");
function boot() {
  const dir = join(root, "workspace");
  mkdirSync(dir, { recursive: true });
  const journal = startTurnJournal(
    path(),
    storedOfficeRecords(
      root,
      installSessionStorage,
      createWorkspace({ root: dir, stateDir: root }),
    ),
  );
  journals.push(journal);
  return journal;
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mikan-journal-"));
});
afterEach(() => {
  for (const journal of journals.splice(0)) journal.close();
  rmSync(root, { recursive: true, force: true });
});

test("chat methods follow the live Office invocation, not the holder of a retained method", async () => {
  const journal = boot();
  const a = journal.start(receipt)!;
  const b = journal.start({ ...receipt, privateOfficeId: "dm-b", occurrenceId: "event-b" })!;
  const bounds = { offset: 0, limit: 20 };
  await a.withOffice(async ({ chat }) => {
    await chat.append({ text: "A" });
    await b.withOffice(async ({ chat: other }) => {
      await other.append({ text: "B" });
      await expect(chat.read(bounds)).rejects.toThrow();
      await expect(chat.append({ text: "foreign" })).rejects.toThrow();
      expect(await other.read(bounds)).toEqual([{ text: "B" }]);
    });
    expect(await chat.read(bounds)).toEqual([{ text: "A" }]);
    await expect(
      Reflect.apply(chat.append, null, [
        {
          text: "forged",
          logPath: "other",
          sessionKey: "other",
          attachments: [],
          replyTo: "other",
        },
      ]),
    ).rejects.toThrow();
    a.settle();
    await expect(chat.read(bounds)).rejects.toThrow();
  });
});

test.each(["settlement", "reset", "epoch"] as const)(
  "retained restore loses personal authority after %s",
  (reason) => {
    const journal = boot();
    const issuer = identityFixture();
    const actual = issuer.interaction({
      office: { platform: "slack", conversationId: receipt.privateOfficeId },
      installation: receipt.installation,
      user: receipt.ownerUserId,
      peer: receipt.privatePeerId,
      occurrence: receipt.occurrenceId,
    });
    const encodedCause = issuer.identity
      .persistenceFor(issuer.identity.attestDM(actual))
      .encodeCause();
    const work = journal.start({ ...receipt, encodedCause })!;
    const identity = createIdentity({
      evidence: () => undefined,
      hostRecords: journal.facts,
      clock: Date.now,
    });
    const { restoreCause } = identity.recoveryFor(work.record);
    expect(identity.isPersonal(restoreCause())).toBe(true);
    if (reason === "settlement") expect(work.settle()).toBe(true);
    else if (reason === "reset") expect(work.resetSession()).toBe(true);
    else {
      journal.close();
      expect(boot().recover()).toHaveLength(1);
    }
    expect(identity.isPersonal(restoreCause())).toBe(false);
  },
);

test.each(
  [false, true].flatMap((recovered) =>
    ["dm-a", "dm-b"].map((secondOffice) => ({ recovered, secondOffice })),
  ),
)(
  "office operations follow only the executing work (recovered=$recovered, sibling=$secondOffice)",
  async ({ recovered, secondOffice }) => {
    const first = boot();
    const a = first.start(receipt)!;
    const b = first.start({ ...receipt, occurrenceId: "event-b", privateOfficeId: secondOffice })!;
    if (recovered) first.close();
    const [left, right] = recovered
      ? boot()
          .recover()
          .toSorted((l, r) => l.anchor.occurrenceId.localeCompare(r.anchor.occurrenceId))
      : [a, b];
    let foreignProjection!: ReturnType<OfficeScope["workspaceProjection"]>;
    let foreign!: OfficeScope;
    let file!: ReturnType<OfficeScope["sessionStorage"]>;
    let finish!: () => void;
    const checked = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const firstDispatch = left!.withOffice(async (own) => {
      expect(own.officeView()).toEqual({
        address: { platform: "slack", conversationId: "dm-a" },
        kind: "direct",
      });
      const projection = own.workspaceProjection();
      foreignProjection = projection;
      const plan = materializeWorkspace(projection);
      expect(plan.mounts).toHaveLength(3);
      expect(plan.mounts.map((m) => m.readOnly)).toEqual([false, true, true]);
      file = own.sessionStorage();
      expect(Reflect.ownKeys(file)).toEqual([]);
      foreign = own;
      await checked;
      expect(own.workspaceProjection()).toBe(projection);
      left!.settle();
      expect(() => own.workspaceProjection()).toThrow();
      expect(() => materializeWorkspace(projection)).toThrow();
    });

    try {
      await right!.withOffice(async (other) => {
        await expect(SessionStore.engineRegistration(file, secondOffice)).rejects.toThrow();
        await expect(
          SessionStore.whileCheckingInterruption(file, async () => {
            throw new Error("foreign callback invoked");
          }),
        ).rejects.toThrow(/outside the admitted work/);
        expect(() => materializeWorkspace(foreignProjection)).toThrow();
        expect(() => materializeWorkspace({ ...other.workspaceProjection() })).toThrow();
        expect(other.officeView().address.conversationId).toBe(secondOffice);
        expect(() => Reflect.apply(other.officeView, undefined, [foreign])).toThrow();
        expect(() => Reflect.apply(other.workspaceProjection, undefined, [foreign])).toThrow();
        expect(Reflect.ownKeys(other.workspaceProjection())).toEqual([]);
        expect(() => foreign.officeView()).toThrow();
        expect(() => foreign.workspaceProjection()).toThrow();
      });
    } finally {
      finish();
      await firstDispatch;
    }
  },
);

test("replacing a pinned office root invalidates its projection before launch", async () => {
  const work = boot().start(receipt)!;
  await work.withOffice((scope) => {
    const projection = scope.workspaceProjection();
    const own = materializeWorkspace(projection).mounts[0]!.source;
    renameSync(own, own + "-old");
    mkdirSync(own);
    expect(() => materializeWorkspace(projection)).toThrow();
  });
});

test("start is durable before effects; each epoch claims once and fences earlier holders", () => {
  const first = boot();
  const original = first.start(receipt)!;
  expect(first.start(receipt)).toBeUndefined();
  expect(() => boot()).toThrow();
  first.close();
  const second = boot();
  const [claim] = second.recover();
  expect(claim!.anchor).toEqual(original.anchor);
  expect(claim!.anchor.replyThreadId).toBe(receipt.replyThreadId);
  expect(second.recover()).toEqual([]);
  second.close();
  const third = boot();
  const [again] = third.recover();
  expect(again!.anchor.workId).toBe(original.anchor.workId);
  expect(claim!.claimMutation(0, 0, "late")).toBe("refused");
  expect(original.settle()).toBe(false);
  expect(claim!.settle()).toBe(false);
  expect(again!.settle()).toBe(true);
  expect(again!.claimMutation(0, 0, "late")).toBe("refused");
  third.close();
  const last = boot();
  expect(last.recover()).toEqual([]);
  expect(last.start(receipt)).toBeUndefined();
});

test("reset invalidates the old generation; a fork retains its own current generation", () => {
  const first = boot();
  const previous = first.start(receipt)!;
  const fork = first.start({ ...receipt, occurrenceId: "event-b", replyThreadId: "thread-b" })!;
  expect(fork.anchor.sessionInstanceId).not.toBe(previous.anchor.sessionInstanceId);
  expect(previous.resetSession()).toBe(true);
  const current = first.start({ ...receipt, occurrenceId: "event-c" })!;
  expect(current.anchor.sessionInstanceId).not.toBe(previous.anchor.sessionInstanceId);
  expect(previous.claimMutation(0, 0, "stale")).toBe("refused");
  first.close();
  expect(
    boot()
      .recover()
      .map((work) => work.anchor.workId)
      .toSorted(),
  ).toEqual([fork.anchor.workId, current.anchor.workId].toSorted());
});

test.each(["work-only", "missing"])("%s interruption cannot dispatch personally", (fault) => {
  const first = boot();
  first.start(receipt);
  first.close();
  const disk = new DatabaseSync(path());
  try {
    disk.exec(fault === "missing" ? "DELETE FROM turns" : "UPDATE turns SET work = 'other-work'");
  } finally {
    disk.close();
  }
  expect(boot().recover()).toEqual([]);
});

test("crash after external commit but before acknowledgement never resends", () => {
  const first = boot();
  const original = first.start(receipt)!;
  const provider = vi.fn();
  const digest = "digest-a";
  expect(original.claimMutation(0, 0, digest)).toBe("claimed");
  provider();
  first.close();
  const [continuation] = boot().recover();
  expect(continuation!.claimMutation(0, 0, digest)).toBe("unknown");
  expect(original.acknowledge(0, 0, digest)).toBe(false);
  expect(provider).toHaveBeenCalledTimes(1);
});

import {
  mkdirSync,
  mkdtempSync,
  chmodSync,
  statSync,
  renameSync,
  rmSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { registeredScheduleFiles, scheduleFor } from "./fixtures/registered-schedule-files.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as log from "../log.js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { EventScheduler } from "../events/scheduler.js";
import { bindScheduleRecovery } from "../office/index.js";
import { readOfficeSchedules } from "../office/registered-file.js";
import { OfficeEventStore } from "../events/index.js";
import { createEventTool } from "../harness/tools/event.js";
import { callableTool } from "./tool-api.js";
import { createIdentity } from "../identity/index.js";
import { identityFixture } from "./identity-fixture.js";
import { SessionStore, installSessionStorage } from "../sessions/session-store.js";
import { storedOfficeRecords, type OfficeScope } from "../office/scope.js";
import { materializeWorkspace } from "../office/projection.js";
import { mountLiveReceipts } from "../runtime/live-receipts.js";
import { startTurnJournal } from "../runtime/turn-journal.js";
import { closeWorkspacePins, createWorkspace } from "./workspace-fixture.js";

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
function boot(
  readAnswer?: Parameters<typeof startTurnJournal>[3],
  planPrivateReply?: (platform: string, text: string) => string[],
  connectSchedules?: ReturnType<typeof registeredScheduleFiles>,
) {
  const dir = join(root, "workspace");
  mkdirSync(dir, { recursive: true });
  const journal = startTurnJournal(
    path(),
    storedOfficeRecords(
      root,
      installSessionStorage,
      createWorkspace({ root: dir, stateDir: root }),
    ),
    undefined,
    readAnswer,
    {
      connectSchedules: connectSchedules ?? registeredScheduleFiles(root),
      planPrivateReply,
      disclosePrivateReply: planPrivateReply ? (text) => text : undefined,
    },
  );
  journals.push(journal);
  return journal;
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mikan-journal-"));
});
afterEach(() => {
  for (const journal of journals.splice(0)) journal.close();
  closeWorkspacePins();
  rmSync(root, { recursive: true, force: true });
});

test("a DM can list and cancel its pending reminders after restart, not another DM's", async () => {
  const journal = boot();
  const parent = journal.start(receipt)!;
  scheduleFor(parent, { text: "finished", at: new Date(0).toISOString() });
  scheduleFor(parent, { text: "check inventory", at: "2099-01-01T12:00:00Z" });
  scheduleFor(parent, { text: "daily", cron: "0 9 * * *", timezone: "Asia/Taipei" });
  parent.settle();
  expect(journal.acceptDueFires()[0]?.start()?.settle()).toBe(true);
  journal.close();
  const restored = boot();
  const workspace = createWorkspace({ root: join(root, "workspace"), stateDir: root });
  function dm(conversationId: string, userId: string) {
    const office = workspace.office({ platform: "slack", conversationId });
    office.ensure();
    const { tool, setEventContext } = createEventTool(
      new OfficeEventStore(office.eventFiles(), undefined, restored.pendingSchedule),
    );
    const editor = restored.start({
      ...receipt,
      privateOfficeId: conversationId,
      ownerUserId: userId,
      privatePeerId: userId,
      occurrenceId: "cancel",
    })!;
    setEventContext({
      platform: "slack",
      conversationId,
      conversationKind: "direct",
      userId,
      schedule: () => (payload, filename) => editor.writeSchedule(payload, filename).filename,
    });
    return callableTool(tool);
  }
  const own = dm("dm-a", "peer-a"),
    other = dm("dm-b", "peer-b");
  async function list(tool: typeof own) {
    const [out] = (await tool.execute("list", { action: "list" })).content;
    if (out?.type !== "text") throw Error("No list");
    return JSON.parse(out.text).events;
  }
  const listed = await list(own);
  expect(listed).toHaveLength(2);
  expect(listed).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        payload: expect.objectContaining({ text: "check inventory" }),
        nextRun: "2099-01-01T12:00:00.000Z",
      }),
      expect.objectContaining({
        payload: expect.objectContaining({ text: "daily", timezone: "Asia/Taipei" }),
        nextRun: expect.any(String),
      }),
    ]),
  );
  expect(await list(other)).toEqual([]);
  for (const { filename } of listed) {
    await expect(other.execute("cancel", { action: "delete", filename })).rejects.toThrow(
      /not found/,
    );
    await own.execute("cancel", { action: "delete", filename });
  }
  expect(await list(own)).toEqual([]);
  restored.close();
  const again = boot();
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date("2100-01-01T00:00:00Z"));
    expect(again.acceptDueFires()).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

test("a ready private tick finishes the readable DM without consuming the unreadable DM's reminder", async () => {
  const ids = ["dm-a", "dm-b"];
  const simulate = process.getuid?.() === 0;
  let deniedDirectory: string | undefined;
  const denial = Object.assign(new Error("Fixture events directory denied"), { code: "EACCES" });
  const read: typeof readOfficeSchedules = (directory, identity) =>
    directory === deniedDirectory
      ? { leafReadDenied: denial }
      : readOfficeSchedules(directory, identity);
  const journal = boot(
    undefined,
    undefined,
    registeredScheduleFiles(root, receipt.installation, ids, read),
  );
  const issuer = identityFixture();
  const peers = new Map(ids.map((id) => [id, `peer-${id}`]));
  const queued: Array<() => Promise<void>> = [];
  const consumed: string[][] = [],
    replies: string[][] = [];
  let tick!: () => void;
  await mountLiveReceipts({
    ...createIdentity({ evidence: () => undefined, hostRecords: journal.facts, clock: Date.now }),
    journal,
    source: {
      install() {},
      evidence: () => undefined,
      delivery: () => undefined,
      recovery: {
        platform: "slack",
        installation: receipt.installation,
        async locate(id) {
          const peer = peers.get(id);
          if (!peer) throw Error("Unexpected reminder destination");
          return {
            peer,
            async reply(text) {
              replies.push([id, text]);
            },
          };
        },
      },
    },
    installRegisteredTick(fn) {
      tick = fn;
    },
    queue(fn) {
      queued.push(fn);
    },
    async consume(input, run) {
      consumed.push([run.conversationId, input.text]);
      return `finished ${run.conversationId}`;
    },
  });
  for (const [id, peer] of peers) {
    const actual = issuer.interaction({
      office: { platform: "slack", conversationId: id },
      installation: receipt.installation,
      user: peer,
      peer,
      occurrence: id,
    });
    const parent = journal.start({
      ...receipt,
      occurrenceId: id,
      privateOfficeId: id,
      privatePeerId: peer,
      ownerUserId: peer,
      encodedCause: issuer.identity.persistenceFor(issuer.identity.attestDM(actual)).encodeCause(),
    })!;
    expect(
      scheduleFor(parent, { text: `check ${id}`, at: new Date(0).toISOString() }),
    ).toBeDefined();
    expect(parent.settle()).toBe(true);
  }
  const ws = createWorkspace({ root: join(root, "workspace"), stateDir: root });
  const a = ws.office({ platform: "slack", conversationId: "dm-a" });
  const dir = join(a.stateDir, "events"),
    mode = statSync(dir).mode & 0o7777;
  const files = a.eventFiles(),
    [name] = files.list();
  const proof = files.read(name!);
  const bFiles = ws.office({ platform: "slack", conversationId: "dm-b" }).eventFiles();
  const [bName] = bFiles.list();
  const strict = new EventScheduler(bindScheduleRecovery(ws, read), () => () => {
    throw Error("Unexpected public notice");
  });
  strict.start();
  strict.stop();
  async function finishOne() {
    tick();
    expect(queued).toHaveLength(1);
    await queued.shift()!();
  }
  try {
    if (simulate) {
      deniedDirectory = dir;
      expect(files.read(name!).current()).toBe(true);
    } else {
      chmodSync(dir, 0);
      expect(() => files.read(name!)).toThrow(expect.objectContaining({ code: "EACCES" }));
      expect(proof.current()).toBe(false);
    }
    expect(bFiles.read(bName!).current()).toBe(true);
    expect(() => strict.start()).toThrow(expect.objectContaining({ code: "EACCES" }));
    await finishOne();
    expect(consumed).toEqual([["dm-b", "check dm-b"]]);
    expect(replies).toEqual([["dm-b", "finished dm-b"]]);
    tick();
    expect(queued).toHaveLength(0);
  } finally {
    deniedDirectory = undefined;
    if (!simulate) chmodSync(dir, mode);
    strict.stop();
  }
  expect(proof.current()).toBe(true);
  await finishOne();
  expect(consumed).toEqual([
    ["dm-b", "check dm-b"],
    ["dm-a", "check dm-a"],
  ]);
  expect(replies).toEqual([
    ["dm-b", "finished dm-b"],
    ["dm-a", "finished dm-a"],
  ]);
  tick();
  expect(queued).toHaveLength(0);
});

test("replacing a registered schedule file after queue admission cannot start personal work", () => {
  const journal = boot(),
    parent = journal.start(receipt)!;
  expect(
    scheduleFor(parent, { text: "private reminder", at: new Date(0).toISOString() }),
  ).toBeDefined();
  parent.settle();
  const [fire] = journal.acceptDueFires();
  expect(fire).toBeDefined();
  const workspace = createWorkspace({ root: join(root, "workspace"), stateDir: root });
  const dir = join(
    workspace.office({ platform: "slack", conversationId: "dm-a" }).stateDir,
    "events",
  );
  const names = readdirSync(dir).filter((n) => n.endsWith(".json"));
  expect(names).toHaveLength(1);
  const file = join(dir, names[0]!);
  const content = readFileSync(file);
  renameSync(file, file + ".old");
  writeFileSync(file, content);
  expect(fire!.start()).toBeUndefined();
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
      expect(await other.read(bounds)).toEqual([
        expect.objectContaining({
          text: "B",
          threadTs: "thread-a",
          date: expect.any(String),
          isMessagingBot: true,
        }),
      ]);
    });
    expect(await chat.read(bounds)).toEqual([
      expect.objectContaining({
        text: "A",
        threadTs: "thread-a",
        date: expect.any(String),
        isMessagingBot: true,
      }),
    ]);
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

test.each(["settlement", "epoch"] as const)(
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
    else {
      journal.close();
      expect(boot().recover()).toHaveLength(1);
    }
    expect(identity.isPersonal(restoreCause())).toBe(false);
  },
);

test.each(["job", "schedule"] as const)(
  "queued %s runs once with the registered DM input and reply",
  async (kind) => {
    const initial = boot(),
      issuer = identityFixture();
    const actual = issuer.interaction({
      office: { platform: "slack", conversationId: receipt.privateOfficeId },
      installation: receipt.installation,
      user: receipt.ownerUserId,
      peer: receipt.privatePeerId,
      occurrence: receipt.occurrenceId,
    });
    const parent = initial.start({
      ...receipt,
      encodedCause: issuer.identity.persistenceFor(issuer.identity.attestDM(actual)).encodeCause(),
    })!;
    const cmd = "check inventory";
    const job = kind === "job" ? parent.registerJob(cmd) : undefined;
    if (!job) scheduleFor(parent, { text: cmd, at: new Date(0).toISOString() });
    parent.settle();
    job?.complete({ status: "exited", exitCode: 0 });
    initial.close();
    const journal = boot(),
      identity = createIdentity({
        evidence: () => undefined,
        hostRecords: journal.facts,
        clock: Date.now,
      });
    let tick!: () => void;
    const queued: Array<() => Promise<void>> = [];
    const consumed: string[] = [];
    const replies: string[] = [];
    await mountLiveReceipts({
      ...identity,
      journal,
      source: {
        install() {},
        evidence: () => undefined,
        delivery: () => undefined,
        recovery: {
          platform: receipt.platform,
          installation: receipt.installation,
          async locate(office, thread, occurrence) {
            expect([office, thread, occurrence]).toEqual([
              receipt.privateOfficeId,
              receipt.replyThreadId,
              receipt.occurrenceId,
            ]);
            return {
              peer: receipt.privatePeerId,
              async reply(text) {
                replies.push(text);
              },
            };
          },
        },
      },
      installRegisteredTick(fn) {
        tick = fn;
      },
      queue: (fn) => queued.push(fn),
      consume: async (input, run) => {
        expect(run.recovered).toBe(false);
        expect(run.owner.user).toBe(receipt.privatePeerId);
        consumed.push(input.text);
        return "finished";
      },
    });
    tick();
    tick();
    expect(queued).toHaveLength(1);
    await Reflect.apply(queued[0]!, undefined, [{ office: "other" }]);
    expect(consumed).toEqual([]);
    await Promise.all([queued[0]!(), queued[0]!()]);
    expect(consumed).toHaveLength(1);
    expect(consumed[0]).toContain(cmd);
    expect(replies).toEqual(["finished"]);
  },
);

const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

test.each(["lookup", "ack", "file", "work"])(
  "a held %s does not block startup, ticks or another DM",
  async (held) => {
    const first = boot();
    const sibling = {
      ...receipt,
      privateOfficeId: "dm-b",
      privatePeerId: "peer-b",
      ownerUserId: "peer-b",
      occurrenceId: "b",
    };
    const issuer = identityFixture();
    const start = (target: typeof sibling, occurrenceId = target.occurrenceId) => {
      const actual = issuer.interaction({
        office: { platform: "slack", conversationId: target.privateOfficeId },
        installation: target.installation,
        user: target.ownerUserId,
        peer: target.privatePeerId,
        occurrence: occurrenceId,
      });
      return first.start({
        ...target,
        occurrenceId,
        encodedCause: issuer.identity
          .persistenceFor(issuer.identity.attestDM(actual))
          .encodeCause(),
      })!;
    };
    const a = start(sibling);
    if (held === "file")
      await expect(a.attachBytes(Buffer.from("fixture"), "a.txt", undefined, 1)).rejects.toThrow(
        /pending/,
      );
    if (held !== "work") a.settle("a1");
    if (held !== "file") {
      const second = start(sibling, "a2");
      if (held !== "work") second.settle("a2");
    }
    const b = start(receipt);
    scheduleFor(b, { text: "reminder", at: new Date(0).toISOString() });
    if (held === "file")
      await expect(b.attachBytes(Buffer.from("fixture"), "b.txt", undefined, 1)).rejects.toThrow(
        /pending/,
      );
    b.settle("b");
    first.close();
    const journal = boot();
    const release = barrier();
    const sent: string[] = [];
    const tasks: Promise<void>[] = [];
    let tick: (() => void) | undefined,
      ready = false,
      entered = false;
    const wait = async () => {
      entered = true;
      await release.promise;
    };
    const recovery = {
      platform: receipt.platform,
      installation: receipt.installation,
      async locate(office: string, _thread: string | null, occurrence: string) {
        if (held === "lookup" && occurrence === sibling.occurrenceId) await wait();
        return {
          peer: office === receipt.privateOfficeId ? receipt.privatePeerId : sibling.privatePeerId,
          async reply(text: string) {
            if (held === "ack" && text === "a1") await wait();
            sent.push(text);
          },
        };
      },
      locateFile: async () => async (_bytes: Uint8Array, name: string) => {
        if (name === "a.txt") await wait();
        sent.push(name);
      },
    };
    const consumed: string[] = [];
    const mounting = mountLiveReceipts({
      ...createIdentity({ evidence: () => undefined, hostRecords: journal.facts, clock: Date.now }),
      journal,
      source: { install() {}, evidence: () => undefined, delivery: () => undefined, recovery },
      queue: (fn) => tasks.push(fn()),
      installRegisteredTick: (fn) => {
        tick = fn;
      },
      consume: async (input, run) => {
        if (run.conversationId === receipt.privateOfficeId) {
          expect(input.text).toContain("reminder");
          return "b2";
        }
        consumed.push(run.occurrence);
        if (run.occurrence === sibling.occurrenceId) await wait();
        return run.occurrence === sibling.occurrenceId ? "a1" : "a2";
      },
    }).then(() => {
      ready = true;
    });
    try {
      await nextTurn();
      expect(entered).toBe(true);
      expect(ready).toBe(true);
      expect(tick).toBeDefined();
      tick?.();
      tick?.();
      const outbox = journal.connectOutbox(recovery);
      let scanFinished = false;
      tasks.push(
        outbox.retry().then(() => {
          scanFinished = true;
        }),
      );
      await nextTurn();
      expect(scanFinished).toBe(true);
      if (held === "work") expect(consumed).toEqual([sibling.occurrenceId]);
      expect(sent.filter((t) => t.startsWith("b"))).toEqual(
        held === "file" ? ["b", "b.txt", "b2"] : ["b", "b2"],
      );
      expect(sent.filter((t) => t.startsWith("a"))).toEqual(held === "file" ? ["a1"] : []);
    } finally {
      release.resolve();
      await mounting;
      await Promise.all(tasks);
      await nextTurn();
    }
    expect(sent.filter((t) => t.startsWith("a"))).toEqual(
      held === "file" ? ["a1", "a.txt"] : ["a1", "a2"],
    );
  },
);

test("a late continuation receipt neither accesses the closed journal nor replaces the unknown part", async () => {
  const journal = boot(undefined, (_platform, text) => [text, "second"]);
  journal.start(receipt)!.settle("first");
  const entered = barrier(),
    release = barrier();
  const sent: string[] = [];
  const route = {
    platform: receipt.platform,
    installation: receipt.installation,
    locate: async () => ({
      peer: receipt.privatePeerId,
      async reply(text: string, confirm?: (ref: { channel: string; message: string }) => void) {
        sent.push(text);
        entered.resolve();
        await release.promise;
        confirm?.({ channel: receipt.privateOfficeId, message: "ack" });
      },
    }),
  };
  const retry = journal.connectOutbox(route).retry();
  await entered.promise;
  journal.close();
  const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
  try {
    release.resolve();
    await retry;
    expect(prepare).not.toHaveBeenCalled();
  } finally {
    prepare.mockRestore();
  }
  await boot().connectOutbox(route).retry();
  expect(sent).toEqual(["first"]);
  const db = new DatabaseSync(path(), { readOnly: true });
  try {
    expect(
      db.prepare("SELECT intent,message FROM private_reply_parts ORDER BY part").all(),
    ).toEqual([
      { intent: 1, message: null },
      { intent: 0, message: null },
    ]);
  } finally {
    db.close();
  }
});

test.each(["human", "schedule", "shutdown"])(
  "a new %s preview waits for an earlier delivery in the same DM",
  async (kind) => {
    const first = boot();
    const issuer = identityFixture();
    const facts = {
      office: { platform: "slack", conversationId: receipt.privateOfficeId },
      installation: receipt.installation,
      user: receipt.ownerUserId,
      peer: receipt.privatePeerId,
      occurrence: receipt.occurrenceId,
      origin: "own_message",
      kind: "direct",
    } as const;
    const parent = issuer.interaction(facts);
    const work = first.start({
      ...receipt,
      encodedCause: issuer.identity.persistenceFor(issuer.identity.attestDM(parent)).encodeCause(),
    })!;
    if (kind === "schedule") scheduleFor(work, { text: "reminder", at: new Date(0).toISOString() });
    work.settle("old");
    first.close();
    const journal = boot(undefined, (_platform, text) => [text]);
    const release = barrier(),
      entered = barrier(),
      sent: string[] = [],
      tasks: Promise<void>[] = [];
    const evidence = () => ({ ...facts, occurrence: "fresh" });
    const fresh = issuer.interaction(evidence());
    let receive!: (actual: typeof fresh) => Promise<void>, tick!: () => void;
    const reply = async (
      text: string,
      confirm?: (ref: { channel: string; message: string }) => void,
    ) => {
      if (text === "old") {
        entered.resolve();
        await release.promise;
      }
      sent.push(text);
      confirm?.({ channel: receipt.privateOfficeId, message: text });
    };
    const recovery = {
      platform: receipt.platform,
      installation: receipt.installation,
      locate: async () => ({
        peer: receipt.privatePeerId,
        reply,
        editPreview: async (message: string, text: string) => {
          sent.push(message + ":" + text);
        },
      }),
    };
    await mountLiveReceipts({
      ...createIdentity({ evidence, hostRecords: journal.facts, clock: Date.now }),
      journal,
      source: {
        evidence,
        install(fn) {
          receive = fn;
        },
        delivery: () => ({
          text: "fresh",
          thread: receipt.replyThreadId,
          materialize: async () => [],
          reply,
        }),
        recovery,
      },
      queue: (fn) => tasks.push(fn()),
      installRegisteredTick: (fn) => {
        tick = fn;
      },
      consume: async (_input, run) => {
        await run.progress?.("preview");
        return "final";
      },
    });
    await entered.promise;
    try {
      if (kind === "schedule") tick();
      else await receive(fresh);
      await nextTurn();
      expect([...sent]).toEqual([]);
      if (kind === "shutdown") journal.close();
    } finally {
      release.resolve();
      await Promise.all(tasks);
    }
    expect(sent).toEqual(kind === "shutdown" ? ["old"] : ["old", "preview", "preview:final"]);
  },
);

test.each(["recover", "close"])(
  "consecutive busy outbox scans use one retry timer until %s",
  async (outcome) => {
    const first = boot();
    first.start(receipt)!.settle("pending");
    first.close();
    const journal = boot();
    const sent: string[] = [];
    const recovery = {
      platform: receipt.platform,
      installation: receipt.installation,
      locate: async () => ({
        peer: receipt.privatePeerId,
        reply: async (
          text: string,
          confirm?: (ref: { channel: string; message: string }) => void,
        ) => {
          sent.push(text);
          confirm?.({ channel: receipt.privateOfficeId, message: "ack" });
        },
      }),
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let scans = 0;
    const real = DatabaseSync.prototype.prepare;
    const prepare = vi
      .spyOn(DatabaseSync.prototype, "prepare")
      .mockImplementation(function (this: DatabaseSync, sql) {
        if (sql.startsWith("SELECT id FROM replies WHERE platform=") && ++scans <= 2)
          throw Object.assign(Error("synthetic busy"), { code: "SQLITE_BUSY" });
        return real.call(this, sql);
      });
    try {
      await mountLiveReceipts({
        ...createIdentity({
          evidence: () => undefined,
          hostRecords: journal.facts,
          clock: Date.now,
        }),
        journal,
        source: { install() {}, evidence: () => undefined, delivery: () => undefined, recovery },
        queue: (fn) => void fn(),
        consume: async () => {
          throw Error("unexpected work");
        },
      });
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(30000);
      expect([scans, sent.length, vi.getTimerCount()]).toEqual([2, 0, 1]);
      if (outcome === "close") journal.close();
      prepare.mockClear();
      await vi.advanceTimersByTimeAsync(65000);
      expect(vi.getTimerCount()).toBe(0);
      if (outcome === "close") expect(prepare).not.toHaveBeenCalled();
      expect(scans).toBe(outcome === "close" ? 2 : 3);
      expect(sent).toEqual(outcome === "close" ? [] : ["pending"]);
    } finally {
      prepare.mockRestore();
      vi.useRealTimers();
    }
    const db = new DatabaseSync(path(), { readOnly: true });
    try {
      expect(db.prepare("SELECT count(*) AS n FROM replies").get()?.n).toBe(
        outcome === "close" ? 1 : 0,
      );
    } finally {
      db.close();
    }
  },
);

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

test.each([
  "after rejection",
  "after staged rejection",
  "during download",
  "during download with redelivery",
  "ordinary text",
])("reopen %s never runs the incomplete DM", async (phase) => {
  const started = barrier();
  const download = barrier();
  const issuer = identityFixture();
  const facts = {
    office: { platform: "slack", conversationId: receipt.privateOfficeId },
    installation: receipt.installation,
    user: receipt.ownerUserId,
    peer: receipt.privatePeerId,
    occurrence: receipt.occurrenceId,
    origin: "own_message",
    kind: "direct",
  } as const;
  const broken = issuer.interaction(facts);
  const fresh = issuer.interaction({ ...facts, occurrence: "fresh" });
  const evidence = (actual: typeof broken) =>
    actual === broken ? facts : { ...facts, occurrence: "fresh" };
  const consume = vi.fn(async () => "finished");
  const reply = vi.fn(async (_text: string) => {});
  let peer: string = facts.peer;
  const locate = vi.fn(async () => ({ peer, reply }));
  let receive!: (actual: typeof broken) => Promise<void>;
  const queue: Array<() => Promise<void>> = [];
  async function mount(
    journal: ReturnType<typeof boot>,
    installation: string = receipt.installation,
  ) {
    await mountLiveReceipts({
      ...createIdentity({ evidence, hostRecords: journal.facts, clock: Date.now }),
      journal,
      source: {
        evidence,
        install: (fn) => {
          receive = fn;
        },
        delivery: (actual) => ({
          text: "read",
          thread: receipt.replyThreadId,
          reply,
          hasAttachments:
            actual === fresh || (phase !== "after rejection" && phase !== "ordinary text"),
          materialize: async () => {
            if (actual === fresh)
              return [{ name: "new.txt", workspaceFile: "attachments/new.txt" }];
            started.resolve();
            if (phase.endsWith("rejection")) return undefined;
            await download.promise;
            return [];
          },
        }),
        recovery: { platform: receipt.platform, installation, locate },
      },
      queue: (fn) => queue.push(fn),
      consume,
    });
    await nextTurn();
  }
  const initial = boot();
  await mount(
    !phase.endsWith("rejection")
      ? initial
      : {
          ...initial,
          connectOutbox(native) {
            const outbox = initial.connectOutbox(native);
            return {
              ...outbox,
              async send(...args) {
                initial.close();
                return outbox.send(...args);
              },
            };
          },
        },
  );
  const inFlight = receive(broken);
  await started.promise;
  if (phase.endsWith("rejection")) await inFlight;
  else initial.close();
  const reopened = boot();
  try {
    await mount(reopened, "foreign");
    expect(locate).not.toHaveBeenCalled();
    peer = "foreign";
    await mount(reopened);
    expect(locate).toHaveBeenCalledTimes(phase === "ordinary text" ? 0 : 1);
    expect(reply).not.toHaveBeenCalled();
    peer = facts.peer;
    locate.mockClear();
    await mount(reopened);
    if (phase.endsWith("rejection") || phase.endsWith("with redelivery")) {
      download.resolve();
      await receive(broken);
    }
  } finally {
    download.resolve();
    await inFlight;
  }
  expect(consume).not.toHaveBeenCalled();
  expect(queue).toHaveLength(0);
  expect(locate.mock.calls).toEqual(
    phase === "ordinary text" ? [] : [["dm-a", "thread-a", "event-a"]],
  );
  expect(reply.mock.calls.map(([text]) => text)).toEqual(
    phase === "ordinary text"
      ? []
      : [
          "I didn't start work on one message with attachments. Some files may already be in the workspace. Other messages are handled separately.",
        ],
  );
  await receive(fresh);
  expect(queue).toHaveLength(1);
  await queue[0]!();
  expect(consume).toHaveBeenCalledExactlyOnceWith(
    { text: "read", attachments: [{ name: "new.txt", workspaceFile: "attachments/new.txt" }] },
    expect.objectContaining({ occurrence: "fresh" }),
  );
  expect(reply).toHaveBeenLastCalledWith("finished", expect.any(Function), expect.any(Function));
});

test.each(
  ["peer-a", "reassigned", "offline"].flatMap((peer) =>
    [false, true].map((file) => ({ peer, file })),
  ),
)(
  "restart after a claimed personal write: only the original peer $peer can receive reconciliation (file=$file)",
  async ({ peer, file }) => {
    const initial = boot(),
      issuer = identityFixture();
    const actual = issuer.interaction({
      office: { platform: "slack", conversationId: receipt.privateOfficeId },
      installation: receipt.installation,
      user: receipt.ownerUserId,
      peer: receipt.privatePeerId,
      occurrence: receipt.occurrenceId,
    });
    const work = initial.start(
      {
        ...receipt,
        encodedCause: issuer.identity
          .persistenceFor(issuer.identity.attestDM(actual))
          .encodeCause(),
      },
      {
        text: "submitted",
        attachments: file ? [{ name: "input.csv" }] : [],
      },
    )!;
    expect(work.claimMutation(1, "dispatch")).toBe("claimed");
    initial.close();
    const journal = boot(),
      reply = vi.fn(async (_text: string) => {}),
      consume = vi.fn(async () => "misleading answer");
    const recovery = {
      platform: receipt.platform,
      installation: receipt.installation,
      locate: async (office: string, thread: string | null, occurrence: string) => {
        expect([office, thread, occurrence]).toEqual(["dm-a", "thread-a", "event-a"]);
        return available ? { peer: available, reply } : undefined;
      },
    };
    let available: string | undefined;
    const recovered: Promise<void>[] = [];
    await mountLiveReceipts({
      ...createIdentity({ evidence: () => undefined, hostRecords: journal.facts, clock: Date.now }),
      journal,
      source: {
        install() {},
        evidence: () => undefined,
        delivery: () => undefined,
        recovery,
      },
      queue: (fn) => recovered.push(fn()),
      consume,
    });
    await Promise.all(recovered);
    expect(reply).not.toHaveBeenCalled();
    available = peer === "offline" ? undefined : peer;
    const outbox = journal.connectOutbox(recovery);
    await outbox.retry();
    await outbox.retry();
    expect(consume).not.toHaveBeenCalled();
    expect(reply.mock.calls.map(([text]) => text)).toEqual(
      peer === "peer-a"
        ? [
            "I couldn't confirm the outcome. Don't repeat the action yet. Look here for a completion notice or result, and check the affected service. If you're still unsure, ask an operator.",
          ]
        : [],
    );
    journal.close();
    const returned = boot().connectOutbox({
      platform: "slack",
      installation: receipt.installation,
      locate: async () => ({ peer: "peer-a", reply }),
    });
    await returned.retry();
    await returned.retry();
    expect(reply).toHaveBeenCalledExactlyOnceWith(
      "I couldn't confirm the outcome. Don't repeat the action yet. Look here for a completion notice or result, and check the affected service. If you're still unsure, ask an operator.",
      expect.any(Function),
      expect.any(Function),
    );
  },
);

test.each(["slack", "telegram"])(
  "%s keeps an uncertain recovery notice across timer, live reentry and restart",
  async (platform) => {
    const first = boot();
    const parent = first.start({ ...receipt, platform })!;
    parent.registerJob("private command");
    parent.settle();
    first.close();
    const journal = boot();
    const db = new DatabaseSync(path(), { readOnly: true });
    const warn = vi.spyOn(log, "logWarning").mockImplementation(() => {});
    const reply = vi.fn(async () => {
      throw Error("private failure");
    });
    const locate = vi.fn(async () => ({ peer: receipt.privatePeerId, reply }));
    const route = { platform, installation: receipt.installation, locate };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const id = String(db.prepare("SELECT id FROM replies").get()!.id);
      const outbox = journal.connectOutbox(route);
      await outbox.retry();
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        "Private delivery unconfirmed; automatic resend suppressed.",
      );
      await vi.advanceTimersByTimeAsync(60000);
      await journal.connectOutbox(undefined).send(id, reply);
      journal.close();
      warn.mockClear();
      const reopened = boot().connectOutbox(route);
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        "Private delivery unconfirmed; automatic resend suppressed.",
      );
      await reopened.retry();
      await reopened.send(id, reply);
      await reopened.send(id);
      expect(reply).toHaveBeenCalledOnce();
      expect(locate).toHaveBeenCalledOnce();
      expect(
        db.prepare("SELECT id FROM replies JOIN legacy_notice_attempts USING(id)").all(),
      ).toEqual([{ id }]);
      expect(db.prepare("SELECT count(*) AS n FROM turns").get()?.n).toBe(1);
    } finally {
      db.close();
      warn.mockRestore();
      vi.useRealTimers();
    }
  },
);

test.each([
  "missing",
  "wrong channel",
  "blank",
  "duplicate",
  "conflicting",
  "throw after confirm",
  "refusal after confirm",
  "refusal before confirm",
  "double refusal",
  "throw after refusal",
  "late refusal",
  "late",
  "rollback",
])(
  "%s ACK keeps the original reply and unbound fork without another submission",
  async (reason) => {
    const journal = boot(async () => ({ instance: "parent", conversation: 1, entryId: "s:7" }));
    const parent = journal.start(receipt)!;
    parent.attachEngine("parent", 1);
    await parent.captureAnswer();
    parent.settle("answer");
    const db = new DatabaseSync(path());
    try {
      if (reason === "rollback")
        db.exec(
          "CREATE TRIGGER interrupt BEFORE DELETE ON legacy_notice_attempts BEGIN SELECT RAISE(ABORT,'interrupted acknowledgement'); END",
        );
      const id = parent.replyId;
      let attempts = 0;
      await journal.connectOutbox(undefined).send(id, async (_text, confirm, refuse) => {
        attempts++;
        if (reason === "missing") return;
        if (reason === "late") journal.close();
        if (reason === "late refusal") {
          journal.close();
          refuse?.();
          return;
        }
        if (reason === "double refusal") {
          refuse?.();
          refuse?.();
          return;
        }
        if (reason === "throw after refusal") {
          refuse?.();
          throw Error("lost");
        }
        if (reason === "refusal before confirm") refuse?.();
        const ref = {
          channel: reason === "wrong channel" ? "other" : receipt.privateOfficeId,
          message: reason === "blank" ? " " : "ack",
        };
        confirm?.(ref);
        if (reason === "refusal after confirm") refuse?.();
        if (reason === "duplicate") confirm?.(ref);
        if (reason === "conflicting") confirm?.({ ...ref, message: "other" });
        if (reason === "throw after confirm") throw Error("lost");
      });
      journal.close();
      await boot()
        .connectOutbox(undefined)
        .send(id, async () => {
          attempts++;
        });
      expect(attempts).toBe(1);
      expect(
        db
          .prepare(
            "SELECT r.id,f.message FROM replies r JOIN legacy_notice_attempts a ON a.id=r.id JOIN reply_forks f ON f.outbox=r.id",
          )
          .all(),
      ).toEqual([{ id, message: null }]);
    } finally {
      db.close();
    }
  },
);

test("a failed lookup retries the original DM before any attempt and commits one valid receipt", async () => {
  const journal = boot(async () => ({ instance: "parent", conversation: 1, entryId: "s:7" }));
  const parent = journal.start(receipt)!;
  parent.attachEngine("parent", 1);
  await parent.captureAnswer();
  parent.settle("answer");
  const db = new DatabaseSync(path(), { readOnly: true });
  let lookups = 0;
  const posted: string[] = [];
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const outbox = journal.connectOutbox({
      platform: receipt.platform,
      installation: receipt.installation,
      async locate() {
        if (++lookups === 1) throw Error("unavailable");
        return {
          peer: receipt.privatePeerId,
          async reply(text, confirm) {
            posted.push(text);
            expect(db.prepare("SELECT id FROM legacy_notice_attempts").get()?.id).toBe(
              parent.replyId,
            );
            confirm?.({ channel: receipt.privateOfficeId, message: "ack" });
          },
        };
      },
    });
    await outbox.retry();
    expect(db.prepare("SELECT id FROM legacy_notice_attempts").all()).toEqual([]);
    await vi.advanceTimersByTimeAsync(60000);
    await outbox.retry();
    expect(posted).toEqual(["answer"]);
    expect(db.prepare("SELECT message FROM reply_forks").get()?.message).toBe("ack");
    expect(
      db.prepare("SELECT id FROM replies UNION ALL SELECT id FROM legacy_notice_attempts").all(),
    ).toEqual([]);
  } finally {
    db.close();
    vi.useRealTimers();
  }
});

test.each(["no confirmation", "wrong channel", "failed send", "unmatched engine"] as const)(
  "%s cannot publish a transcript fork",
  async (reason) => {
    const journal = boot(async () => ({
      instance: reason === "unmatched engine" ? "sibling" : "parent",
      conversation: 1,
      entryId: "s:7",
    }));
    const parent = journal.start(receipt)!;
    parent.attachEngine("parent", 1);
    await parent.captureAnswer();
    parent.settle("answer");
    await journal.connectOutbox(undefined).send(parent.replyId, async (_, confirm) => {
      if (reason !== "no confirmation")
        confirm?.({
          channel: reason === "wrong channel" ? "other" : receipt.privateOfficeId,
          message: "reply",
        });
      if (reason === "failed send") throw new Error("network");
    });
    expect(
      journal.start({ ...receipt, occurrenceId: "child", replyThreadId: "reply" })!.forkPoint(),
    ).toBeUndefined();
  },
);

test("a fork point is available only for the confirmed reply in the admitted office, never from chat coordinates", async () => {
  let instance = "other";
  const first = boot(async () => ({ instance, conversation: 1, entryId: "parent-session:7" }));
  const parent = first.start({ ...receipt, replyThreadId: null })!;
  parent.attachEngine("parent-instance", 1);
  await parent.captureAnswer();
  instance = "parent-instance";
  await parent.captureAnswer();
  parent.settle("answer");
  const child = (office: string, replyTo: string) =>
    first.start({
      ...receipt,
      privateOfficeId: office,
      occurrenceId: crypto.randomUUID(),
      replyThreadId: replyTo,
    })!;
  expect(child(receipt.privateOfficeId, "sent").forkPoint()).toBeUndefined();
  await first.connectOutbox(undefined).send(parent.replyId, async (_text, confirm) => {
    confirm?.({ channel: receipt.privateOfficeId, message: "sent" });
  });
  expect(child("other-dm", "sent").forkPoint()).toBeUndefined();
  expect(child(receipt.privateOfficeId, "chat-log-only").forkPoint()).toBeUndefined();
  const admitted = child(receipt.privateOfficeId, "sent");
  expect(admitted.forkPoint()).toEqual({
    parentInstance: "parent-instance",
    entryId: "parent-session:7",
  });
  expect(Reflect.apply(admitted.forkPoint, undefined, ["sent"])).toBeUndefined();
  admitted.settle();
  expect(admitted.forkPoint()).toBeUndefined();
  first.close();
  const next = boot();
  expect(
    next.start({ ...receipt, occurrenceId: "after-restart", replyThreadId: "sent" })!.forkPoint(),
  ).toEqual({ parentInstance: "parent-instance", entryId: "parent-session:7" });
});

test("unobserved channel jobs restart as nonpersonal notices without creating a DM turn", () => {
  const original = boot();
  const target = {
    address: { platform: "slack" as const, conversationId: "C-channel" },
    thread: "12",
    sessionKey: "C-channel:12",
    occurrence: "job:fixture",
    fireId: "fixture",
    kind: "job-completed" as const,
  };
  expect(original.registerPublicJob("launch", target, "check")).toBe(true);
  expect(original.registerPublicJob("launch", target, "substitute")).toBe(false);
  original.close();
  const restarted = boot();
  expect(restarted.finishPublicJob("launch", "late exit")).toBe(false);
  expect(restarted.acceptCompletedJobs()).toEqual([]);
  expect(restarted.recover()).toEqual([]);
  expect(restarted.pendingNotices("slack")).toEqual([
    {
      facts: target,
      notice: { kind: "job-completed", text: "Job check: Interrupted; outcome unknown" },
    },
  ]);
});

test("a confirmed preview without final text does not rule out a separately delivered result", () => {
  const journal = boot();
  const work = journal.start(receipt)!;
  expect(work.previewTarget()).toBeNull();
  work.confirmPreview("preview");
  expect(work.settle()).toBe(true);
  journal.close();

  const db = new DatabaseSync(path(), { readOnly: true });
  try {
    expect(db.prepare("SELECT text FROM replies WHERE id=?").get(work.replyId)?.text).toBe(
      "Before repeating this request, check this conversation for replies or files and verify whether any requested actions took effect.",
    );
  } finally {
    db.close();
  }
});

test("a restarted daemon reports an unobserved job as unknown without creating personal work", async () => {
  const original = boot();
  const parent = original.start(receipt)!;
  const job = parent.registerJob("check inventory")!;
  parent.settle();
  original.close();
  const restarted = boot();
  expect(job.complete({ status: "exited", exitCode: 0 })).toBe(false);
  expect(restarted.acceptCompletedJobs()).toEqual([]);
  const messages: string[] = [];
  await restarted
    .connectOutbox({
      platform: receipt.platform,
      installation: receipt.installation,
      async locate(office, thread) {
        expect([office, thread]).toEqual([receipt.privateOfficeId, receipt.replyThreadId]);
        return {
          peer: receipt.privatePeerId,
          reply: async (text) => {
            messages.push(text);
          },
        };
      },
    })
    .retry();
  expect(messages).toEqual(["Background job: Interrupted; outcome unknown"]);
});

test("pending recovery notices never quote old commands or labels, even after secrets rotate", async () => {
  const first = boot();
  const parent = first.start(receipt)!;
  scheduleFor(parent, { text: "private label", at: new Date(0).toISOString() });
  parent.registerJob("private command");
  parent.settle();
  expect(first.acceptDueFires()).toHaveLength(1);
  first.close();
  const offline = boot();
  await offline
    .connectOutbox({
      platform: receipt.platform,
      installation: receipt.installation,
      locate: async () => undefined,
    })
    .retry();
  offline.close();
  const link = "https://example.com/admin?token=mikan_link_" + "a".repeat(64);
  const db = new DatabaseSync(path());
  try {
    expect(db.prepare("SELECT text FROM replies ORDER BY rowid").all()).toEqual([
      { text: "Background job: Interrupted; outcome unknown" },
      { text: "Scheduled task (1970-01-01T00:00:00.000Z): Missed after restart; did not start" },
    ]);
    db.prepare("UPDATE replies SET text=?").run("rotated-secret " + link);
    const insert = db.prepare(
      "INSERT INTO replies SELECT ?,platform,installation,office,peer,thread,occurrence,? FROM replies LIMIT 1",
    );
    insert.run(
      "offline:old:1",
      "Missed 3 runs of private label while offline; next run at 2026-01-01T00:04:00.000Z",
    );
    insert.run("offline:old:2", "unverified private label 999");
    insert.run("offline:old:3", "Missed 8 runs of label while offline; next run at " + link);
    insert.run(JSON.stringify(["missing", "2026-01-01T00:01:00.000Z"]), "private label " + link);
    insert.run("ordinary", link);
  } finally {
    db.close();
  }
  const sent: string[] = [];
  const restored = boot();
  const outbox = restored.connectOutbox({
    platform: receipt.platform,
    installation: receipt.installation,
    locate: async () => ({
      peer: receipt.privatePeerId,
      reply: async (text) => {
        sent.push(text);
      },
    }),
  });
  await outbox.retry();
  await outbox.retry();
  expect(sent).toEqual([
    "Background job: Interrupted; outcome unknown",
    "Scheduled task (1970-01-01T00:00:00.000Z): Missed after restart; did not start",
    "Missed 3 runs while offline; next run at 2026-01-01T00:04:00.000Z",
    "Scheduled runs were missed while offline.",
    "Scheduled runs were missed while offline.",
    "Scheduled task: outcome unknown after restart.",
    link,
  ]);
});

test("a job completion uses its registered parent after foreground exit and cannot substitute another DM", () => {
  const journal = boot();
  const parent = journal.start(receipt)!;
  const job = parent.registerJob("check inventory")!;
  parent.settle();
  const other = journal.start({
    ...receipt,
    privateOfficeId: "other",
    privatePeerId: "two",
    ownerUserId: "two",
  })!;
  expect(Reflect.apply(job.complete, undefined, [{ status: "exited", exitCode: 0 }, other])).toBe(
    false,
  );
  expect(journal.acceptCompletedJobs()).toEqual([]);
  expect(job.complete({ status: "exited", exitCode: 0 })).toBe(true);
  expect(
    Reflect.apply(journal.acceptCompletedJobs, undefined, [
      { platform: receipt.platform, installation: "another installation" },
    ]),
  ).toEqual([]);
  const [child] = journal.acceptCompletedJobs();
  expect(child?.anchor.privateOfficeId).toBe(receipt.privateOfficeId);
  expect(child?.anchor.ownerUserId).toBe(receipt.ownerUserId);
  expect(child?.anchor.workId).not.toBe(parent.anchor.workId);
  expect(job.complete({ status: "exited", exitCode: 0 })).toBe(false);
  expect(journal.acceptCompletedJobs()).toEqual([]);
});

test("offline periodic ticks yield one original-DM notice, no catch-up work, and one future fire", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date("2026-01-01T00:00:30Z"));
    const first = boot();
    const work = first.start(receipt)!;
    expect(
      scheduleFor(work, { text: " check  stock ", cron: "* * * * *", timezone: "UTC" }),
    ).toBeDefined();
    work.settle();
    first.close();
    vi.setSystemTime(new Date("2026-01-01T00:03:00Z"));
    const restarted = boot();
    expect(restarted.acceptDueFires()).toEqual([]);
    expect(restarted.recover()).toEqual([]);
    restarted.close();
    const again = boot();
    const notices: string[] = [];
    await again
      .connectOutbox({
        platform: receipt.platform,
        installation: receipt.installation,
        async locate(office, thread, occurrence) {
          expect([office, thread, occurrence]).toEqual([
            receipt.privateOfficeId,
            receipt.replyThreadId,
            receipt.occurrenceId,
          ]);
          return {
            peer: receipt.privatePeerId,
            reply: async (text) => {
              notices.push(text);
            },
          };
        },
      })
      .retry();
    expect(notices).toEqual(["Missed 3 runs while offline; next run at 2026-01-01T00:04:00.000Z"]);
    vi.setSystemTime(new Date("2026-01-01T00:04:00Z"));
    const fires = again.acceptDueFires();
    expect(fires).toHaveLength(1);
    expect(fires[0]!.start()?.registeredInput()?.text).toBe(" check  stock ");
    expect(again.acceptDueFires()).toEqual([]);
    vi.setSystemTime(new Date("2026-01-01T00:05:00Z"));
    expect(again.acceptDueFires()).toHaveLength(1);
  } finally {
    vi.useRealTimers();
  }
});

test.each(["queued", "started", "settled"] as const)(
  "restart reports the persisted %s schedule fire only in its original DM",
  async (phase) => {
    const due = new Date(Date.now() - 1000).toISOString();
    const first = boot();
    const work = first.start(receipt)!;
    const registration = scheduleFor(work, {
      text: "  check  \n inventory " + "x".repeat(70),
      at: due,
    });
    expect(registration?.label).toBe("check inventory " + "x".repeat(44));
    work.settle();
    expect(
      Reflect.apply(first.acceptDueFires, undefined, [
        { platform: receipt.platform, installation: "another installation" },
      ]),
    ).toEqual([]);
    const [fire] = first.acceptDueFires();
    expect(fire).toBeDefined();
    if (phase !== "queued") {
      const turn = fire!.start();
      expect(turn).toBeDefined();
      if (phase === "settled") expect(turn!.settle()).toBe(true);
    }
    first.close();
    const next = boot();
    expect(next.acceptDueFires()).toEqual([]);
    expect(next.recover()).toEqual([]);
    const delivered: string[] = [];
    await next
      .connectOutbox({
        platform: receipt.platform,
        installation: receipt.installation,
        async locate(office, thread) {
          expect([office, thread]).toEqual([receipt.privateOfficeId, receipt.replyThreadId]);
          return {
            peer: receipt.privatePeerId,
            reply: async (text) => {
              delivered.push(text);
            },
          };
        },
      })
      .retry();
    if (phase === "settled") expect(delivered).toEqual([]);
    else {
      expect(delivered).toHaveLength(1);
      expect(delivered[0]).not.toContain(registration!.label);
      expect(delivered[0]).toContain(due);
      expect(delivered[0]).toContain(
        phase === "queued" ? "Missed after restart; did not start" : "Interrupted; outcome unknown",
      );
    }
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
  expect(claim!.claimMutation(0, "late")).toBe("refused");
  expect(original.settle()).toBe(false);
  expect(claim!.settle()).toBe(false);
  expect(again!.settle()).toBe(true);
  expect(again!.claimMutation(0, "late")).toBe("refused");
  third.close();
  const last = boot();
  expect(last.recover()).toEqual([]);
  expect(last.start(receipt)).toBeUndefined();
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

test("a fresh step cannot bypass an uncertain effect inherited from another process", () => {
  const first = boot();
  const original = first.start(receipt)!;
  expect(original.claimMutation(1, "original")).toBe("claimed");
  first.close();
  const [recovered] = boot().recover();
  expect(recovered!.claimMutation(2, "rephrased")).toBe("unknown");
  expect(recovered!.acknowledge(1, "original")).toBe(false);
  expect(recovered!.hasUnconfirmedDispatch()).toBe(true);
});

test("crash after external commit but before acknowledgement never resends", () => {
  const first = boot();
  const original = first.start(receipt)!;
  const provider = vi.fn();
  const digest = "digest-a";
  expect(original.claimMutation(0, digest)).toBe("claimed");
  provider();
  first.close();
  const [continuation] = boot().recover();
  expect(continuation!.claimMutation(0, digest)).toBe("unknown");
  expect(original.acknowledge(0, digest)).toBe(false);
  expect(provider).toHaveBeenCalledTimes(1);
});

test.each(["none", "before", "during"])(
  "an interrupted Pi request remains recoverable (viewer timing relative to interruption check: %s)",
  async (view) => {
    const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
    const { MikanModels } = await import("../harness/models.js");
    const office = createWorkspace({ root: join(root, "workspace"), stateDir: root }).office({
      platform: receipt.platform,
      conversationId: receipt.privateOfficeId,
    });
    office.ensure();
    const key = `${receipt.privateOfficeId}:${receipt.replyThreadId}`;
    const first = boot();
    const original = first.start(receipt)!;
    const requestId = original.anchor.workId;
    const store = await SessionStore.open(office, key);
    try {
      const { models } = MikanModels.create({ modelsJsonPath: join(root, "models.json") });
      const { harness, conversation } = await store.bindHarness({ models });
      await harness.commit(async (tx) => {
        await conversation.admit(tx, { type: "input", content: "pending", requestId });
      }, BACKGROUND_CONTEXT);
      const engine = await original.withOffice((scope) =>
        SessionStore.engineRegistration(scope.sessionStorage(), key, requestId),
      );
      expect(engine).toBeDefined();
      expect(original.attachEngine(engine!.instance, engine!.conversation)).toBe(true);
    } finally {
      await store.close();
    }
    first.close();
    const restarted = boot();
    const [claim] = restarted.recover();
    expect(claim!.anchor).toEqual(original.anchor);
    await claim!.withOffice(async (scope) => {
      const storage = scope.sessionStorage();
      async function inspect() {
        const issued = { office, sessionKey: key };
        const viewer = SessionStore.connectVerifiedViewers(() => issued)({});
        expect(await viewer.inspect()).toBeDefined();
      }
      if (view === "before") await inspect();
      await SessionStore.whileCheckingInterruption(storage, async () => {
        if (view === "during") await inspect();
        const engine = await SessionStore.engineRegistration(storage, key, requestId);
        expect(engine).toBeDefined();
        expect(claim!.engineMatches(engine!.instance, engine!.conversation)).toBe(true);
      });
    });
    expect(claim!.settle()).toBe(true);
    expect(restarted.recover()).toEqual([]);
  },
);

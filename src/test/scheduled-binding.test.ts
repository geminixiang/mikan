import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { MessagingQueueMap } from "../adapters/shared.js";
import { OfficeEventStore } from "../events/index.js";
import { EventScheduler } from "../events/scheduler.js";
import { bindScheduleRecovery } from "../office/index.js";
import { publicOfficeSnapshots } from "../office/public-snapshots.js";
import { readOfficeSchedules } from "../office/registered-file.js";
import { createConversationRuntime } from "../runtime/conversation-runtime.js";
import { noticeTransportRegistry } from "../runtime/registered-notice.js";
import { startTurnJournal } from "../runtime/turn-journal.js";
import type { ConnectNotices } from "../runtime/types.js";
import { installSessionStorage } from "../sessions/session-store.js";
import { runtimeServices } from "./runtime-services.js";
import { createWorkspace } from "./workspace-fixture.js";

const cases = (["slack", "tg-dm", "tg-group"] as const).flatMap((route) =>
  (["file", "pending"] as const).flatMap((source) =>
    (["switch", "json", "io", "absent"] as const).map((fault) => ({ route, source, fault })),
  ),
);

test.each(cases)("scheduled $route $source: $fault", async ({ route, source, fault }) => {
  const dir = mkdtempSync(join(tmpdir(), "scheduled-binding-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const paths = { root: join(dir, "workspace"), stateDir: join(dir, "state") };
  const platform = route === "slack" ? "slack" : "telegram";
  const kind = route === "tg-dm" ? "direct" : "shared";
  const addr = (i: number) =>
    ({
      platform,
      conversationId:
        route === "slack" ? `C${i}` : String((kind === "direct" ? 1 : -1) * (100 + i)),
    }) as const;
  const c1 = addr(1),
    c2 = addr(2),
    task = "fixture-only C1 instruction",
    marker = "private-binding-diagnostic";
  const runs: string[][] = [],
    posts: string[][] = [];
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  onTestFinished(() => log.mockRestore());
  function boot(id: string, badRead = false) {
    const ws = createWorkspace(paths),
      snap = publicOfficeSnapshots(ws, installSessionStorage);
    const journal = startTurnJournal(join(dir, "journal.sqlite"), snap.officeRecords);
    const ports = noticeTransportRegistry(journal, snap.officeRecords, (office, installation) => {
      if (badRead && fault === "io" && office.conversationId === c1.conversationId)
        throw Object.assign(new Error(marker, { cause: Error(task) }), { code: "EACCES" });
      return snap.conflictsWithScheduledInstallation(office, installation);
    });
    const queues = new MessagingQueueMap(platform);
    ports.install(
      platform,
      queues.noticeTarget({
        platform,
        installation: () => id,
        kind: () => kind,
        closed: () => false,
        post: async (channel, text) => {
          posts.push([id, channel, text]);
        },
      }),
    );
    let connect!: ConnectNotices;
    const runtime = createConversationRuntime({
      ...runtimeServices(ws.stateDir),
      models: { find: () => undefined },
      notices: {
        connect: ports.connect,
        install: (fn) => {
          connect = fn;
        },
      },
      runnerFactory: async () => ({
        dispose: async () => {},
        compact: async () => {
          throw Error("unused");
        },
        syncChatHistory: async () => {},
        run: async (msg, responder) => {
          const body = msg.text.includes(task)
            ? task
            : msg.text.includes("C2 independent")
              ? "C2 independent"
              : "unexpected";
          runs.push([id, msg.address.conversationId, body]);
          await responder.respond("answer");
          return { stopReason: "stop" };
        },
      }),
    });
    const scheduler = new EventScheduler(bindScheduleRecovery(ws, readOfficeSchedules), connect);
    return {
      ws,
      scheduler,
      rows: () => journal.pendingNotices(platform),
      ready: () => ports.ready(platform, connect),
      bind(office: typeof c1) {
        const facts =
          kind === "direct"
            ? {
                office,
                kind,
                occurrence: "1",
                user: office.conversationId,
                peer: office.conversationId,
                origin: "own_message",
                installation: id,
              }
            : {
                platform,
                kind: "shared" as const,
                conversation: office.conversationId,
                nativeId: "1",
                installation: id,
              };
        expect(snap.nativeIngress(() => facts)({})).toBe(facts);
      },
      async close() {
        scheduler.stop();
        await queues.close();
        await runtime.shutdown();
        journal.close();
      },
    };
  }
  type Host = ReturnType<typeof boot>;
  async function create(host: Host, address: typeof c1, text: string) {
    const office = host.ws.office(address);
    office.ensure();
    const store = new OfficeEventStore(office.eventFiles());
    await store.create("due.json", {
      type: "one-shot",
      ...address,
      at: "2020-01-01T00:00:00Z",
      text,
    });
    return store;
  }
  function file(host: Host) {
    const files = host.ws.office(c1).eventFiles();
    if (!files.list().includes("due.json")) return null;
    const f = files.read("due.json");
    return [f.identity, f.content, f.registeredTime];
  }
  const a = boot("1010");
  try {
    if (fault !== "absent") a.bind(c1);
    const store = await create(a, c1, task);
    if (source === "pending") {
      a.scheduler.start();
      await store.delete("due.json");
    }
  } finally {
    await a.close();
  }
  const b = boot("2020", true),
    old = file(b),
    rows = b.rows();
  expect(old !== null).toBe(source === "file");
  expect(rows).toHaveLength(source === "pending" ? 1 : 0);
  const path = join(paths.stateDir, "office-installations", b.ws.office(c1).key);
  let good = "";
  try {
    if (fault === "json") {
      good = readFileSync(path, "utf8");
      writeFileSync(path, `!${marker}`);
    }
    b.bind(c2);
    await create(b, c2, "C2 independent");
    if (source === "file") await b.ready();
    b.scheduler.start();
    if (source === "pending") {
      expect(b.rows().map((r) => r.facts.address.conversationId)).toEqual([
        c1.conversationId,
        c2.conversationId,
      ]);
      await b.ready();
    }
    await new Promise<void>((r) => setImmediate(r));
  } finally {
    await b.close();
    if (good) writeFileSync(path, good);
  }
  const blocked = fault !== "absent";
  expect(runs.filter((r) => r[1] === c1.conversationId)).toEqual(
    blocked ? [] : [["2020", c1.conversationId, task]],
  );
  expect(posts.filter((r) => r[1] === c1.conversationId)).toEqual(
    blocked ? [] : [["2020", c1.conversationId, "answer"]],
  );
  expect(runs.filter((r) => r[1] === c2.conversationId)).toEqual([
    ["2020", c2.conversationId, "C2 independent"],
  ]);
  expect(posts.filter((r) => r[1] === c2.conversationId)).toEqual([
    ["2020", c2.conversationId, "answer"],
  ]);
  const logs = log.mock.calls.flat().map(String);
  const warnings = logs.filter((l) => l.includes("Scheduled event installation check unavailable"));
  expect(
    warnings.map((line) =>
      line
        .slice(line.indexOf("Scheduled event installation check unavailable"))
        .replace(/\u001b\[[0-9;]*m/g, ""),
    ),
  ).toEqual(
    fault === "io" || fault === "json" ? ["Scheduled event installation check unavailable"] : [],
  );
  expect(logs.join("\n")).not.toContain(marker);
  expect(logs.join("\n")).not.toContain(task);
  const back = boot("1010");
  try {
    expect(file(back)).toEqual(blocked ? old : null);
    expect(back.rows()).toEqual(blocked ? rows : []);
    back.scheduler.start();
    await back.ready();
    await new Promise<void>((r) => setImmediate(r));
    expect(file(back)).toBeNull();
    expect(back.rows()).toEqual([]);
  } finally {
    await back.close();
  }
  const last = boot("1010");
  try {
    last.scheduler.start();
    await last.ready();
  } finally {
    await last.close();
  }
  expect(runs).toHaveLength(2);
  expect(posts).toHaveLength(2);
  expect(runs).toContainEqual([blocked ? "1010" : "2020", c1.conversationId, task]);
  expect(posts).toContainEqual([blocked ? "1010" : "2020", c1.conversationId, "answer"]);
});

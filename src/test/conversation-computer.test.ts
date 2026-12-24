import { spawnSync, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, chmodSync, writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, expect, vi, onTestFinished } from "vitest";
import { createOfficeAddress, officeKey } from "../office/index.js";
import { appendOfficeLog, readOfficeLog } from "../office/log.js";
import { storedOfficeRecords, connectOfficeRecords } from "../office/scope.js";
import { installSessionStorage } from "../sessions/session-store.js";
import { startTurnJournal } from "../runtime/turn-journal.js";
import { ActorExecutionResolver } from "../sandbox/workspace-launch.js";
import { DockerContainerManager } from "../sandbox/provisioner.js";
import { createWorkspace } from "./workspace-fixture.js";
import { TEST_CONTEXT } from "./tool-api.js";

function fixture() {
  const root = mkdtempSync(join(homedir(), ".mikan-conversation-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const workspace = createWorkspace({ root: join(root, "work"), stateDir: join(root, "state") });
  const enter = storedOfficeRecords(
    workspace.stateDir,
    installSessionStorage,
    workspace,
  )((record: { office: ReturnType<typeof createOfficeAddress>; sessionKey: string }) => ({
    ...record,
    kind: "direct",
  }));
  const id = "D" + randomUUID();
  const office = createOfficeAddress("slack", id);
  return { root, workspace, enter, id, office };
}
test("one computer per conversation, threads reuse it but other platforms do not", async () => {
  const { enter, id, office } = fixture();
  const manager = new DockerContainerManager("fixture", { engine: "fixture" });
  const provision = vi.spyOn(manager, "provision").mockImplementation(async (key) => key);
  const resolver = new ActorExecutionResolver(manager);
  async function select(sessionKey: string, address = office) {
    return enter({ office: address, sessionKey }, async (scope) => {
      const projection = scope.workspaceProjection();
      const session = resolver.session(address, manager);
      try {
        await session.resolveForRun(projection);
        const key = provision.mock.calls.at(-1)![0];
        expect(await resolver.prepare({ address, projection })).toBe(key);
        return key;
      } finally {
        session.endRun();
      }
    });
  }
  const main = await select(id);
  const thread = await select(id + ":100.1");
  expect(main).toBe(officeKey(office));
  expect(thread).toBe(main);
  expect(await select(id + ":100.1")).toBe(thread);
  expect(
    new Set([
      main,
      thread,
      await select(id + ":100.2"),
      await select(id, createOfficeAddress("discord", id)),
    ]).size,
  ).toBe(2);
});
test("active preview links block startup without rewriting or unbinding the old data", () => {
  const { root } = fixture();
  const path = join(root, "journal");
  const db = new DatabaseSync(path);
  chmodSync(path, 0o600);
  try {
    db.exec(
      `CREATE TABLE IF NOT EXISTS personal_accounts(id TEXT PRIMARY KEY,computer TEXT,owner TEXT);INSERT INTO personal_accounts VALUES('b','computer','a');CREATE TABLE IF NOT EXISTS personal_endpoints(endpoint TEXT PRIMARY KEY,account TEXT NOT NULL,binding TEXT UNIQUE NOT NULL);INSERT INTO personal_endpoints VALUES('a','b','c');`,
    );
  } finally {
    db.close();
  }
  expect(() => {
    const j = startTurnJournal(path, connectOfficeRecords);
    j.close();
  }).toThrow(/unlink/i);
  const inspect = new DatabaseSync(path);
  try {
    expect(inspect.prepare("SELECT count(*) AS n FROM personal_endpoints").get()?.n).toBe(1);
  } finally {
    inspect.close();
  }
});
const image = "mikan-sandbox:local-arm64";
test.skipIf(spawnSync("docker", ["image", "inspect", image], { stdio: "ignore" }).status !== 0)(
  "a thread shares the running parent container and its writable layer",
  async () => {
    const { enter, office, id, workspace } = fixture();
    const officeFiles = workspace.office(office);
    appendOfficeLog(officeFiles, { text: "host-only message" });
    writeFileSync(workspace.memoryPath, "shared");
    mkdirSync(workspace.skillsDir);
    writeFileSync(join(workspace.skillsDir, "check"), "global");
    const manager = new DockerContainerManager(image, {
      engine: "docker",
      workspaceRoot: workspace.root,
    });
    const resolver = new ActorExecutionResolver(manager);
    const keys = new Set<string>();
    const run = async (sessionKey: string, value: string) =>
      enter({ office, sessionKey }, async (scope) => {
        const projection = scope.workspaceProjection();
        const key = await resolver.prepare({ address: office, projection });
        keys.add(key);
        const session = resolver.session(office, manager);
        try {
          await session.resolveForRun(projection);
          const env = session.env()!;
          let out = "";
          const r = await env.exec(
            `set -e
            test "$PWD" = /workspace
            test ! -e log.jsonl && test ! -e /workspace/${key} || exit 2
            test "$(cat /shared/MEMORY.md)" = shared
            test "$(cat /shared/skills/check)" = global
            if (echo changed >/shared/MEMORY.md) 2>/dev/null; then exit 3; fi
            if (echo changed >/shared/skills/check) 2>/dev/null; then exit 4; fi
            mkdir -p skills
            printf local >skills/check
            printf local >MEMORY.md
            test -f /tmp/stamp || printf %s ${value} >/tmp/stamp
            cat /tmp/stamp`,
            { timeout: 8, onOutput: (t) => (out += t) },
            TEST_CONTEXT,
          );
          if (!r.ok) throw r.error;
          expect(r.value.exitCode).toBe(0);
          expect(out.trim()).toBe(value);
          return execFileSync(
            "docker",
            ["inspect", "--format", "{{.Id}}", DockerContainerManager.containerName(key)],
            { encoding: "utf8" },
          ).trim();
        } finally {
          session.endRun();
        }
      });
    try {
      const a = randomUUID();
      const first = await run(id, a);
      expect(await run(id + ":42", a)).toBe(first);
      expect(await run(id, a)).toBe(first);
      expect(keys.size).toBe(1);
      expect(readFileSync(officeFiles.memoryPath, "utf8")).toBe("local");
      expect(readFileSync(join(officeFiles.skillsDir, "check"), "utf8")).toBe("local");
      expect(readFileSync(workspace.memoryPath, "utf8")).toBe("shared");
      expect(readFileSync(join(workspace.skillsDir, "check"), "utf8")).toBe("global");
      expect(readOfficeLog(officeFiles).map((row) => row.text)).toEqual(["host-only message"]);
    } finally {
      for (const k of keys) await manager.remove(k);
    }
  },
  40000,
);

test("retired preview work is never resumed or delivered into a conversation office", async () => {
  const { root } = fixture();
  const path = join(root, "old.sqlite");
  const before = startTurnJournal(path, connectOfficeRecords);
  const receipt = {
    platform: "slack",
    installation: "acme",
    privateOfficeId: "D1",
    ownerUserId: "u1",
    privatePeerId: "u1",
    replyThreadId: null,
    occurrenceId: "old",
    encodedCause: "test",
  };
  before.start(receipt)!.settle("private result");
  const queued = before.start({ ...receipt, occurrenceId: "pending" })!;
  expect(queued.registerJob("old task")).toBeDefined();
  before.close();
  const db = new DatabaseSync(path);
  try {
    db.exec(
      `UPDATE receipts SET original=json_set(original,'$.computerLink','retired'); UPDATE turns SET anchor=json_set(anchor,'$.computerLink','retired');`,
    );
  } finally {
    db.close();
  }
  const after = startTurnJournal(path, connectOfficeRecords);
  try {
    expect(after.recover()).toEqual([]);
    const reply = vi.fn(async () => {});
    await after
      .connectOutbox({
        platform: "slack",
        installation: "acme",
        locate: async () => ({ peer: "u1", reply }),
      })
      .retry();
    expect(reply).not.toHaveBeenCalled();
    expect(after.start({ ...receipt, occurrenceId: "fresh" })?.sessionKey).toBe("D1");
  } finally {
    after.close();
  }
});

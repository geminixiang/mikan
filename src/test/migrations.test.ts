import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  formatPendingMigrations,
  MIGRATIONS,
  pendingMigrations,
  readAppliedMigrations,
  recordAllMigrations,
  runMigrations,
} from "../migrations/index.js";
import { officeEventsDir } from "../events/index.js";
import { repairOfficeLogs } from "../migrations/office-log-repair.js";
import type { Migration, MigrationContext } from "../migrations/types.js";
import { workspaceEventsMigration } from "../migrations/workspace-events.js";
import {
  createOfficeAddress,
  createWorkspace,
  listRegisteredOffices,
  officeKey,
  OfficeRegistry,
} from "../office/index.js";
import { SessionStore } from "../sessions/session-store.js";
import { slackConversationAutoReplyMode } from "../settings/index.js";
import type { PlatformName } from "../office/types.js";

let root: string;
let workspaceRoot: string;
let stateDir: string;
let piAgentDir: string;
let dockerCalls: string[][];
let containers: string[];

const DM = "D0123456789";
const CHANNEL = "C0123456789";
const dmKey = officeKey(createOfficeAddress("slack", DM));
const channelKey = officeKey(createOfficeAddress("slack", CHANNEL));

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mikan-migrations-"));
  workspaceRoot = join(root, "workspace");
  stateDir = join(root, "state");
  piAgentDir = join(root, "pi-agent");
  mkdirSync(workspaceRoot, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  dockerCalls = [];
  containers = [];
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function context(overrides: Partial<MigrationContext> = {}): MigrationContext {
  return {
    workspaceRoot,
    stateDir,
    dryRun: false,
    owners: new Map(),
    enabledPlatforms: ["slack"],
    piAgentDir,
    modelsPath: join(stateDir, "models.json"),
    docker: async (args) => {
      dockerCalls.push([...args]);
      return args[0] === "ps" ? `${containers.join("\n")}\n` : "";
    },
    report: () => {},
    ...overrides,
  };
}

function write(path: string, content: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
}

test("the event move publishes a private record before any later migration runs", async () => {
  const source = join(workspaceRoot, "events", "reminder.json");
  const payload = { type: "immediate", platform: "slack", conversationId: CHANNEL, text: "check" };
  write(source, JSON.stringify(payload));
  chmodSync(source, 0o644);

  await workspaceEventsMigration.run(context());

  const office = createWorkspace({ root: workspaceRoot, stateDir }).office(
    createOfficeAddress("slack", CHANNEL),
  );
  const target = join(officeEventsDir(office), "reminder.json");
  expect(lstatSync(target).mode & 0o777).toBe(0o600);
  expect(JSON.parse(readFileSync(target, "utf8"))).toEqual(payload);
  expect(existsSync(source)).toBe(false);
});

function writeV3Session(officeDir: string, text: string): string {
  const name = "2026-06-01T00-00-00-000Z_11111111.jsonl";
  const header = {
    type: "session",
    version: 3,
    id: "11111111-2222-3333-4444-555555555555",
    timestamp: "2026-06-01T00:00:00.000Z",
    cwd: "/workspace",
  };
  const message = {
    type: "message",
    id: "a1",
    parentId: null,
    timestamp: "2026-06-01T00:00:01.000Z",
    message: { role: "user", content: [{ type: "text", text }], timestamp: 1 },
  };
  write(
    join(officeDir, "sessions", name),
    `${JSON.stringify(header)}\n${JSON.stringify(message)}\n`,
  );
  write(join(officeDir, "sessions", "current"), name);
  return name;
}

function writeRelease053State(): void {
  const dm = join(workspaceRoot, DM);
  write(join(dm, "log.jsonl"), "{}\n");
  writeV3Session(dm, "remember oranges");
  write(join(dm, "settings.json"), '{"llm":{"model":"m"}}\n');
  write(join(workspaceRoot, CHANNEL, "log.jsonl"), "{}\n");
  write(join(workspaceRoot, CHANNEL, "last_prompt.jsonl"), '{"systemPrompt":"..."}\n');
  write(join(workspaceRoot, CHANNEL, "auto-reply.disabled"), "only about oranges");
  write(join(workspaceRoot, CHANNEL, "scratch", "notes.txt"), "keep\n");
  write(join(workspaceRoot, "MEMORY.md"), "memory\n");
  mkdirSync(join(workspaceRoot, "skills"));
  write(
    join(workspaceRoot, "events", "one-shot-1.json"),
    JSON.stringify({
      platform: "slack",
      conversationId: DM,
      conversationKind: "direct",
      userId: "U0123456789",
      text: "check",
      type: "one-shot",
      at: "2026-10-06T09:00:00+08:00",
    }),
  );
  write(join(stateDir, "vaults", DM.toLowerCase(), "env"), "TOKEN=x\n");
  write(join(piAgentDir, "models.json"), '{"providers":{}}\n');
  containers = [`mikan-sandbox-${DM.toLowerCase()}`, `mikan-sandbox-${dmKey}`, "unrelated"];
}

describe("office log repair", () => {
  const repair = MIGRATIONS.filter((step) => step.id === "0014-office-log-repair");
  function fixture() {
    const office = createWorkspace({ root: workspaceRoot, stateDir }).office(
      createOfficeAddress("slack", CHANNEL),
    );
    office.ensure();
    return office;
  }
  test("repairs only unambiguous messages and keeps a byte-for-byte private backup", async () => {
    const office = fixture();
    const bot = { user: "bot", isBot: true, ts: "1", attachments: [] };
    const human = { user: "U0123456789", ts: "2", text: "one", threadTs: "2", taskRoot: true };
    const json = JSON.stringify;
    const rows = [
      json({ ...bot, text: "orange", date: "first" }),
      json({ ...bot, text: " juice", date: "second" }),
      json(human),
      json({ ...bot, ts: "3", text: "a" }),
      json({ ...bot, ts: "3", text: "a" }),
      json({ ...bot, ts: "4", text: "a" }),
      json({ ...bot, ts: "4", text: "ab" }),
      json({ ...bot, ts: "5", text: "one" }),
      json({ ...bot, ts: "5", text: "two", attachments: [{ name: "x", localPath: "x" }] }),
      json(human),
      json({ ...human, text: "different" }),
      "{broken\r",
    ];
    const original = rows.join("\n");
    write(office.logPath, original);
    const mode = lstatSync(office.logPath).mode;
    const reports: string[] = [];
    await runMigrations(context({ dryRun: true, report: (line) => reports.push(line) }), repair);
    expect(readFileSync(office.logPath, "utf8")).toBe(original);
    expect(reports.join("\n")).toContain("12 -> 10 lines");
    expect(reports.join("\n")).toContain("3 ambiguous groups");
    await runMigrations(context(), repair);
    const after = readFileSync(office.logPath, "utf8").split("\n");
    expect(after).toHaveLength(10);
    expect(after.pop()).toBe("{broken\r");
    const parsed = after.map((line) => JSON.parse(line));
    expect(parsed.map((row) => row.text)).toEqual([
      "orange juice",
      "one",
      "a",
      "a",
      "a",
      "ab",
      "one",
      "two",
      "different",
    ]);
    expect(parsed[0]).toEqual({
      user: "bot",
      isMessagingBot: true,
      ts: "1",
      attachments: [],
      text: "orange juice",
      date: "first",
    });
    expect(parsed[1]).toEqual({ user: human.user, ts: "2", text: "one" });
    expect(parsed[7].attachments).toHaveLength(1);
    const backup = join(office.stateDir, "0014-office-log-repair.bak");
    expect(readFileSync(backup, "utf8")).toBe(original);
    expect(lstatSync(backup).mode & 0o777).toBe(0o600);
    expect(lstatSync(office.logPath).mode).toBe(mode);
    const inode = lstatSync(office.logPath).ino;
    await repair[0]!.run(context());
    expect(lstatSync(office.logPath).ino).toBe(inode);
  });
  test("requires the directory owner and a stopped sandbox before replacing a log", async () => {
    const office = fixture();
    const source = '{"isBot":true}\n';
    write(office.logPath, source);
    await expect(repairOfficeLogs(context(), lstatSync(office.dir).uid + 1)).rejects.toThrow(
      "directory owner",
    );
    containers = [`mikan-sandbox-${office.key}`];
    await expect(repairOfficeLogs(context())).rejects.toThrow("Stop the office sandbox");
    expect(readFileSync(office.logPath, "utf8")).toBe(source);
    expect(existsSync(join(office.stateDir, "0014-office-log-repair.bak"))).toBe(false);
  });
  test("reports symlinks without reading or changing their targets", async () => {
    const office = fixture();
    const target = join(root, "outside");
    write(target, "original");
    symlinkSync(target, office.logPath);
    const reports: string[] = [];
    await runMigrations(context({ report: (line) => reports.push(line) }), repair);
    expect(reports.join("\n")).toContain("symlink");
    expect(lstatSync(office.logPath).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, "utf8")).toBe("original");
  });
});

describe("migrating a 0.5.3 state directory", () => {
  test("moves every legacy file to its current home and records each migration", async () => {
    writeRelease053State();

    const ran = await runMigrations(context());

    expect(ran).toEqual(MIGRATIONS.map((migration) => migration.id));
    expect(
      listRegisteredOffices(stateDir)
        .map((office) => officeKey(office))
        .toSorted(),
    ).toEqual([channelKey, dmKey].toSorted());
    expect(existsSync(join(workspaceRoot, DM))).toBe(false);
    expect(readFileSync(join(stateDir, "vaults", dmKey, "env"), "utf-8")).toBe("TOKEN=x\n");
    expect(existsSync(join(workspaceRoot, dmKey, "settings.json"))).toBe(false);
    expect(readFileSync(join(stateDir, "conversations", dmKey, "settings.json"), "utf-8")).toBe(
      '{"llm":{"model":"m"}}\n',
    );
    expect(readdirSync(join(stateDir, "conversations", dmKey, "events"))).toEqual([
      "one-shot-1.json",
    ]);
    expect(existsSync(join(workspaceRoot, "events"))).toBe(false);
    expect(dockerCalls).toContainEqual(["rm", "-f", `mikan-sandbox-${DM.toLowerCase()}`]);
    expect(dockerCalls.filter((call) => call[0] === "rm")).toHaveLength(1);
    expect(readFileSync(join(stateDir, "models.json"), "utf-8")).toBe('{"providers":{}}\n');
    expect(readAppliedMigrations(stateDir).map((entry) => entry.id)).toEqual(ran);
  });

  test("removes the files only 0.5.3 wrote into an office and keeps the rest", async () => {
    writeRelease053State();

    await runMigrations(context());

    const channel = join(workspaceRoot, channelKey);
    expect(readdirSync(channel).toSorted()).toEqual(["log.jsonl", "scratch"]);
    expect(readFileSync(join(channel, "scratch", "notes.txt"), "utf-8")).toBe("keep\n");
  });

  test("imports the session into the office storage and keeps the original under the state dir", async () => {
    writeRelease053State();
    const name = readFileSync(join(workspaceRoot, DM, "sessions", "current"), "utf-8").trim();
    const original = readFileSync(join(workspaceRoot, DM, "sessions", name), "utf-8");

    await runMigrations(context());

    expect(existsSync(join(workspaceRoot, dmKey, "sessions"))).toBe(false);
    const archive = join(stateDir, "conversations", dmKey, "sessions-v3");
    expect(readFileSync(join(archive, name), "utf-8")).toBe(original);
    const office = createWorkspace({ root: workspaceRoot, stateDir }).office(
      createOfficeAddress("slack", DM),
    );
    const built = await (await SessionStore.inspect(office, DM))?.buildSessionContext();
    expect(JSON.stringify(built?.messages)).toContain("remember oranges");
  });

  test("a second run finds nothing pending and changes nothing", async () => {
    writeRelease053State();
    await runMigrations(context());
    dockerCalls = [];

    expect(pendingMigrations(stateDir)).toEqual([]);
    expect(await runMigrations(context())).toEqual([]);
    expect(dockerCalls).toEqual([]);
  });

  test("a dry run reports the changes but writes nothing and records nothing", async () => {
    writeRelease053State();
    const lines: string[] = [];

    await runMigrations(context({ dryRun: true, report: (line) => lines.push(line) }));

    expect(existsSync(join(workspaceRoot, DM, "settings.json"))).toBe(true);
    expect(existsSync(join(stateDir, "vaults", DM.toLowerCase()))).toBe(true);
    expect(dockerCalls.filter((call) => call[0] === "rm")).toEqual([]);
    expect(pendingMigrations(stateDir)).toHaveLength(MIGRATIONS.length);
    expect(lines.join("\n")).toContain(`office ${DM} -> ${dmKey}`);
    expect(lines.join("\n")).toContain(`vault ${DM.toLowerCase()} -> ${dmKey}`);
    expect(existsSync(join(workspaceRoot, CHANNEL, "last_prompt.jsonl"))).toBe(true);
  });
});

describe("migrating a partly upgraded state directory", () => {
  test("a dry run leaves conversation settings of registered offices in place", async () => {
    await runMigrations(context());
    rmSync(join(stateDir, "migrations.json"));
    write(join(workspaceRoot, dmKey, "log.jsonl"), "{}\n");
    write(join(workspaceRoot, dmKey, "settings.json"), "{}\n");
    new OfficeRegistry(stateDir).recordOffice(createOfficeAddress("slack", DM));

    await runMigrations(context({ dryRun: true }));
    expect(existsSync(join(workspaceRoot, dmKey, "settings.json"))).toBe(true);

    await runMigrations(context());
    expect(existsSync(join(workspaceRoot, dmKey, "settings.json"))).toBe(false);
    expect(existsSync(join(stateDir, "conversations", dmKey, "settings.json"))).toBe(true);
  });
});

describe("a record written by a 1.0.0 prerelease", () => {
  test("names retired steps without leaving anything pending", async () => {
    const applied = [
      ...MIGRATIONS.map((migration) => migration.id),
      "0010-dream-checkpoints",
      "0011-private-office-dirs",
    ].map((id) => ({ id, appliedAt: "2026-10-05T00:00:00.000Z" }));
    write(join(stateDir, "migrations.json"), JSON.stringify({ applied }));

    expect(pendingMigrations(stateDir)).toEqual([]);
    expect(await runMigrations(context())).toEqual([]);
  });
});

describe("the list of steps", () => {
  test("numbers ascend without repeats and never reuse the removed 0010 and 0011", () => {
    const numbers = MIGRATIONS.map((migration) => Number(/^(\d{4})-/.exec(migration.id)?.[1]));
    expect(numbers.every(Number.isInteger)).toBe(true);
    expect(numbers).toEqual([...new Set(numbers)].toSorted((left, right) => left - right));
    expect(numbers).not.toContain(10);
    expect(numbers).not.toContain(11);
  });
});

describe("moving auto-reply out of the office directory", () => {
  const channel = () =>
    createWorkspace({ root: workspaceRoot, stateDir }).office(
      createOfficeAddress("slack", CHANNEL),
    );
  const dm = () =>
    createWorkspace({ root: workspaceRoot, stateDir }).office(createOfficeAddress("slack", DM));

  function registerOffices(): void {
    const registry = new OfficeRegistry(stateDir);
    registry.recordOffice(createOfficeAddress("slack", CHANNEL));
    registry.recordOffice(createOfficeAddress("slack", DM));
  }

  test("stores each marker's mode in the conversation settings and removes the markers", async () => {
    registerOffices();
    write(join(channel().dir, "auto-reply"), "");
    write(join(channel().dir, "auto-reply.jev"), "");
    write(join(dm().dir, "auto-reply"), "");
    write(join(stateDir, "conversations", dmKey, "settings.json"), '{"llm":{"model":"m"}}\n');

    await runMigrations(context());

    expect(slackConversationAutoReplyMode(channel())).toBe("jev");
    expect(slackConversationAutoReplyMode(dm())).toBe("on");
    expect(
      JSON.parse(readFileSync(join(stateDir, "conversations", dmKey, "settings.json"), "utf-8")),
    ).toEqual({ llm: { model: "m" }, slack: { autoReply: "on" } });
    expect(readdirSync(channel().dir)).toEqual([]);
    expect(readdirSync(dm().dir)).toEqual([]);
  });

  test("a dry run reports the mode and leaves the markers and the settings alone", async () => {
    registerOffices();
    write(join(channel().dir, "auto-reply"), "");
    const lines: string[] = [];

    await runMigrations(context({ dryRun: true, report: (line) => lines.push(line) }));

    expect(lines.join("\n")).toContain(`auto-reply on: ${join(channel().dir, "auto-reply")}`);
    expect(existsSync(join(channel().dir, "auto-reply"))).toBe(true);
    expect(existsSync(join(stateDir, "conversations", channelKey))).toBe(false);
  });

  test("a marker that is a link turns nothing on and is reported", async () => {
    registerOffices();
    write(join(root, "host-only", "file"), "host\n");
    mkdirSync(channel().dir, { recursive: true });
    symlinkSync(join(root, "host-only", "file"), join(channel().dir, "auto-reply"));
    const lines: string[] = [];

    await runMigrations(context({ report: (line) => lines.push(line) }));

    expect(slackConversationAutoReplyMode(channel())).toBe("off");
    expect(lines.join("\n")).toMatch(/skip.*auto-reply.*not a regular file/);
    expect(readFileSync(join(root, "host-only", "file"), "utf-8")).toBe("host\n");
  });

  test("a second run after the markers are gone keeps the stored mode", async () => {
    registerOffices();
    write(join(channel().dir, "auto-reply"), "");
    await runMigrations(context());
    rmSync(join(stateDir, "migrations.json"));

    await runMigrations(context());

    expect(slackConversationAutoReplyMode(channel())).toBe("on");
  });
});

describe("moving sessions out of the office directory", () => {
  function registerDm(): string {
    new OfficeRegistry(stateDir).recordOffice(createOfficeAddress("slack", DM));
    return join(workspaceRoot, dmKey);
  }

  test("leaves links behind instead of following them", async () => {
    const officeDir = registerDm();
    write(join(root, "host-only", "secret.jsonl"), "host\n");
    write(join(officeDir, "sessions", "current"), "a.jsonl");
    write(join(officeDir, "sessions", "a.jsonl"), "{}\n");
    symlinkSync(join(root, "host-only", "secret.jsonl"), join(officeDir, "sessions", "b.jsonl"));

    await runMigrations(context());

    const target = join(stateDir, "conversations", dmKey, "sessions");
    expect(readdirSync(target).toSorted()).toEqual(["a.jsonl", "current"]);
    expect(existsSync(join(officeDir, "sessions"))).toBe(false);
  });

  test("skips a sessions directory that is itself a link", async () => {
    const officeDir = registerDm();
    mkdirSync(officeDir, { recursive: true });
    write(join(root, "host-only", "current"), "x\n");
    symlinkSync(join(root, "host-only"), join(officeDir, "sessions"));
    const lines: string[] = [];

    await runMigrations(context({ report: (line) => lines.push(line) }));

    expect(existsSync(join(stateDir, "conversations", dmKey, "sessions"))).toBe(false);
    expect(readFileSync(join(root, "host-only", "current"), "utf-8")).toBe("x\n");
    expect(lines.join("\n")).toMatch(/skip.*link/i);
  });

  test("moves legacy per-thread session directories whole without following their links", async () => {
    const officeDir = registerDm();
    write(join(root, "host-only", "secret.jsonl"), "host\n");
    write(join(officeDir, "sessions", "a.jsonl"), "{}\n");
    write(join(officeDir, "sessions", "1700000000.000100", "context.jsonl"), "old\n");
    symlinkSync(
      join(root, "host-only", "secret.jsonl"),
      join(officeDir, "sessions", "1700000000.000100", "link.jsonl"),
    );

    await runMigrations(context());

    const legacy = join(stateDir, "conversations", dmKey, "sessions", "1700000000.000100");
    expect(readFileSync(join(legacy, "context.jsonl"), "utf-8")).toBe("old\n");
    expect(lstatSync(join(legacy, "link.jsonl")).isSymbolicLink()).toBe(true);
    expect(existsSync(join(officeDir, "sessions"))).toBe(false);
    expect(readFileSync(join(root, "host-only", "secret.jsonl"), "utf-8")).toBe("host\n");
  });

  test("a dry run accepts legacy session directories and changes nothing", async () => {
    const officeDir = registerDm();
    write(join(officeDir, "sessions", "1700000000.000100", "context.jsonl"), "old\n");

    await runMigrations(context({ dryRun: true }));

    expect(
      readFileSync(join(officeDir, "sessions", "1700000000.000100", "context.jsonl"), "utf-8"),
    ).toBe("old\n");
    expect(existsSync(join(stateDir, "conversations", dmKey, "sessions"))).toBe(false);
  });

  test("refuses to merge into existing state-dir sessions", async () => {
    const officeDir = registerDm();
    write(join(officeDir, "sessions", "a.jsonl"), "{}\n");
    write(join(stateDir, "conversations", dmKey, "sessions", "b.jsonl"), "{}\n");

    await expect(runMigrations(context())).rejects.toThrow(/merge/);
  });
});

describe("office ownership", () => {
  test("a directory name that fits several enabled platforms needs an explicit owner", async () => {
    write(join(workspaceRoot, "123456", "log.jsonl"), "{}\n");
    const enabledPlatforms: PlatformName[] = ["telegram", "discord"];

    await expect(runMigrations(context({ enabledPlatforms }))).rejects.toThrow(
      /123456[\s\S]*--owner <conversationId>=<platform>/,
    );
    expect(pendingMigrations(stateDir)).toHaveLength(MIGRATIONS.length);

    await runMigrations(context({ enabledPlatforms, owners: new Map([["123456", "discord"]]) }));
    expect(listRegisteredOffices(stateDir).map((office) => office.platform)).toEqual(["discord"]);
  });

  test("a legacy directory whose office directory already exists stops the migration", async () => {
    write(join(workspaceRoot, DM, "log.jsonl"), "{}\n");
    write(join(workspaceRoot, dmKey, "log.jsonl"), "{}\n");

    await expect(runMigrations(context())).rejects.toThrow(/merge/);
    expect(existsSync(join(workspaceRoot, DM))).toBe(true);
  });
});

describe("the migration record", () => {
  test("stops at the failing migration and keeps the earlier ones applied", async () => {
    const order: string[] = [];
    const step = (id: string, fail = false): Migration => ({
      id,
      summary: id,
      async run() {
        order.push(id);
        if (fail) throw new Error(`${id} failed`);
      },
    });
    const migrations = [step("0001-a"), step("0002-b", true), step("0003-c")];

    await expect(runMigrations(context(), migrations)).rejects.toThrow("0002-b failed");

    expect(order).toEqual(["0001-a", "0002-b"]);
    expect(pendingMigrations(stateDir, migrations).map((migration) => migration.id)).toEqual([
      "0002-b",
      "0003-c",
    ]);
  });

  test("recording every migration leaves nothing pending for a new state directory", () => {
    recordAllMigrations(stateDir);

    expect(pendingMigrations(stateDir)).toEqual([]);
  });

  test("the startup message names each pending migration and the exact command", () => {
    const message = formatPendingMigrations({
      pending: MIGRATIONS.slice(0, 1),
      workspaceRoot,
    });

    expect(message).toContain("0001-office-layout");
    expect(message).toContain(`mikan migrate --workspace ${workspaceRoot} --dry-run`);
  });
});

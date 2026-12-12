import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { appendOfficeLog, readOfficeLog } from "../office/log.js";
import { readPlatformChannelKind, recordPlatformChannelKind } from "../office/projection.js";
import { createWorkspace } from "./workspace-fixture.js";

function offices() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "office-storage-")));
  onTestFinished(() => rmSync(base, { recursive: true, force: true }));
  const workspace = createWorkspace({
    root: join(base, "workspace"),
    stateDir: join(base, "state"),
  });
  const victim = workspace.office({ platform: "slack", conversationId: "D1" });
  const attacker = workspace.office({ platform: "slack", conversationId: "D2" });
  appendOfficeLog(victim, { text: "victim" });
  recordPlatformChannelKind(victim, "im");
  attacker.ensure();
  return { base, workspace, victim, attacker };
}

test("a symlinked office directory does not reach another office's log", () => {
  const { victim, attacker } = offices();
  rmSync(attacker.dir, { recursive: true });
  symlinkSync(victim.dir, attacker.dir);
  expect(() => readOfficeLog(attacker)).toThrow();
  expect(() => appendOfficeLog(attacker, { text: "attacker" })).toThrow();
  expect(readOfficeLog(victim).map((entry) => entry.text)).toEqual(["victim"]);
});

test("a replaced workspace root does not retarget the bound log", () => {
  const { base, workspace, victim } = offices();
  renameSync(workspace.root, join(base, "moved"));
  mkdirSync(join(workspace.root, victim.key), { recursive: true, mode: 0o700 });
  writeFileSync(join(victim.logPath), '{"text":"planted"}\n', { mode: 0o600 });
  expect(() => readOfficeLog(victim)).toThrow();
  expect(() => appendOfficeLog(victim, { text: "lost" })).toThrow();
  expect(readFileSync(victim.logPath, "utf8")).toBe('{"text":"planted"}\n');
});

test("an office key with a parent segment is refused", () => {
  const { victim, attacker } = offices();
  const escaped = { ...attacker, key: `../workspace/${victim.key}` } as typeof attacker;
  expect(() => readOfficeLog(escaped)).toThrow();
  expect(() => appendOfficeLog(escaped, { text: "escaped" })).toThrow();
  expect(readOfficeLog(victim).map((entry) => entry.text)).toEqual(["victim"]);
});

test.each(["office directory", "workspace root"])(
  "a %s writable by other users is refused",
  (which) => {
    const { workspace, victim } = offices();
    chmodSync(which === "workspace root" ? workspace.root : victim.dir, 0o777);
    expect(() => readOfficeLog(victim)).toThrow();
    expect(() => appendOfficeLog(victim, { text: "more" })).toThrow();
  },
);

test("a symlinked office state directory does not receive another office's channel kind", () => {
  const { victim, attacker } = offices();
  rmSync(attacker.stateDir, { recursive: true, force: true });
  symlinkSync(victim.stateDir, attacker.stateDir);
  expect(() => recordPlatformChannelKind(attacker, "public_channel")).toThrow();
  expect(readFileSync(join(victim.stateDir, "channel-kind"), "utf8")).toBe("im\n");
  expect(readPlatformChannelKind(attacker)).toBeUndefined();
});

test("a symlinked office registry is not replaced through", () => {
  const { base, workspace } = offices();
  const outside = join(base, "outside.json");
  writeFileSync(outside, "outside", { mode: 0o600 });
  const registry = join(workspace.stateDir, "office-registry.json");
  rmSync(registry);
  symlinkSync(outside, registry);
  expect(() => workspace.office({ platform: "slack", conversationId: "D3" }).ensure()).toThrow();
  expect(readFileSync(outside, "utf8")).toBe("outside");
});

test("an office's storage refuses a sibling office's directory swapped into its place", () => {
  const { base, victim, attacker } = offices();
  appendOfficeLog(attacker, { text: "attacker" });
  recordPlatformChannelKind(attacker, "public_channel");
  renameSync(victim.dir, join(base, "victim-dir"));
  renameSync(attacker.dir, victim.dir);
  expect(() => readOfficeLog(victim)).toThrow();
  expect(() => appendOfficeLog(victim, { text: "misrouted" })).toThrow();
  renameSync(victim.stateDir, join(base, "victim-state"));
  renameSync(attacker.stateDir, victim.stateDir);
  expect(() => recordPlatformChannelKind(victim, "private_channel")).toThrow();
  expect(readFileSync(join(victim.stateDir, "channel-kind"), "utf8")).toBe("public_channel\n");
});

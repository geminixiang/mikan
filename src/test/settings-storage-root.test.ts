import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import {
  createGlobalSettingsFile,
  loadGlobalSettings,
  resolveConversationSettings,
  updateConversationSettings,
} from "../settings/index.js";
import { createWorkspace, settingsStore } from "./workspace-fixture.js";

function offices() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "settings-storage-")));
  onTestFinished(() => rmSync(base, { recursive: true, force: true }));
  const stateDir = join(base, "state");
  const workspace = createWorkspace({ root: join(base, "workspace"), stateDir });
  createGlobalSettingsFile(settingsStore(stateDir));
  const victim = workspace.office({ platform: "slack", conversationId: "C1" });
  const attacker = workspace.office({ platform: "slack", conversationId: "C2" });
  updateConversationSettings(victim, { provider: "victim" });
  return { base, stateDir, victim, attacker };
}

test("a symlinked office state directory cannot rewrite another office's settings", () => {
  const { victim, attacker } = offices();
  rmSync(attacker.stateDir, { recursive: true, force: true });
  symlinkSync(victim.stateDir, attacker.stateDir);
  expect(() => updateConversationSettings(attacker, { provider: "attacker" })).toThrow();
  expect(() => resolveConversationSettings(attacker)).toThrow();
  expect(resolveConversationSettings(victim).provider).toBe("victim");
});

test("a symlinked global settings file is not read", () => {
  const { base, stateDir } = offices();
  const outside = join(base, "outside.json");
  writeFileSync(outside, readFileSync(join(stateDir, "settings.json")), { mode: 0o600 });
  rmSync(join(stateDir, "settings.json"));
  symlinkSync(outside, join(stateDir, "settings.json"));
  expect(() => loadGlobalSettings(settingsStore(stateDir))).toThrow();
});

test("an office key with a parent segment cannot reach another office's settings", () => {
  const { victim, attacker } = offices();
  const escaped = { ...attacker, key: `../conversations/${victim.key}` } as typeof attacker;
  expect(() => updateConversationSettings(escaped, { provider: "attacker" })).toThrow();
  expect(resolveConversationSettings(victim).provider).toBe("victim");
});

test("an office state directory writable by other users is refused", () => {
  const { victim } = offices();
  chmodSync(victim.stateDir, 0o777);
  expect(() => resolveConversationSettings(victim)).toThrow();
  expect(() => updateConversationSettings(victim, { provider: "attacker" })).toThrow();
});

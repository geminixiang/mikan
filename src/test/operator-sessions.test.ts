import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  existsSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test, expect, onTestFinished, vi } from "vitest";
import { operatorOffices } from "../office/operator-view.js";
import { pinOperatorInstallation } from "../env-manifest.js";
import { runOfficeCommand } from "../cli/office.js";
import { SessionStore } from "../sessions/session-store.js";
import { createWorkspace } from "./workspace-fixture.js";
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "operator-sessions-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const workspace = createWorkspace({ root: join(dir, "work"), stateDir: join(dir, "state") });
  const one = workspace.office({ platform: "slack", conversationId: "C1" }),
    other = workspace.office({ platform: "discord", conversationId: "C1" });
  one.ensure();
  other.ensure();
  const view = operatorOffices(workspace.stateDir, pinOperatorInstallation);
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  onTestFinished(() => out.mockRestore());
  const run = (...args: string[]) => runOfficeCommand(["sessions", ...args], view);
  const text = () => out.mock.calls.map(([line]) => line).join("\n");
  return { one, other, run, text, workspace };
}
test("operator reports actual fork lineage while the original writer stays live and unchanged", async () => {
  const { one, other, run, text } = setup();
  const writer = await SessionStore.open(one, "C1");
  try {
    const entry = await writer.appendMessage({
      role: "user",
      content: [{ type: "text", text: "private-sentinel" }],
      timestamp: 1,
    });
    expect(await SessionStore.forkRun(one, "C1:branch", "C1", entry, [])).toBe(true);
    const independent = await SessionStore.open(one, "C1:separate");
    await independent.close();
    const before = () =>
      readdirSync(one.stateDir)
        .toSorted()
        .map((name) => [name, readFileSync(join(one.stateDir, name))]);
    const original = before();
    expect(await run()).toBe(0);
    expect(text()).toContain(one.key);
    expect(text()).toContain(other.key);
    expect(text()).toContain(entry);
    expect(text()).toContain("C1:branch");
    const lines = text()
      .split("\n")
      .filter((line) => line.startsWith("  {"));
    expect(lines).toHaveLength(3);
    expect(lines.find((line) => line.includes('"C1:separate"'))).not.toContain('"parent"');
    expect(lines.find((line) => line.includes('"C1:branch"'))).toContain(
      `"parent":"${writer.getSessionId()}"`,
    );
    expect(text()).not.toContain("private-sentinel");
    expect(before()).toEqual(original);
    expect(existsSync(other.sessionsPath)).toBe(false);
    await writer.appendMessage({
      role: "user",
      content: [{ type: "text", text: "still live" }],
      timestamp: 2,
    });
  } finally {
    await writer.close();
  }
  expect(await SessionStore.sessionEntries(one, "C1")).toHaveLength(2);
});

test("one exact registered office can be inspected without opening its unsafe sibling", async () => {
  const { one, other, run, text, workspace } = setup();
  symlinkSync(one.logPath, other.sessionsPath);
  expect(await run(one.key)).toBe(0);
  expect(text()).not.toContain(other.key);
  await expect(run("../" + one.key)).rejects.toThrow(/unknown office/i);
  expect(await run()).toBe(1);
  expect(text()).toContain(`${other.key}  unavailable`);
  expect(text()).toContain("1 unavailable");
  expect(existsSync(one.logPath)).toBe(false);
  expect(readdirSync(workspace.root)).toContain(one.key);
});

test.each(["-wal", "-journal", ""])(
  "orphaned or malformed session database %s never means zero sessions",
  async (suffix) => {
    const { one, run, text } = setup();
    writeFileSync(one.sessionsPath + suffix, "bad data", { mode: 0o600 });
    expect(await run()).toBe(1);
    expect(text()).toContain(`${one.key}  unavailable`);
    expect(readFileSync(one.sessionsPath + suffix, "utf8")).toBe("bad data");
  },
);

test("foreign session keys are not advertised under a different registered conversation", async () => {
  const { one, run, text } = setup();
  const writer = await SessionStore.open(one, "C2");
  await writer.close();
  expect(await run()).toBe(1);
  expect(text()).toContain("1 unavailable");
  expect(text()).not.toContain("C2");
});

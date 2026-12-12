import {
  chmodSync,
  mkdirSync,
  readdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { publishReceiptFiles } from "../office/receipt-files.js";
import { createWorkspace } from "./workspace-fixture.js";

function offices() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "receipt-storage-")));
  onTestFinished(() => rmSync(base, { recursive: true, force: true }));
  const workspace = createWorkspace({
    root: join(base, "workspace"),
    stateDir: join(base, "state"),
  });
  const victim = workspace.office({ platform: "slack", conversationId: "D1" });
  const attacker = workspace.office({ platform: "slack", conversationId: "D2" });
  victim.ensure();
  attacker.ensure();
  writeFileSync(join(victim.dir, "notes.md"), "victim", { mode: 0o600 });
  return { base, victim, attacker };
}
const file = [{ name: "report.pdf", bytes: Buffer.from("payload") }];

test("publication cannot follow a symlinked office directory into another office", () => {
  const { victim, attacker } = offices();
  rmSync(attacker.dir, { recursive: true });
  symlinkSync(victim.dir, attacker.dir);
  expect(() => publishReceiptFiles(attacker, file)).toThrow();
  expect(readFileSync(join(victim.dir, "notes.md"), "utf8")).toBe("victim");
});

test("the private receipt store cannot follow a symlinked office state directory", () => {
  const { base, victim, attacker } = offices();
  const outside = join(base, "outside");
  mkdirSync(outside, { mode: 0o700 });
  mkdirSync(dirname(attacker.stateDir), { recursive: true, mode: 0o700 });
  rmSync(attacker.stateDir, { recursive: true, force: true });
  symlinkSync(outside, attacker.stateDir);
  expect(() => publishReceiptFiles(attacker, file)).toThrow();
  expect(readdirSync(outside)).toEqual([]);
  expect(publishReceiptFiles(victim, file).refs).toHaveLength(1);
});

test("a published copy writable by others is refused", () => {
  const { victim } = offices();
  chmodSync(victim.dir, 0o777);
  expect(() => publishReceiptFiles(victim, file)).toThrow();
});

test("a guest edit to the published copy never reaches the private receipt bytes", () => {
  const { victim } = offices();
  const scope = publishReceiptFiles(victim, file);
  const [ref] = scope.refs;
  writeFileSync(join(victim.dir, scope.workspaceFile(ref!)), "guest");
  expect(scope.bytes(ref!).toString()).toBe("payload");
});

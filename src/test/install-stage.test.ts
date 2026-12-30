import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import * as log from "../log.js";
import { sweepInstallStages } from "../office/install-stage.js";

const office = "v1-slack-d1-0123456789abcdef";
function workspace(directory = "apps/web", output = "node_modules") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "install-stage-")));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const officeDir = join(root, office);
  const project = join(officeDir, directory);
  mkdirSync(project, { recursive: true });
  mkdirSync(join(root, ".mikan-install"));
  return { root, officeDir, project, target: join(project, output), directory, output };
}

function interrupted({ root, directory, output }: ReturnType<typeof workspace>) {
  const dir = mkdtempSync(join(root, ".mikan-install", "stage-"));
  mkdirSync(join(dir, "candidate"));
  writeFileSync(join(dir, "claim.json"), JSON.stringify({ office, directory, output }));
  return dir;
}

test.each([
  ["apps/web", "node_modules"],
  [".", ".venv"],
])("startup releases the interrupted placeholder at %s/%s", (directory, output) => {
  const w = workspace(directory, output);
  const dir = interrupted(w);
  mkdirSync(w.target);
  chmodSync(w.target, 0o300);
  expect(sweepInstallStages(w.root)).toBe(1);
  expect(existsSync(dir)).toBe(false);
  expect(lstatSync(w.target, { throwIfNoEntry: false })).toBeUndefined();
});

test.each([
  ["someone else's empty directory", (t: string) => mkdirSync(t)],
  [
    "a directory that gained content",
    (t: string) => {
      mkdirSync(t);
      writeFileSync(join(t, "sentinel"), "keep");
      chmodSync(t, 0o300);
    },
  ],
  ["a symlink", (t: string) => symlinkSync("elsewhere", t)],
] as const)("startup removes the stage but keeps %s", (_name, occupy) => {
  const w = workspace();
  const dir = interrupted(w);
  occupy(w.target);
  const inode = lstatSync(w.target).ino;
  expect(sweepInstallStages(w.root)).toBe(1);
  expect(existsSync(dir)).toBe(false);
  expect(lstatSync(w.target).ino).toBe(inode);
  if (lstatSync(w.target).isDirectory()) chmodSync(w.target, 0o755);
});

test.each([
  [
    "an unreadable claim",
    (_w: ReturnType<typeof workspace>, dir: string) => writeFileSync(join(dir, "claim.json"), "{"),
  ],
  [
    "a claim for an unknown office",
    (_w: ReturnType<typeof workspace>, dir: string) =>
      writeFileSync(
        join(dir, "claim.json"),
        JSON.stringify({ office: "../x", directory: "a", output: "node_modules" }),
      ),
  ],
  [
    "a deleted project",
    (w: ReturnType<typeof workspace>) => {
      chmodSync(w.target, 0o700);
      rmSync(w.project, { recursive: true });
    },
  ],
  [
    "a project replaced by a symlink",
    (w: ReturnType<typeof workspace>) => {
      renameSync(w.project, w.project + "-real");
      symlinkSync("web-real", w.project);
    },
  ],
  [
    "a deleted office",
    (w: ReturnType<typeof workspace>) => {
      chmodSync(w.target, 0o700);
      rmSync(w.officeDir, { recursive: true });
    },
  ],
] as const)(
  "startup survives %s, warns without contents and still clears every stage",
  (_name, damage) => {
    const w = workspace();
    const damaged = interrupted(w);
    const other = interrupted(w);
    mkdirSync(w.target);
    chmodSync(w.target, 0o300);
    damage(w, damaged);
    const warned = vi.spyOn(log, "logWarning").mockImplementation(() => undefined);
    onTestFinished(() => warned.mockRestore());
    expect(sweepInstallStages(w.root)).toBe(2);
    expect(existsSync(damaged)).toBe(false);
    expect(existsSync(other)).toBe(false);
    const moved = join(w.officeDir, "apps/web-real/node_modules");
    if (existsSync(join(w.officeDir, "apps/web-real"))) {
      expect(lstatSync(moved).mode & 0o7777).toBe(0o300);
      chmodSync(moved, 0o700);
    }
    for (const call of warned.mock.calls)
      expect(call.join(" ")).not.toMatch(/claim\.json|apps\/web|\{/);
  },
);

test.skipIf(process.getuid?.() === 0)(
  "startup reports a stage it cannot remove and continues",
  () => {
    const w = workspace();
    const stuck = interrupted(w);
    const base = join(w.root, ".mikan-install");
    chmodSync(base, 0o500);
    onTestFinished(() => chmodSync(base, 0o700));
    const warned = vi.spyOn(log, "logWarning").mockImplementation(() => undefined);
    onTestFinished(() => warned.mockRestore());
    expect(sweepInstallStages(w.root)).toBe(0);
    expect(existsSync(stuck)).toBe(true);
    expect(warned).toHaveBeenCalledWith("Install stage could not be removed", expect.any(String));
    chmodSync(base, 0o000);
    expect(sweepInstallStages(w.root)).toBe(0);
    chmodSync(base, 0o700);
    expect(sweepInstallStages(w.root)).toBe(1);
  },
);

test("startup keeps a published result and ignores entries it did not create", () => {
  const w = workspace();
  const dir = interrupted(w);
  writeFileSync(join(dir, "candidate", "installed.txt"), "candidate");
  renameSync(join(dir, "candidate"), w.target);
  mkdirSync(join(w.root, ".mikan-install", "other"));
  expect(sweepInstallStages(w.root)).toBe(1);
  expect(readFileSync(join(w.target, "installed.txt"), "utf8")).toBe("candidate");
  expect(readdirSync(join(w.root, ".mikan-install"))).toEqual(["other"]);
  expect(sweepInstallStages(join(w.root, "missing"))).toBe(0);
});

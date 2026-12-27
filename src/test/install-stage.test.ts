import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import * as log from "../log.js";
import {
  exceedsInstallLimit,
  npmLockAllowed,
  openInstallStage,
  readInstallInputs,
  sweepInstallStages,
} from "../office/install-stage.js";

const office = "v1-slack-d1-0123456789abcdef";
const source = "https://us-central1-npm.pkg.dev/acme-lab-1234/internal";
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
function workspace(directory = "apps/web") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "install-stage-")));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const officeDir = join(root, office);
  const project = join(officeDir, directory);
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "package.json"), "manifest");
  writeFileSync(join(project, "package-lock.json"), "lock");
  const target = join(project, "node_modules");
  function stage() {
    const inputs = readInstallInputs(officeDir, directory, "npm");
    if (typeof inputs === "string") throw Error(inputs);
    const opened = openInstallStage({ root, office, directory, manager: "npm", inputs });
    writeFileSync(join(opened.candidate, "installed.txt"), "candidate");
    return opened;
  }
  return { root, officeDir, project, target, stage };
}

test("reads the reviewed bytes once and reports their digests", () => {
  const w = workspace();
  expect(readInstallInputs(w.officeDir, "apps/web", "npm")).toMatchObject({
    manifest: Buffer.from("manifest"),
    lock: Buffer.from("lock"),
    manifestDigest: sha("manifest"),
    digest: sha("lock"),
  });
  writeFileSync(join(w.project, "pyproject.toml"), "py");
  writeFileSync(join(w.project, "uv.lock"), "uv");
  expect(readInstallInputs(w.officeDir, "apps/web", "uv")).toMatchObject({ digest: sha("uv") });
});

test.each([
  "../web",
  "/apps/web",
  "apps//web",
  "apps/./web",
  "apps/web/",
  "apps:web",
  ".hidden",
  "",
])("refuses the directory %j", (directory) => {
  const w = workspace();
  expect(readInstallInputs(w.officeDir, directory, "npm")).toBe("inputs-unavailable");
});

test.each([
  ["a missing lock", (p: string) => rmSync(join(p, "package-lock.json"))],
  [
    "a symlinked lock",
    (p: string) => {
      renameSync(join(p, "package-lock.json"), join(p, "real.json"));
      symlinkSync("real.json", join(p, "package-lock.json"));
    },
  ],
  ["a hard-linked lock", (p: string) => linkSync(join(p, "package-lock.json"), join(p, "twin"))],
  [
    "an oversized manifest",
    (p: string) => writeFileSync(join(p, "package.json"), Buffer.alloc(1024 * 1024 + 1)),
  ],
  [
    "a symlinked project directory",
    (p: string) => {
      renameSync(p, p + "-real");
      symlinkSync("web-real", p);
    },
  ],
] as const)("refuses %s", (_name, change) => {
  const w = workspace();
  change(w.project);
  expect(readInstallInputs(w.officeDir, "apps/web", "npm")).toBe("inputs-unavailable");
});

const occupants: [string, (target: string) => void][] = [
  ["a dangling symlink", (t) => symlinkSync("does-not-exist", t)],
  ["an empty directory", (t) => mkdirSync(t)],
  [
    "an occupied directory",
    (t) => {
      mkdirSync(t);
      writeFileSync(join(t, "sentinel"), "keep");
    },
  ],
  ["a file", (t) => writeFileSync(t, "keep")],
];
test.each(occupants)("does not propose over %s", (_name, occupy) => {
  const w = workspace();
  occupy(w.target);
  expect(readInstallInputs(w.officeDir, "apps/web", "npm")).toBe("target-exists");
});

test("stages read-only copies at the final guest path and publishes the candidate once", () => {
  const w = workspace();
  const stage = w.stage();
  const [inputs, candidate, scratch] = stage.mounts;
  expect(stage.workdir).toBe("/workspace/apps/web");
  expect(inputs).toMatchObject({ target: "/workspace/apps/web", readOnly: true });
  expect(candidate).toMatchObject({ target: "/workspace/apps/web/node_modules" });
  expect(candidate?.readOnly).toBeFalsy();
  expect(scratch).toMatchObject({ source: stage.scratch, target: "/scratch" });
  expect(readdirSync(inputs!.source).toSorted()).toEqual([
    "node_modules",
    "package-lock.json",
    "package.json",
  ]);
  expect(readFileSync(join(inputs!.source, "package-lock.json"), "utf8")).toBe("lock");
  expect(statSync(join(inputs!.source, "package-lock.json")).mode & 0o777).toBe(0o444);
  expect(inputs!.source.startsWith(join(w.root, ".mikan-install"))).toBe(true);
  expect(readdirSync(w.officeDir)).toEqual(["apps"]);
  const inode = statSync(stage.candidate).ino;
  expect(stage.publish(w.officeDir)).toBe("published");
  expect(statSync(w.target).ino).toBe(inode);
  expect(statSync(w.target).mode & 0o777).toBe(0o755);
  expect(readFileSync(join(w.target, "installed.txt"), "utf8")).toBe("candidate");
  stage.discard();
  expect(readdirSync(join(w.root, ".mikan-install"))).toEqual([]);
});

test("the workspace root project stages at /workspace", () => {
  const w = workspace(".");
  const stage = w.stage();
  expect(stage.workdir).toBe("/workspace");
  expect(stage.mounts[1]).toMatchObject({ target: "/workspace/node_modules" });
  expect(stage.publish(w.officeDir)).toBe("published");
});

test.each(occupants)("publishing leaves %s untouched", (_name, occupy) => {
  const w = workspace();
  const stage = w.stage();
  occupy(w.target);
  const before = lstatSync(w.target);
  expect(stage.publish(w.officeDir)).toBe("target-exists");
  const after = lstatSync(w.target);
  expect([after.ino, after.mode, after.size]).toEqual([before.ino, before.mode, before.size]);
  expect(existsSync(join(stage.candidate, "installed.txt"))).toBe(true);
});

test.each([
  ["inputs-changed", (p: string) => writeFileSync(join(p, "package-lock.json"), "other")],
  ["inputs-changed", (p: string) => writeFileSync(join(p, "package.json"), "other")],
  [
    "inputs-changed",
    (p: string) => {
      renameSync(join(p, "package-lock.json"), join(p, "real.json"));
      symlinkSync("real.json", join(p, "package-lock.json"));
    },
  ],
  [
    "project-moved",
    (p: string) => {
      renameSync(p, p + "-real");
      symlinkSync("web-real", p);
    },
  ],
  ["project-moved", (p: string) => rmSync(p, { recursive: true })],
] as const)("publishing reports %s and creates nothing", (outcome, change) => {
  const w = workspace();
  const stage = w.stage();
  change(w.project);
  expect(stage.publish(w.officeDir)).toBe(outcome);
  expect(existsSync(join(w.officeDir, "apps/web-real/node_modules"))).toBe(false);
  expect(lstatSync(w.target, { throwIfNoEntry: false })).toBeUndefined();
  expect(existsSync(join(stage.candidate, "installed.txt"))).toBe(true);
});

function interrupted(w: ReturnType<typeof workspace>) {
  const stage = w.stage();
  const dir = join(stage.scratch, "..");
  writeFileSync(
    join(dir, "claim.json"),
    JSON.stringify({ office, directory: "apps/web", output: "node_modules" }),
  );
  return dir;
}
test("startup releases the placeholder a crash left between claim and rename", () => {
  const w = workspace();
  const dir = interrupted(w);
  mkdirSync(w.target);
  chmodSync(w.target, 0o300);
  expect(readInstallInputs(w.officeDir, "apps/web", "npm")).toBe("target-exists");
  expect(sweepInstallStages(w.root)).toBe(1);
  expect(existsSync(dir)).toBe(false);
  expect(lstatSync(w.target, { throwIfNoEntry: false })).toBeUndefined();
  expect(readInstallInputs(w.officeDir, "apps/web", "npm")).toMatchObject({ digest: sha("lock") });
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
  const stage = w.stage();
  expect(stage.publish(w.officeDir)).toBe("published");
  mkdirSync(join(w.root, ".mikan-install", "other"));
  expect(sweepInstallStages(w.root)).toBe(1);
  expect(readFileSync(join(w.target, "installed.txt"), "utf8")).toBe("candidate");
  expect(readdirSync(join(w.root, ".mikan-install"))).toEqual(["other"]);
  expect(sweepInstallStages(join(w.root, "missing"))).toBe(0);
});

test("measures a candidate against byte and entry limits without following links", async () => {
  const w = workspace();
  const stage = w.stage();
  mkdirSync(join(stage.candidate, "pkg"));
  writeFileSync(join(stage.candidate, "pkg/payload"), Buffer.alloc(4096));
  symlinkSync("/", join(stage.candidate, "pkg/root"));
  expect(await exceedsInstallLimit(stage.candidate, { bytes: 1024 * 1024, entries: 10 })).toBe(
    false,
  );
  expect(await exceedsInstallLimit(stage.candidate, { bytes: 4000, entries: 10 })).toBe(true);
  expect(await exceedsInstallLimit(stage.candidate, { bytes: 1024 * 1024, entries: 3 })).toBe(true);
});

test("measuring never enters a directory that was replaced by a symlink", async () => {
  const w = workspace();
  const stage = w.stage();
  const outside = join(w.root, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "large"), Buffer.alloc(8192));
  const limit = { bytes: 4096, entries: 100 };
  rmSync(stage.candidate, { recursive: true });
  symlinkSync(outside, stage.candidate);
  expect(await exceedsInstallLimit(stage.candidate, limit)).toBe(false);
  rmSync(stage.candidate);
  mkdirSync(join(stage.candidate, "pkg"), { recursive: true });
  writeFileSync(join(stage.candidate, "pkg/large"), Buffer.alloc(8192));
  expect(await exceedsInstallLimit(stage.candidate, limit)).toBe(true);
  expect(await exceedsInstallLimit(join(stage.candidate, "missing"), limit)).toBe(false);
});

function lock(packages: Record<string, unknown>) {
  return Buffer.from(JSON.stringify({ lockfileVersion: 3, packages: { "": {}, ...packages } }));
}
const integrity = "sha512-AAAA";
test("an npm lock may only name the approved repository and the public npm registry", () => {
  expect(
    npmLockAllowed(
      lock({
        "node_modules/@acme/demo": { resolved: source + "/@acme/demo/-/demo-1.0.0.tgz", integrity },
        "node_modules/plain": {
          resolved: "https://registry.npmjs.org/plain/-/plain-1.0.0.tgz",
          integrity,
        },
        "node_modules/plain/node_modules/inner": { inBundle: true },
      }),
      source,
    ),
  ).toBe(true);
});
test.each([
  { resolved: "https://us-central1-npm.pkg.dev/acme-lab-1234/other/a/-/a-1.0.0.tgz", integrity },
  { resolved: source + "/../other/a/-/a-1.0.0.tgz", integrity },
  { resolved: source + "-evil/a/-/a-1.0.0.tgz", integrity },
  { resolved: "https://evil.example/a/-/a-1.0.0.tgz", integrity },
  { resolved: "http://registry.npmjs.org/a/-/a-1.0.0.tgz", integrity },
  { resolved: "https://user:pass@registry.npmjs.org/a/-/a-1.0.0.tgz", integrity },
  { resolved: "https://registry.npmjs.org:8443/a/-/a-1.0.0.tgz", integrity },
  { resolved: "git+ssh://git@github.com/acme/a.git#abc", integrity },
  { resolved: "file:../a", integrity },
  { resolved: "packages/a", link: true },
  { resolved: "https://registry.npmjs.org/a/-/a-1.0.0.tgz" },
  { integrity },
  "text",
])("an npm lock entry %j is refused", (entry) => {
  expect(npmLockAllowed(lock({ "node_modules/a": entry }), source)).toBe(false);
});
test("an npm lock that is not a version 2 or 3 package tree is refused", () => {
  expect(npmLockAllowed(Buffer.from("{"), source)).toBe(false);
  expect(npmLockAllowed(Buffer.from(JSON.stringify({ dependencies: {} })), source)).toBe(false);
  expect(
    npmLockAllowed(
      lock({ "packages/a": { resolved: "https://registry.npmjs.org/a/-/a-1.0.0.tgz", integrity } }),
      source,
    ),
  ).toBe(false);
});

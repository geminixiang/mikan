import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, expect, vi, onTestFinished } from "vitest";
import { runOfficeCommand } from "../cli/office.js";
import { beginOnboarding, pinOperatorInstallation } from "../env-manifest.js";
import { operatorOffices } from "../office/operator-view.js";
import { createWorkspace } from "./workspace-fixture.js";
function setup() {
  const base = mkdtempSync(join(tmpdir(), "mikan-preflight-"));
  onTestFinished(() => rmSync(base, { recursive: true, force: true }));
  const stateDir = join(base, "state"),
    root = join(base, "work");
  const init = beginOnboarding(stateDir, root);
  try {
    init.recordFreshBaseline();
  } finally {
    init.release();
  }
  const office = createWorkspace({ stateDir, root }).office({
    platform: "slack",
    conversationId: "D1",
  });
  office.ensure();
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  onTestFinished(() => log.mockRestore());
  const run = (work = root) =>
    runOfficeCommand(["preflight", work], operatorOffices(stateDir, pinOperatorInstallation));
  return { root, base, office, run, output: () => log.mock.calls.flat().join("\n") };
}
test("preflight is read only and reports old bidirectional paths separately from missing records", async () => {
  const { base, office, run, output } = setup();
  const scratch = join(office.dir, "scratch");
  const prefix = `/workspace/${office.key}/scratch`;
  for (const name of ["linked", "missing", "foreign"]) {
    const folder = join(scratch, name);
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(folder, ".git"),
      `gitdir: ${name === "foreign" ? "/tmp/private-sentinel" : prefix}/main/.git/worktrees/${name}\n`,
    );
  }
  const record = join(scratch, "main/.git/worktrees/linked");
  mkdirSync(record, { recursive: true });
  writeFileSync(join(record, "gitdir"), prefix + "/linked/.git\n");
  for (const name of ["HEAD", "index"]) writeFileSync(join(record, name), "fixture");
  const before = readdirSync(base, { recursive: true });
  expect(await run()).toBe(1);
  expect(output()).toContain("old-link");
  expect(output()).toContain("incomplete-link");
  expect(output()).toContain("other-link");
  expect(output()).not.toContain("private-sentinel");
  expect(readdirSync(base, { recursive: true })).toEqual(before);
  expect(readFileSync(join(record, "gitdir"), "utf8")).toBe(prefix + "/linked/.git\n");
});
test("flags old chat and silent path collisions without printing contents or following a link", async () => {
  const { base, office, run, output } = setup();
  expect(await run()).toBe(0);
  writeFileSync(join(office.dir, "log.jsonl"), "private-sentinel");
  writeFileSync(office.memoryPath, "private-sentinel /workspace/skills/test");
  mkdirSync(join(office.skillsDir, "local"), { recursive: true });
  writeFileSync(join(office.skillsDir, "local", "SKILL.md"), "read /workspace/MEMORY.md");
  mkdirSync(join(office.dir, office.key));
  symlinkSync(base, join(office.dir, "scratch"));
  expect(await run()).toBe(1);
  expect(output()).toContain("legacy-chat");
  expect(output()).toContain("shared-path");
  expect(output()).toContain("SKILL.md");
  expect(output()).toContain("unavailable");
  expect(output()).toContain("shadowed-path");
  expect(output()).not.toContain("private-sentinel");
});
test("wrong installation pair is rejected before reporting", async () => {
  const { run, base, output } = setup();
  const other = join(base, "other");
  mkdirSync(other);
  await expect(run(other)).rejects.toThrow(/installation/);
  expect(output()).toBe("");
});

test("a matched current link is clear but a wrong backlink or linked parent is not", async () => {
  const { base, office, run, output } = setup();
  const scratch = join(office.dir, "scratch");
  const record = join(scratch, "main/.git/worktrees/task");
  mkdirSync(record, { recursive: true });
  mkdirSync(join(scratch, "task"));
  const pointer = join(scratch, "task/.git");
  writeFileSync(pointer, "gitdir: /workspace/scratch/main/.git/worktrees/task\n");
  for (const name of ["HEAD", "index"]) writeFileSync(join(record, name), "fixture");
  writeFileSync(join(record, "gitdir"), "/workspace/scratch/task/.git\n");
  expect(await run()).toBe(0);
  writeFileSync(join(record, "gitdir"), "/workspace/scratch/wrong/.git\n");
  expect(await run()).toBe(1);
  expect(output()).toContain("incomplete-link");
  symlinkSync(base, join(scratch, "escape"));
  writeFileSync(pointer, "gitdir: /workspace/scratch/escape/.git/worktrees/task\n");
  expect(await run()).toBe(1);
});

test("a first-level checkout missing its .git pointer is reported from its surviving admin record", async () => {
  const { office, run, output } = setup();
  const scratch = join(office.dir, "scratch");
  const record = join(scratch, "main/.git/worktrees/task");
  mkdirSync(record, { recursive: true });
  mkdirSync(join(scratch, "task"));
  const prefix = `/workspace/${office.key}/scratch`;
  const backlink = prefix + "/task/.git\n";
  writeFileSync(join(record, "gitdir"), backlink);
  for (const name of ["HEAD", "index"]) writeFileSync(join(record, name), "fixture");
  writeFileSync(join(scratch, "task/result.txt"), "uncommitted\n");

  expect(await run()).toBe(1);
  expect(output()).toContain(
    JSON.stringify({
      path: `${office.key}/scratch/main/.git/worktrees/task`,
      reason: "incomplete-link",
    }),
  );
  expect(readFileSync(join(record, "gitdir"), "utf8")).toBe(backlink);
  expect(readFileSync(join(scratch, "task/result.txt"), "utf8")).toBe("uncommitted\n");
});

test("ignores stale and external backlinks, without following a checkout symlink", async () => {
  const { base, office, run, output } = setup();
  const scratch = join(office.dir, "scratch");
  const mounted = `/workspace/${office.key}/scratch`;
  const outside = join(base, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "private.txt"), "synthetic sentinel");
  for (const [name, target] of Object.entries({
    stale: `${mounted}/missing/.git`,
    empty: `${mounted}/empty/.git`,
    external: `${outside}/.git`,
  })) {
    const record = join(scratch, "main/.git/worktrees", name);
    mkdirSync(record, { recursive: true });
    writeFileSync(join(record, "gitdir"), `${target}\n`);
  }
  mkdirSync(join(scratch, "empty"));
  expect(await run()).toBe(0);
  symlinkSync(outside, join(scratch, "missing"));
  expect(await run()).toBe(1);
  expect(output()).toContain(
    JSON.stringify({ path: `${office.key}/scratch/missing`, reason: "unavailable" }),
  );
  expect(output()).not.toContain("incomplete-link");
  expect(output()).not.toContain(outside);
});

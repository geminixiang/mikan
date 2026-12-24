import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, onTestFinished } from "vitest";
import { repositoryRoot } from "./doc-targets.js";

test("contract edits need a new decision and changelog in the same staged or committed change", () => {
  const cwd = mkdtempSync(join(tmpdir(), "contract-review-"));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const save = (path: string, body: string) => {
    writeFileSync(join(cwd, path), body);
    git("add", "--", path);
  };
  const check = (base?: string) =>
    spawnSync(
      process.execPath,
      [join(repositoryRoot, "scripts/check-contract-change.mjs"), ...(base ? [base] : [])],
      { cwd, encoding: "utf8" },
    );
  const commit = () =>
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.com",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      "-qm",
      "fixture",
    );
  git("init", "-q");
  for (const dir of ["src/test", "docs/adr", "scripts"])
    mkdirSync(join(cwd, dir), { recursive: true });
  const suite = "src/test/compatibility-v2.test.ts";
  save(suite, "baseline");
  save("CHANGELOG.md", "original");
  save("docs/adr/0001-example.md", "old");
  commit();
  const base = git("rev-parse", "HEAD");
  save("refactor.ts", "internal");
  expect(check().status).toBe(0);
  save(suite, "changed");
  expect(check().stderr).toContain("new ADR");
  const decision =
    "## Compatibility\n\nThe path changes.\n\n## Migration\n\nCopy first.\n\n## Rollback\n\nRestore the pair.\n\n## Evidence\n\nChecked in the guest.\n";
  save("docs/adr/0001-example.md", decision);
  const adr = "docs/adr/0002-example.md";
  save(adr, decision);
  expect(check().status).toBe(1);
  git("rm", "--cached", "-q", adr);
  save("CHANGELOG.md", "updated");
  expect(check().status).toBe(1);
  save(adr, "## Compatibility\n");
  writeFileSync(join(cwd, adr), decision);
  expect(check().status).toBe(1);
  save(adr, decision);
  expect(check().status).toBe(0);
  commit();
  expect(check(base).status).toBe(0);
  git("rm", "-q", suite);
  expect(check().status).toBe(1);
  commit();
  expect(check(base).status).toBe(1);
});

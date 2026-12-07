import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { isRecord } from "../unknown-values.js";
import { readRepositoryFile } from "./source-scan.js";
import { repositoryRoot } from "./doc-targets.js";

function check(cwd: string, ...args: string[]) {
  return spawnSync(process.execPath, [join(repositoryRoot, "scripts/check-release.mjs"), ...args], {
    cwd,
    encoding: "utf8",
  });
}

test("has a section for the package.json version, so no release ships without its entry", () => {
  const manifest: unknown = JSON.parse(readRepositoryFile("package.json"));
  const headings = [...readRepositoryFile("CHANGELOG.md").matchAll(/^## \[([^\]]+)\]/gm)];
  expect(headings.map((heading) => heading[1])).toContain(
    isRecord(manifest) ? manifest.version : undefined,
  );
});

test("the release preflight rejects mismatched artifacts before they can be published", () => {
  const cwd = mkdtempSync(join(tmpdir(), "mikan-release-"));
  try {
    const version = "1.2.3-beta.1";
    const lock = { version, packages: { "": { version } } };
    writeFileSync(join(cwd, "package.json"), JSON.stringify({ version }));
    writeFileSync(join(cwd, "package-lock.json"), JSON.stringify(lock));
    writeFileSync(join(cwd, "CHANGELOG.md"), `## [Unreleased]\n\n## [${version}]\n\nNotes\n`);
    const event = { release: { tag_name: version, name: version, prerelease: true } };
    const eventFile = join(cwd, "event.json");
    writeFileSync(eventFile, JSON.stringify(event));
    expect(check(cwd, eventFile).status).toBe(0);
    for (const change of [{ tag_name: "v1" }, { name: "wrong" }, { prerelease: false }]) {
      writeFileSync(eventFile, JSON.stringify({ release: { ...event.release, ...change } }));
      expect(check(cwd, eventFile).stderr).toContain("release metadata");
    }
    writeFileSync(join(cwd, "package-lock.json"), JSON.stringify({ ...lock, version: "1.0.0" }));
    expect(check(cwd).stderr).toContain("package-lock.json");
    writeFileSync(join(cwd, "package-lock.json"), JSON.stringify(lock));
    writeFileSync(join(cwd, "CHANGELOG.md"), `## [Unreleased]\n\nold notes\n\n## [${version}]\n`);
    expect(check(cwd).stderr).toContain("CHANGELOG.md");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

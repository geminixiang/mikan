import { describe, expect, test } from "vitest";
import { isRecord } from "../unknown-values.js";
import { readRepositoryFile } from "./source-scan.js";

function releasedVersions(changelog: string): string[] {
  return [...changelog.matchAll(/^## \[([^\]]+)\]/gm)].map(([, version = ""]) => version);
}

describe("changelog", () => {
  test("reads version headings, with or without a date", () => {
    expect(
      releasedVersions("## [Unreleased]\n\n## [1.8.0] - 2026-12-05\n\n## [1.8.0-beta.2]\n"),
    ).toEqual(["Unreleased", "1.8.0", "1.8.0-beta.2"]);
  });

  test("has a section for the package.json version, so no release ships without its entry", () => {
    const manifest: unknown = JSON.parse(readRepositoryFile("package.json"));
    const version = isRecord(manifest) ? manifest.version : undefined;
    expect(releasedVersions(readRepositoryFile("CHANGELOG.md"))).toContain(version);
  });
});

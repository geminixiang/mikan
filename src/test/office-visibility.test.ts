import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createGlobalSettingsFile, setOfficeVisibilityOverride } from "../settings/index.js";
import {
  recordPlatformChannelKind,
  resolveOfficeVisibility,
  resolveWorkspaceProjection,
} from "../office/projection.js";
import { createOfficeAddress, createWorkspace } from "../office/index.js";
import type { Office, Workspace } from "../office/types.js";

let stateDir: string;
let workspace: Workspace;

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "mikan-office-visibility-"));
  mkdirSync(join(stateDir, "workspace"));
  createGlobalSettingsFile(stateDir);
  workspace = createWorkspace({ root: join(stateDir, "workspace"), stateDir });
});

afterEach(() => {
  rmSync(stateDir, { recursive: true, force: true });
});

function office(
  id: string,
  kind?: "public_channel" | "private_channel" | "im" | "external",
): Office {
  const value = workspace.office(createOfficeAddress("slack", id));
  value.ensure();
  if (kind) recordPlatformChannelKind(value, kind);
  return value;
}

describe("resolveOfficeVisibility", () => {
  test("follows the platform conversation kind", () => {
    expect(resolveOfficeVisibility(office("C1", "public_channel"))).toEqual({
      visibility: "public",
      source: "platform",
    });
    for (const kind of ["private_channel", "im", "external"] as const) {
      expect(resolveOfficeVisibility(office(`X${kind}`, kind))).toEqual({
        visibility: "private",
        source: "platform",
      });
    }
  });

  test("non-Slack platforms are private by decision, not unknown", () => {
    for (const platform of ["telegram", "discord", "github"] as const) {
      const value = workspace.office(createOfficeAddress(platform, `X-${platform}`));
      value.ensure();
      expect(resolveOfficeVisibility(value)).toEqual({
        visibility: "private",
        source: "platform",
      });
    }
  });

  test("a Slack conversation with no recorded kind fails closed to private", () => {
    expect(resolveOfficeVisibility(office("C9"))).toEqual({
      visibility: "private",
      source: "unknown",
    });
  });

  test("an operator may mark a public channel private, never the reverse", () => {
    const pub = office("C1", "public_channel");
    setOfficeVisibilityOverride(pub, "private");
    expect(resolveOfficeVisibility(pub)).toEqual({ visibility: "private", source: "override" });
    setOfficeVisibilityOverride(pub, null);
    expect(resolveOfficeVisibility(pub)).toEqual({ visibility: "public", source: "platform" });

    const dm = office("D1", "im");
    setOfficeVisibilityOverride(dm, "private");
    expect(resolveOfficeVisibility(dm).visibility).toBe("private");
  });

  test("legacy door-policy settings no longer widen visibility", () => {
    const dm = office("D1", "im");
    writeFileSync(
      join(dm.stateDir, "settings.json"),
      JSON.stringify({ sandbox: { workspace: { doorPolicy: "trusted", layout: "full" } } }),
    );
    expect(resolveOfficeVisibility(dm)).toEqual({ visibility: "private", source: "platform" });
  });
});

describe("resolveWorkspaceProjection", () => {
  test("a persisted public label alone never exposes another office's files", () => {
    const viewer = office("D-viewer", "im");
    const other = office("C-legacy", "public_channel");
    const projection = resolveWorkspaceProjection(viewer);

    expect(projection.mounts.map((mount) => mount.source)).toContain(viewer.dir);
    expect(projection.mounts.map((mount) => mount.source)).not.toContain(other.dir);
    expect(projection.readableConversationIds).not.toContain("C-legacy");
  });

  test("a public office: own dir rw, other public offices ro, global knowledge rw", () => {
    const own = office("C1", "public_channel");
    const otherPublic = office("C2", "public_channel");
    office("D1", "im");

    const projection = resolveWorkspaceProjection(own);

    expect(projection.visibility).toBe("public");
    expect(projection.promptSources).toEqual({
      conversationMemoryPath: own.memoryPath,
      conversationSkillsDir: own.skillsDir,
      globalMemoryPath: workspace.memoryPath,
      globalSkillsDir: workspace.skillsDir,
      globalKnowledgeReadOnly: undefined,
    });
    expect(projection.mounts).toEqual([
      { source: own.dir, target: `/workspace/${own.key}` },
      { source: workspace.memoryPath, target: "/workspace/MEMORY.md" },
      { source: workspace.skillsDir, target: "/workspace/skills" },
      { source: otherPublic.dir, target: `/workspace/public/${otherPublic.key}`, readOnly: true },
    ]);
  });

  test("a private office: own dir rw, public offices ro, global knowledge ro", () => {
    const own = office("D1", "im");
    const pub = office("C1", "public_channel");
    office("D2", "im");

    const projection = resolveWorkspaceProjection(own);

    expect(projection.visibility).toBe("private");
    expect(projection.mounts).toEqual([
      { source: own.dir, target: `/workspace/${own.key}` },
      { source: workspace.memoryPath, target: "/workspace/MEMORY.md", readOnly: true },
      { source: workspace.skillsDir, target: "/workspace/skills", readOnly: true },
      { source: pub.dir, target: `/workspace/public/${pub.key}`, readOnly: true },
    ]);
    expect(projection.promptSources.globalKnowledgeReadOnly).toBe(true);
  });

  test("names only the conversations whose offices it can read", () => {
    const own = office("D1", "im");
    office("C1", "public_channel");
    office("G1", "private_channel");
    office("D2", "im");
    const hidden = office("C2", "public_channel");
    setOfficeVisibilityOverride(hidden, "private");

    expect(resolveWorkspaceProjection(own).readableConversationIds).toEqual(["D1", "C1"]);
  });

  test("an office that becomes private leaves everyone else's public mounts", () => {
    const own = office("D1", "im");
    const pub = office("C1", "public_channel");
    expect(resolveWorkspaceProjection(own).mounts.map((m) => m.target)).toContain(
      `/workspace/public/${pub.key}`,
    );

    setOfficeVisibilityOverride(pub, "private");
    expect(resolveWorkspaceProjection(own).mounts.map((m) => m.target)).not.toContain(
      `/workspace/public/${pub.key}`,
    );
  });

  test("a retired full override never mounts the workspace root", () => {
    const own = office("D1", "im");
    writeFileSync(
      join(own.stateDir, "settings.json"),
      JSON.stringify({ sandbox: { workspace: { doorPolicy: "trusted", layout: "full" } } }),
    );
    const projection = resolveWorkspaceProjection(own);
    expect(projection.mounts.some((mount) => mount.source === workspace.root)).toBe(false);
    expect(projection.visibility).toBe("private");
  });
});

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { publicOccurrenceFixture } from "./fixtures/public-occurrence.js";
import { withAdmittedProjection } from "./fixtures/admitted-projection.js";
import { publicOfficeSnapshots } from "../office/public-snapshots.js";
import { materializeWorkspace } from "../office/projection.js";
import type { WorkspaceProjection } from "../office/types.js";
import { slackPublicVisibility } from "../adapters/slack/public-visibility.js";
import { installSessionStorage } from "../sessions/session-store.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createGlobalSettingsFile, setOfficeVisibilityOverride } from "../settings/index.js";
import { recordPlatformChannelKind, resolveOfficeVisibility } from "../office/projection.js";
import { createOfficeAddress } from "../office/index.js";
import type { Office, Workspace } from "../office/types.js";
import { createWorkspace, settingsStore } from "./workspace-fixture.js";

let stateDir: string;
let workspace: Workspace;

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "mikan-office-visibility-"));
  mkdirSync(join(stateDir, "workspace"));
  createGlobalSettingsFile(settingsStore(stateDir));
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

describe("admitted workspace projection", () => {
  test("a persisted public label alone never exposes another office's files", async () => {
    const viewer = office("D-viewer", "im");
    const other = office("C-legacy", "public_channel");
    const projection = await withAdmittedProjection(workspace, viewer.address, async (handle) =>
      materializeWorkspace(handle),
    );

    expect(projection.mounts.map((mount) => mount.source)).toContain(viewer.dir);
    expect(projection.mounts.map((mount) => mount.source)).not.toContain(other.dir);
    expect(projection.readableConversationIds).not.toContain("C-legacy");
  });

  test.each(["shared", "direct"])(
    "%s work sees its office and verified public copies, with installation knowledge read-only",
    async (kind) => {
      const own = office(
        kind === "direct" ? "D1" : "C1",
        kind === "direct" ? "im" : "public_channel",
      );
      const publicSource = office("C2", "public_channel"),
        privateSource = office("G2", "private_channel"),
        hidden = office("C3", "public_channel");
      setOfficeVisibilityOverride(hidden, "private");
      const snapshots = publicOfficeSnapshots(workspace, installSessionStorage);
      const verifier = await slackPublicVisibility({
        auth: { test: async () => ({ ok: true, team_id: "acme", user_id: "bot" }) },
        conversations: {
          info: async ({ channel }) => ({
            ok: true,
            channel: {
              id: channel,
              context_team_id: "acme",
              is_channel: true,
              is_private: channel === "G2",
              is_member: true,
            },
          }),
        },
      });
      snapshots.installSlack(verifier);
      const ingress = publicOccurrenceFixture(() => true, snapshots, "acme");
      for (const source of [publicSource, privateSource, hidden])
        await ingress.receipt(source.address.conversationId, "1")();
      const check = async (handle: WorkspaceProjection) => {
        const plan = materializeWorkspace(handle);
        expect(plan.address).toEqual(own.address);
        expect(plan.mounts.slice(0, 3)).toEqual([
          { source: own.dir, target: `/workspace/${own.key}`, readOnly: false },
          { source: workspace.memoryPath, target: "/workspace/MEMORY.md", readOnly: true },
          { source: workspace.skillsDir, target: "/workspace/skills", readOnly: true },
        ]);
        expect(plan.readableConversationIds).toEqual([own.address.conversationId, "C2"]);
        expect(plan.mounts.slice(3)).toEqual([
          expect.objectContaining({
            target: `/workspace/public/${publicSource.key}`,
            readOnly: true,
          }),
        ]);
        expect(plan.mounts[3]?.source).not.toBe(publicSource.dir);
        setOfficeVisibilityOverride(publicSource, "private");
        expect(() => materializeWorkspace(handle)).toThrow(/stale/i);
      };
      if (kind === "direct") await withAdmittedProjection(workspace, own.address, check, snapshots);
      else {
        const viewer = publicOccurrenceFixture(
          () => true,
          snapshots,
          "acme",
          (turn) => check(turn.context.message.projection!),
        );
        await viewer.receipt(own.address.conversationId, "2")();
        expect(viewer.dispatched).toHaveLength(1);
      }
      await withAdmittedProjection(
        workspace,
        own.address,
        async (handle) => {
          expect(materializeWorkspace(handle).readableConversationIds).not.toContain("C2");
        },
        kind === "direct" ? snapshots : undefined,
      );
    },
  );

  test("a retired full override never mounts the workspace root", async () => {
    const own = office("D1", "im");
    writeFileSync(
      join(own.stateDir, "settings.json"),
      JSON.stringify({ sandbox: { workspace: { doorPolicy: "trusted", layout: "full" } } }),
    );
    const projection = await withAdmittedProjection(workspace, own.address, async (handle) =>
      materializeWorkspace(handle),
    );
    expect(projection.mounts.some((mount) => mount.source === workspace.root)).toBe(false);
    expect(projection.readableConversationIds).toEqual([own.address.conversationId]);
  });
});

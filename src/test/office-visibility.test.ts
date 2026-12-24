import { GithubComputerProvisioning } from "../sandbox/github-provisioning.js";
import { ActorExecutionResolver } from "../sandbox/workspace-launch.js";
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
          { source: own.dir, target: "/workspace", readOnly: false },
          { source: workspace.memoryPath, target: "/shared/MEMORY.md", readOnly: true },
          { source: workspace.skillsDir, target: "/shared/skills", readOnly: true },
        ]);
        expect(plan.readableConversationIds).toEqual([own.address.conversationId, "C2"]);
        expect(plan.mounts.slice(3)).toEqual([
          expect.objectContaining({
            target: `/shared/public/${publicSource.key}`,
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

test.each([
  "private",
  "read-error",
  "oversize",
  "revoked",
  "public",
  "no-verifier",
  "changed",
  "wrong-team",
] as const)(
  "DM snapshot %s: falling back to local files never grants new Git authority",
  async (scenario) => {
    const dm = workspace.office(createOfficeAddress("slack", "D1"));
    const source = office("C2", "public_channel");
    const snapshots = publicOfficeSnapshots(workspace, installSessionStorage);
    let calls = 0;
    const verifier = await slackPublicVisibility({
      auth: { test: async () => ({ ok: true, team_id: "acme", user_id: "bot" }) },
      conversations: {
        info: async ({ channel }) => {
          calls++;
          if (scenario === "changed") verifier.invalidate();
          if (scenario === "read-error") throw Error("transport unavailable");
          return {
            ok: true,
            channel: {
              id: channel,
              context_team_id: scenario === "wrong-team" ? "other" : "acme",
              is_channel: true,
              is_member: true,
              is_private: scenario === "private" || (scenario === "revoked" && calls > 1),
            },
          };
        },
      },
    });
    if (scenario !== "no-verifier") snapshots.installSlack(verifier);
    await publicOccurrenceFixture(() => true, snapshots, "acme").receipt("C2", "1")();
    if (scenario === "oversize")
      writeFileSync(join(source.dir, "report"), Buffer.alloc(9 * 1024 * 1024));
    const owner = {
      signal: new AbortController().signal,
      current: () => true,
      grant: async () => undefined,
    };
    let lookups = 0;
    const broker = new GithubComputerProvisioning(
      {
        ownerFor: () => {
          lookups++;
          return owner;
        },
        listen: async () => {},
      },
      async () => {
        throw Error("unexpected lookup");
      },
    );
    await withAdmittedProjection(
      workspace,
      dm.address,
      async (projection) => {
        const plan = materializeWorkspace(projection);
        expect(plan.readableConversationIds).toEqual(scenario === "public" ? ["D1", "C2"] : ["D1"]);
        const grant = broker.owner(dm.key, {
          projection,
          conversationId: "D1",
          mounts: [...plan.mounts],
        });
        expect(grant).toBe(scenario === "private" ? owner : undefined);
        expect(lookups).toBe(scenario === "private" ? 1 : 0);
        const run = await new ActorExecutionResolver(undefined).resolve({
          address: dm.address,
          userId: "peer",
          projection,
        });
        try {
          expect(run.projection.promptSources.personalGitRestrictedBySnapshots).toBe(
            scenario !== "private",
          );
        } finally {
          run.release();
        }
      },
      snapshots,
    );
    if (scenario === "no-verifier") expect(calls).toBe(0);
    else expect(calls).toBeGreaterThan(0);
  },
);

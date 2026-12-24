import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { officeInstallations } from "../office/installations.js";
import { materializeWorkspace } from "../office/projection.js";
import type { Office, WorkspaceProjection } from "../office/types.js";
import { GithubComputerProvisioning } from "../sandbox/github-provisioning.js";
import { installSessionStorage } from "../sessions/session-store.js";
import { withAdmittedProjection } from "./fixtures/admitted-projection.js";
import { publicOccurrenceFixture } from "./fixtures/public-occurrence.js";
import { createWorkspace } from "./workspace-fixture.js";

function installation() {
  const base = mkdtempSync(join(tmpdir(), "mikan-isolation-"));
  onTestFinished(() => rmSync(base, { recursive: true, force: true }));
  const paths = { root: join(base, "work"), stateDir: join(base, "state") };
  const boot = () => {
    const workspace = createWorkspace(paths);
    return { workspace, installations: officeInstallations(workspace, installSessionStorage) };
  };
  return { boot, paths };
}

function markLegacyPublic(office: Office) {
  office.ensure();
  mkdirSync(office.stateDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(office.stateDir, "channel-kind"), "public_channel\n", { mode: 0o600 });
  writeFileSync(join(office.dir, "report"), "from another channel");
}

test.each(["direct", "shared"] as const)(
  "%s work mounts its own files and installation knowledge, never another channel",
  async (kind) => {
    const { workspace, installations } = installation().boot();
    const ingress = publicOccurrenceFixture(() => true, installations, "acme");
    for (const id of ["C2", "C3"]) {
      await ingress.receipt(id, "1")();
      markLegacyPublic(workspace.office({ platform: "slack", conversationId: id }));
    }
    const own = workspace.office({
      platform: "slack",
      conversationId: kind === "direct" ? "D1" : "C1",
    });
    const check = vi.fn(async (projection: WorkspaceProjection) => {
      const plan = materializeWorkspace(projection);
      expect(plan.address).toEqual(own.address);
      expect(plan.mounts).toEqual([
        { source: own.dir, target: "/workspace", readOnly: false },
        { source: workspace.memoryPath, target: "/shared/MEMORY.md", readOnly: true },
        { source: workspace.skillsDir, target: "/shared/skills", readOnly: true },
      ]);
      expect(plan.readableConversationIds).toEqual([own.address.conversationId]);
    });
    if (kind === "direct") {
      await withAdmittedProjection(workspace, own.address, check, installations);
    } else {
      await publicOccurrenceFixture(
        () => true,
        installations,
        "acme",
        (turn) => check(turn.context.message.projection!),
      ).receipt("C1", "2")();
    }
    expect(check).toHaveBeenCalledOnce();
  },
);

test("a DM with files and records from an earlier version can use its owner's GitHub; a channel cannot", async () => {
  const { boot, paths } = installation();
  const { workspace, installations } = boot();
  const dm = workspace.office({ platform: "slack", conversationId: "D1" });
  dm.ensure();
  writeFileSync(join(dm.dir, "draft"), "earlier work");
  const registry = join(paths.stateDir, "office-installations");
  writeFileSync(
    join(registry, dm.key),
    JSON.stringify({
      office: dm.address,
      kind: "direct",
      installation: "acme",
      publicSnapshotSeen: true,
      privateWorkspace: "1:2:3",
    }),
    { mode: 0o600 },
  );
  const owner = {
    signal: new AbortController().signal,
    current: () => true,
    linked: () => true,
    grant: async () => undefined,
  };
  const broker = new GithubComputerProvisioning(
    { ownerFor: () => owner, cert: Buffer.alloc(0), listen: async () => {} },
    async () => {
      throw Error("unexpected engine lookup");
    },
    async () => ({ stdout: "" }),
  );
  const ask = (projection: WorkspaceProjection) => {
    const plan = materializeWorkspace(projection);
    return broker.owner(plan.key, {
      projection,
      conversationId: plan.address.conversationId,
      mounts: [...plan.mounts],
    });
  };
  await withAdmittedProjection(
    workspace,
    dm.address,
    async (projection) => expect(ask(projection)).toBe(owner),
    installations,
  );
  const channel = vi.fn(async (projection: WorkspaceProjection) => {
    expect(ask(projection)).toBeUndefined();
  });
  await publicOccurrenceFixture(
    () => true,
    installations,
    "acme",
    (turn) => channel(turn.context.message.projection!),
  ).receipt("C1", "2")();
  expect(channel).toHaveBeenCalledOnce();
  expect(readFileSync(join(dm.dir, "draft"), "utf8")).toBe("earlier work");
});

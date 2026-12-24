import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  renameSync,
  mkdirSync,
  symlinkSync,
  chmodSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test, expect, vi, onTestFinished } from "vitest";
import { createWorkspace } from "./workspace-fixture.js";
import { slackPublicVisibility } from "../adapters/slack/public-visibility.js";
import { installSessionStorage } from "../sessions/session-store.js";
import { publicOfficeSnapshots } from "../office/public-snapshots.js";
import { materializeWorkspace } from "../office/projection.js";
import { withAdmittedProjection } from "./fixtures/admitted-projection.js";
import { GithubComputerProvisioning } from "../sandbox/github-provisioning.js";
import { verifiedComputerAdmission } from "../runtime/live-receipts.js";
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "history-recheck-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const workspace = createWorkspace({ root: join(root, "work"), stateDir: join(root, "state") });
  const address = { platform: "slack", conversationId: "D1" } as const;
  const dm = workspace.office(address);
  const path = join(workspace.stateDir, "office-installations", dm.key);
  const lookup = vi.fn(() => ({
    signal: new AbortController().signal,
    current: () => true,
    grant: async () => undefined,
  }));
  const broker = new GithubComputerProvisioning(
    { ownerFor: lookup, listen: async () => {} },
    async () => {
      throw Error("unexpected engine lookup");
    },
  );
  async function boot() {
    const snapshots = publicOfficeSnapshots(workspace, installSessionStorage);
    snapshots.installSlack(
      await slackPublicVisibility({
        auth: { test: async () => ({ ok: true, team_id: "acme", user_id: "bot" }) },
        conversations: {
          info: async () => {
            throw Error("unexpected lookup");
          },
        },
      }),
    );
    return snapshots;
  }
  const initial = await boot();
  async function check() {
    const view = await boot();
    return withAdmittedProjection(
      workspace,
      address,
      async (projection, journal) => {
        expect(await verifiedComputerAdmission(journal, projection)?.verify()).toBe(true);
        const plan = materializeWorkspace(projection);
        const owner = broker.owner(dm.key, {
          projection,
          mounts: [...plan.mounts],
          conversationId: address.conversationId,
        });
        return [!!owner, view.permitsPersonalGit(address, "acme")];
      },
      view,
    );
  }
  return { dm, address, path, check, initial, lookup, workspace };
}
test.each([
  "old binding",
  "lost binding",
  "existing workspace",
  "state only",
  "registry only",
  "replaced workspace",
])("Slack DM with %s cannot silently gain Git access", async (scenario) => {
  const { dm, address, path, check, lookup } = await fixture();
  if (scenario === "old binding")
    writeFileSync(path, JSON.stringify({ office: address, installation: "acme", kind: "direct" }), {
      mode: 0o600,
    });
  if (scenario === "existing workspace") dm.ensure();
  if (scenario === "registry only") {
    dm.ensure();
    rmSync(dm.dir, { recursive: true });
    rmSync(dm.stateDir, { recursive: true });
  }
  if (scenario === "state only") mkdirSync(dm.stateDir, { recursive: true, mode: 0o700 });
  if (scenario === "lost binding" || scenario === "replaced workspace") {
    expect(await check()).toEqual([true, true]);
    lookup.mockClear();
    if (scenario === "lost binding") rmSync(path);
    else {
      renameSync(dm.dir, dm.dir + "-prior");
      mkdirSync(dm.dir, { mode: 0o700 });
    }
  }
  expect(await check()).toEqual([false, false]);
  expect(lookup).not.toHaveBeenCalled();
});
test.each(["corrupt", "symlink", "wrong mode"])("a %s host record is refused", async (scenario) => {
  const { check, initial, address, path, lookup } = await fixture();
  expect(await check()).toEqual([true, true]);
  lookup.mockClear();
  if (scenario === "corrupt") writeFileSync(path, "{");
  else if (scenario === "symlink") {
    renameSync(path, path + ".old");
    symlinkSync(path + ".old", path);
  } else chmodSync(path, 0o644);
  expect(initial.permitsPersonalGit(address, "acme")).toBe(false);
  await expect(check()).rejects.toThrow();
  expect(lookup).not.toHaveBeenCalled();
});
test("a fresh private workspace survives repeated admission and host registry reopen", async () => {
  const { check, path } = await fixture();
  expect(await check()).toEqual([true, true]);
  const bytes = readFileSync(path);
  expect(await check()).toEqual([true, true]);
  expect(readFileSync(path)).toEqual(bytes);
});

test("a workspace replaced mid-turn invalidates the pending projection and retained Git check", async () => {
  const { dm, address, initial, workspace } = await fixture();
  await withAdmittedProjection(
    workspace,
    address,
    async (projection) => {
      expect(materializeWorkspace(projection).personalGitRestrictedBySnapshots).toBe(false);
      expect(initial.permitsPersonalGit(address, "acme")).toBe(true);
      renameSync(dm.dir, dm.dir + "-original");
      mkdirSync(dm.dir, { mode: 0o700 });
      expect(() => materializeWorkspace(projection)).toThrow(/changed|stale/i);
      expect(initial.permitsPersonalGit(address, "acme")).toBe(false);
    },
    initial,
  );
});

test("guest files cannot establish a trusted workspace or replace existing work during re-admission", async () => {
  const { dm, check, lookup } = await fixture();
  dm.ensure();
  const marker = join(dm.dir, "privateWorkspace");
  writeFileSync(marker, "fixture");
  const draft = join(dm.dir, "draft");
  writeFileSync(draft, "work in progress");
  expect(await check()).toEqual([false, false]);
  expect(await check()).toEqual([false, false]);
  expect(lookup).not.toHaveBeenCalled();
  expect(readFileSync(draft, "utf8")).toBe("work in progress");
  expect(readFileSync(marker, "utf8")).toBe("fixture");
});

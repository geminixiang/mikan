import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  renameSync,
  symlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { expect, test, onTestFinished, vi } from "vitest";
import { createOfficeAddress } from "../office/index.js";
import { materializeWorkspace } from "../office/projection.js";
import { connectOfficeRecords } from "../office/scope.js";
import { installSessionStorage } from "../sessions/session-store.js";
import { DockerContainerManager } from "../sandbox/provisioner.js";
import { ActorExecutionResolver } from "../sandbox/workspace-launch.js";
import { createWorkspace } from "./workspace-fixture.js";
import { TEST_CONTEXT } from "./tool-api.js";

function fixture() {
  const root = mkdtempSync(join(homedir(), ".mikan-personal-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const workspace = createWorkspace({ root: join(root, "work"), stateDir: join(root, "state") });
  const id = randomUUID(),
    key = `personal-${id}`,
    source = join(workspace.root, key);
  mkdirSync(source, { mode: 0o700 });
  const slack = createOfficeAddress("slack", "D1"),
    telegram = createOfficeAddress("telegram", "123");
  for (const address of [slack, telegram]) {
    const office = workspace.office(address);
    office.ensure();
    writeFileSync(join(office.dir, "old"), address.platform);
  }
  const first = {},
    second = {},
    group = {},
    unlinked = {};
  const links = new Map<object, Readonly<{ id: string }>>([
    [first, { id }],
    [second, { id }],
    [group, { id }],
  ]);
  const enter = connectOfficeRecords(
    (record: object) => ({
      office: record === second ? telegram : slack,
      kind: record === group ? "shared" : "direct",
      occurrence: "1",
      personalComputer: links.get(record),
    }),
    {
      workspace,
      stateDir: workspace.stateDir,
      install: installSessionStorage,
    },
  );
  return { enter, first, second, group, unlinked, links, key, source, workspace, slack, telegram };
}

test("only admitted DMs share the pinned computer; chat and old files stay with their offices", async () => {
  const f = fixture();
  for (const [record, address] of [
    [f.first, f.slack],
    [f.second, f.telegram],
  ] as const) {
    await f.enter(record, async (scope) => {
      const plan = materializeWorkspace(scope.workspaceProjection());
      expect(plan.address).toEqual(address);
      expect(plan.mounts).toEqual([
        { source: f.source, target: `/workspace/${f.key}`, readOnly: false },
      ]);
      await scope.chat.append({ text: address.platform });
      expect((await scope.chat.read({ offset: 0, limit: 10 })).map((row) => row.text)).toEqual([
        address.platform,
      ]);
      expect(readFileSync(join(f.workspace.office(address).dir, "old"), "utf8")).toBe(
        address.platform,
      );
    });
  }
  await expect(f.enter(f.group, () => true)).rejects.toThrow(/personal/i);
  await f.enter(f.unlinked, (scope) =>
    expect(materializeWorkspace(scope.workspaceProjection()).mounts[0]?.source).toBe(
      f.workspace.office(f.slack).dir,
    ),
  );
  await f.enter(f.first, (scope) => {
    const p = scope.workspaceProjection();
    const grant = f.links.get(f.first);
    if (!grant) throw Error("missing fixture grant");
    f.links.delete(f.first);
    expect(() => materializeWorkspace(p)).toThrow();
    f.links.set(f.first, { id: grant.id });
    expect(() => materializeWorkspace(p)).toThrow();
  });
  f.links.set(f.first, { id: "../escape" });
  await expect(f.enter(f.first, () => true)).rejects.toThrow(/personal/i);
});

test("switching the pinned project to a legacy office cannot redirect the next use", async () => {
  const f = fixture();
  await f.enter(f.first, (scope) => {
    const projection = scope.workspaceProjection();
    materializeWorkspace(projection);
    renameSync(f.source, `${f.source}-saved`);
    symlinkSync(f.workspace.office(f.slack).dir, f.source);
    expect(() => materializeWorkspace(projection)).toThrow(/stale/i);
  });
  await expect(f.enter(f.second, () => true)).rejects.toThrow();
});

test("personal launch has no office credential grant, conversation label or desktop permission", async () => {
  const f = fixture();
  const manager = new DockerContainerManager("fixture", { engine: "fixture" });
  const provision = vi.spyOn(manager, "provision").mockResolvedValue("fixture");
  const resolver = new ActorExecutionResolver(manager);
  await f.enter(f.first, async (scope) => {
    const address = scope.officeView().address,
      projection = scope.workspaceProjection();
    await expect(resolver.prepare({ address, projection })).rejects.toThrow(/desktop/);
    const session = resolver.session(address, manager);
    try {
      await session.resolveForRun(projection);
      expect(provision).toHaveBeenCalledTimes(1);
      expect(provision).toHaveBeenCalledWith(f.key, {
        mounts: [{ source: f.source, target: `/workspace/${f.key}`, readOnly: false }],
        projection: undefined,
        conversationId: undefined,
      });
      f.links.delete(f.first);
      expect((await session.env()?.exec("true", undefined, TEST_CONTEXT))?.ok).toBe(false);
    } finally {
      session.endRun();
    }
  });
});

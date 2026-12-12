import { withAdmittedProjection } from "./fixtures/admitted-projection.js";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createGlobalSettingsFile } from "../settings/index.js";
import { DockerContainerManager } from "../sandbox/provisioner.js";
import { ActorExecutionResolver } from "../sandbox/workspace-launch.js";
import { createOfficeAddress, createWorkspace, officeKey } from "../office/index.js";
import { recordPlatformChannelKind } from "../office/projection.js";

const C123_OFFICE = officeKey(createOfficeAddress("slack", "C123"));

describe("ActorExecutionResolver", () => {
  let stateDir: string;
  let workspaceDir: string;

  const workspace = () => createWorkspace({ root: workspaceDir, stateDir });

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), "mikan-execution-resolver-"));
    workspaceDir = join(stateDir, "workspace");
    mkdirSync(workspaceDir, { recursive: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (existsSync(stateDir)) {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("session sandbox refuses a foreign admitted projection and retires its environment and limit authority", async () => {
    const address = createOfficeAddress("slack", "C123");
    const manager = new DockerContainerManager("fixture");
    const status = vi.spyOn(manager, "getLimitStatus");
    const execution = new ActorExecutionResolver(manager, workspace()).session(address, manager);
    await withAdmittedProjection(
      workspace(),
      createOfficeAddress("slack", "C-other"),
      async (projection) => {
        await expect(execution.resolveForRun(projection)).rejects.toThrow(/foreign/i);
        expect(() => execution.resources.getLimitStatus()).toThrow();
      },
    );
    await withAdmittedProjection(workspace(), address, async (projection) => {
      await execution.resolveForRun(projection);
      expect(execution.env()).toBeDefined();
      execution.resources.getLimitStatus();
      expect(status).toHaveBeenCalledWith(C123_OFFICE);
      execution.endRun();
      expect(execution.env()).toBeUndefined();
      expect(() => execution.resources.getLimitStatus()).toThrow();
    });
  });

  test("an address without an admitted projection cannot create a foreground or job environment", async () => {
    createGlobalSettingsFile(stateDir);
    const resolver = new ActorExecutionResolver(undefined, workspace());
    await expect(
      resolver.resolve({ userId: "U1", address: createOfficeAddress("slack", "C123") }),
    ).rejects.toThrow(/projection/i);
    expect(existsSync(join(workspaceDir, C123_OFFICE))).toBe(false);
  });

  test("engine job create uses the captured Office plan and refuses reuse after foreground exit", async () => {
    createGlobalSettingsFile(stateDir);
    const id = "b".repeat(64);
    const calls: string[][] = [];
    const manager = new DockerContainerManager("fixture", {
      engine: "docker",
      execFileImpl: async (_, args) => {
        calls.push(args);
        return { stdout: args[0] === "create" ? id : args[0] === "wait" ? "0" : "" };
      },
    });
    const work = {};
    const complete = vi.fn(() => true);
    const lease = await withAdmittedProjection(
      workspace(),
      createOfficeAddress("slack", "C123"),
      async (projection) => {
        const opened = manager.projectedJobs(projection, {
          work,
          currentWork: async () => work,
          register: () => ({ complete }),
        });
        await opened.lease.startJob("printf ok");
        return opened;
      },
    );
    const create = calls.find((args) => args[0] === "create");
    expect(create).toContain(`${join(workspaceDir, C123_OFFICE)}:/workspace/${C123_OFFICE}`);
    expect(create).not.toContain("--volumes-from");
    expect(create?.slice(-5)).toEqual(["--entrypoint", "sh", "fixture", "-c", "printf ok"]);
    await expect(lease.lease.startJob("printf stale")).rejects.toThrow();
    expect(calls.filter((args) => args[0] === "create")).toHaveLength(1);
  });

  test("a legacy full override never escalates to a workspace-root mount", async () => {
    createGlobalSettingsFile(stateDir);
    const conversationDir = join(workspaceDir, C123_OFFICE);
    mkdirSync(conversationDir, { recursive: true });
    writeFileSync(
      join(conversationDir, "settings.json"),
      JSON.stringify({ sandbox: { image: { workspaceMount: "full" } } }),
      "utf-8",
    );
    const resolver = new ActorExecutionResolver(undefined, workspace());

    const decision = await withAdmittedProjection(
      workspace(),
      createOfficeAddress("slack", "C123"),
      (projection) =>
        resolver.resolve({
          userId: "U123",
          address: createOfficeAddress("slack", "C123"),
          projection,
        }),
    );
    expect(decision.projection.mounts.some((mount) => mount.source === workspaceDir)).toBe(false);
  });

  test("fails closed when conversation settings are malformed", async () => {
    createGlobalSettingsFile(stateDir);
    const settingsDir = join(stateDir, "conversations", C123_OFFICE);
    mkdirSync(settingsDir, { recursive: true });
    writeFileSync(join(settingsDir, "settings.json"), "{ invalid json }", "utf-8");
    const resolver = new ActorExecutionResolver(undefined, workspace());

    await expect(
      withAdmittedProjection(workspace(), createOfficeAddress("slack", "C123"), (projection) =>
        resolver.resolve({
          userId: "U123",
          address: createOfficeAddress("slack", "C123"),
          projection,
        }),
      ),
    ).rejects.toThrow(/Malformed settings file/);
  });

  test("rejects path-bearing conversation ids before reading or creating directories", () => {
    createGlobalSettingsFile(stateDir);
    const resolver = new ActorExecutionResolver(undefined, workspace());

    for (const conversationId of [
      "",
      ".",
      "..",
      "../events",
      "/tmp/escape",
      "nested/id",
      "nested\\id",
    ]) {
      expect(() =>
        resolver.resolve({
          userId: "U123",
          address: createOfficeAddress("slack", conversationId),
        }),
      ).toThrow(/Conversation id|Unsupported platform/);
    }
  });

  test("materializes the conversation office directory on resolve", async () => {
    createGlobalSettingsFile(stateDir);
    const resolver = new ActorExecutionResolver(undefined, workspace());

    const decision = await withAdmittedProjection(
      workspace(),
      createOfficeAddress("slack", "C123"),
      (projection) =>
        resolver.resolve({
          userId: "U123",
          address: createOfficeAddress("slack", "C123"),
          projection,
        }),
    );

    expect(decision.pathContext).toMatchObject({
      hostWorkspaceRoot: workspaceDir,
      runtimeWorkspaceRoot: "/workspace",
    });
    expect(decision.projection).toMatchObject({ visibility: "private", source: "unknown" });
    expect(existsSync(join(workspaceDir, C123_OFFICE))).toBe(true);
  });

  test("recreates a deleted private conversation directory on the next projection", async () => {
    createGlobalSettingsFile(stateDir);
    const resolver = new ActorExecutionResolver(undefined, workspace());
    const context = { userId: "U123", address: createOfficeAddress("slack", "C123") } as const;

    const admit = () =>
      withAdmittedProjection(workspace(), context.address, (projection) =>
        resolver.resolve({ ...context, projection }),
      );
    await admit();
    rmSync(join(workspaceDir, C123_OFFICE), { recursive: true });
    await admit();

    expect(existsSync(join(workspaceDir, C123_OFFICE))).toBe(true);
  });

  test("allows image mode for a platform-derived private channel", async () => {
    createGlobalSettingsFile(stateDir);
    const currentWorkspace = workspace();
    const address = createOfficeAddress("slack", "C123");
    recordPlatformChannelKind(currentWorkspace.office(address), "private_channel");
    const resolver = new ActorExecutionResolver(undefined, currentWorkspace);

    await expect(
      withAdmittedProjection(currentWorkspace, address, (projection) =>
        resolver.resolve({ userId: "U123", address, projection }),
      ),
    ).resolves.toBeDefined();
  });
});

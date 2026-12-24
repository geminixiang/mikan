import { TEST_CONTEXT } from "./tool-api.js";
import { withAdmittedProjection } from "./fixtures/admitted-projection.js";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createGlobalSettingsFile } from "../settings/index.js";
import { DockerContainerManager } from "../sandbox/provisioner.js";
import { ActorExecutionResolver } from "../sandbox/workspace-launch.js";
import { createOfficeAddress, officeKey } from "../office/index.js";
import { recordPlatformChannelKind } from "../office/projection.js";
import { createWorkspace, settingsStore } from "./workspace-fixture.js";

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
    const manager = new DockerContainerManager("fixture", { engine: "fixture" });
    vi.spyOn(manager, "provision").mockResolvedValue("fixture");
    const status = vi.spyOn(manager, "getLimitStatus");
    const execution = new ActorExecutionResolver(manager).session(address, manager);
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

  test("release revokes only the captured foreground environment, even while its Office projection is still live", async () => {
    const address = createOfficeAddress("slack", "C123"),
      manager = new DockerContainerManager("fixture", { engine: "fixture" });
    const provision = vi
      .spyOn(manager, "provision")
      .mockRejectedValue(Error("fixture reached engine"));
    const resolver = new ActorExecutionResolver(manager);
    await withAdmittedProjection(workspace(), address, async (projection) => {
      const actor = { address, projection, userId: "U1" };
      const a = await resolver.resolve(actor),
        b = await resolver.resolve(actor);
      const retained = a.env.exec.bind(a.env);
      await a.release();
      const denied = await retained("true", undefined, TEST_CONTEXT);
      expect(denied.ok).toBe(false);
      expect(provision).not.toHaveBeenCalled();
      await b.env.exec("true", undefined, TEST_CONTEXT);
      expect(provision).toHaveBeenCalledTimes(1);
      await b.release();
      const session = resolver.session(address, manager);
      await expect(session.resolveForRun(projection)).rejects.toThrow("needs maintenance");
      expect(session.env()).toBeUndefined();
      provision.mockResolvedValue("fixture");
      await session.resolveForRun(projection);
      const old = session.env()!;
      await session.resolveForRun(projection);
      await old.exec("true", undefined, TEST_CONTEXT);
      expect(provision).toHaveBeenCalledTimes(4);
      const next = session.env()!;
      session.endRun();
      await next.exec("true", undefined, TEST_CONTEXT);
      expect(provision).toHaveBeenCalledTimes(4);
    });
  });

  test("an address without an admitted projection cannot create a foreground or job environment", async () => {
    createGlobalSettingsFile(settingsStore(stateDir));
    const resolver = new ActorExecutionResolver(undefined);
    await expect(
      resolver.resolve({ userId: "U1", address: createOfficeAddress("slack", "C123") }),
    ).rejects.toThrow(/projection/i);
    expect(existsSync(join(workspaceDir, C123_OFFICE))).toBe(false);
  });

  test("engine job create uses the captured Office plan and refuses reuse after foreground exit", async () => {
    createGlobalSettingsFile(settingsStore(stateDir));
    const id = "b".repeat(64);
    const calls: string[][] = [],
      engines: string[] = [];
    let selected = "original-engine";
    const manager = new DockerContainerManager("fixture", {
      execFileImpl: async (engine, args) => {
        engines.push(engine);
        calls.push(args);
        if (args[0] === "create") selected = "replacement-engine";
        return { stdout: args[0] === "create" ? id : args[0] === "wait" ? "0" : "" };
      },
    });
    vi.spyOn(manager, "engine", "get").mockImplementation(() => selected);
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
    expect(create).toContain(`${join(workspaceDir, C123_OFFICE)}:/workspace`);
    expect(create).not.toContain("--volumes-from");
    expect(create?.slice(-5)).toEqual(["--entrypoint", "sh", "fixture", "-c", "printf ok"]);
    await expect(lease.lease.startJob("printf stale")).rejects.toThrow();
    expect(calls.filter((args) => args[0] === "create")).toHaveLength(1);
    expect(new Set(engines)).toEqual(new Set(["original-engine"]));
  });

  test("a legacy full override never escalates to a workspace-root mount", async () => {
    createGlobalSettingsFile(settingsStore(stateDir));
    const conversationDir = join(workspaceDir, C123_OFFICE);
    mkdirSync(conversationDir, { recursive: true });
    writeFileSync(
      join(conversationDir, "settings.json"),
      JSON.stringify({ sandbox: { image: { workspaceMount: "full" } } }),
      "utf-8",
    );
    const resolver = new ActorExecutionResolver(undefined);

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
    expect(decision.projection).not.toHaveProperty("mounts");
    expect(JSON.stringify(decision.projection)).not.toContain(workspaceDir);
  });

  test("fails closed when conversation settings are malformed", async () => {
    createGlobalSettingsFile(settingsStore(stateDir));
    const settingsDir = join(stateDir, "conversations", C123_OFFICE);
    mkdirSync(settingsDir, { recursive: true });
    writeFileSync(join(settingsDir, "settings.json"), "{ invalid json }", "utf-8");
    const resolver = new ActorExecutionResolver(undefined);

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
    createGlobalSettingsFile(settingsStore(stateDir));
    const resolver = new ActorExecutionResolver(undefined);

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
    createGlobalSettingsFile(settingsStore(stateDir));
    const resolver = new ActorExecutionResolver(undefined);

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

    expect(decision.pathContext).toEqual({
      runtimeWorkspaceRoot: "/workspace",
      runtimeSharedRoot: "/shared",
    });
    expect(decision.projection).toMatchObject({ visibility: "private", source: "unknown" });
    expect(existsSync(join(workspaceDir, C123_OFFICE))).toBe(true);
  });

  test("recreates a deleted private conversation directory on the next projection", async () => {
    createGlobalSettingsFile(settingsStore(stateDir));
    const resolver = new ActorExecutionResolver(undefined);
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
    createGlobalSettingsFile(settingsStore(stateDir));
    const currentWorkspace = workspace();
    const address = createOfficeAddress("slack", "C123");
    recordPlatformChannelKind(currentWorkspace.office(address), "private_channel");
    const resolver = new ActorExecutionResolver(undefined);

    await expect(
      withAdmittedProjection(currentWorkspace, address, (projection) =>
        resolver.resolve({ userId: "U123", address, projection }),
      ),
    ).resolves.toBeDefined();
  });
});

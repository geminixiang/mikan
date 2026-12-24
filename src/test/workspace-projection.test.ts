import { withAdmittedProjection } from "./fixtures/admitted-projection.js";
import { lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createGlobalSettingsFile } from "../settings/index.js";
import { materializeWorkspace } from "../office/projection.js";
import { createOfficeAddress, officeKey } from "../office/index.js";
import type { Office, Workspace } from "../office/types.js";
import { createWorkspace, settingsStore } from "./workspace-fixture.js";

const address = createOfficeAddress("slack", "C123");
const officeSegment = officeKey(address);

describe("workspace office projection", () => {
  let stateDir: string;
  let workspaceDir: string;
  let workspace: Workspace;
  let office: Office;

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), "mikan-office-projection-"));
    workspaceDir = join(stateDir, "workspace");
    mkdirSync(workspaceDir, { recursive: true });
    createGlobalSettingsFile(settingsStore(stateDir));
    workspace = createWorkspace({ root: workspaceDir, stateDir });
    office = workspace.office(address);
  });

  const project = () =>
    withAdmittedProjection(workspace, address, async (handle) => materializeWorkspace(handle));

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(stateDir, { recursive: true, force: true });
  });

  test("a caller with an office address cannot request a host mount plan", async () => {
    const api = await import("../office/projection.js");
    expect(api).not.toHaveProperty("resolveWorkspaceProjection");
    expect(() => Reflect.apply(api.materializeWorkspace, undefined, [office])).toThrow(
      /unregistered/i,
    );
  });

  test("materializes the office directory and shared roots with the expected types", async () => {
    await project();
    expect(lstatSync(join(workspaceDir, officeSegment)).isDirectory()).toBe(true);
    expect(lstatSync(join(workspaceDir, "MEMORY.md")).isFile()).toBe(true);
    expect(lstatSync(join(workspaceDir, "skills")).isDirectory()).toBe(true);
  });

  test("recreates missing shared roots with their required types", async () => {
    await project();
    rmSync(join(workspaceDir, "MEMORY.md"));
    rmSync(join(workspaceDir, "skills"), { recursive: true });
    await project();

    expect(lstatSync(join(workspaceDir, "MEMORY.md")).isFile()).toBe(true);
    expect(lstatSync(join(workspaceDir, "skills")).isDirectory()).toBe(true);
  });

  test.each([
    ["workspace root symlink", (root: string) => symlinkSync(root, join(root, "skills"))],
    ["conversation symlink", (root: string) => symlinkSync(root, join(root, officeSegment))],
    ["conversation file", (root: string) => writeFileSync(join(root, officeSegment), "wrong")],
  ])("rejects a suspicious %s", async (_label, arrange) => {
    arrange(workspaceDir);
    await expect(project()).rejects.toThrow(/directory|ENOTDIR|ELOOP/i);
  });

  test("rejects a wrong-type shared memory root", async () => {
    mkdirSync(join(workspaceDir, "MEMORY.md"));
    await expect(project()).rejects.toThrow(/Unsafe projection source/);
  });

  test.each(["", ".", "..", "../public", "nested/id", "nested\\id", "nul\0id"])(
    "rejects unsafe conversation id %j",
    (id) => {
      expect(() => workspace.office(createOfficeAddress("slack", id))).toThrow(/Conversation id/);
    },
  );
});

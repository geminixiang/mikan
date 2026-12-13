import { withAdmittedProjection } from "./fixtures/admitted-projection.js";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ActorExecutionResolver } from "../sandbox/workspace-launch.js";
import type { DockerContainerManager } from "../sandbox/provisioner.js";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createOfficeAddress, officeKey } from "../office/index.js";
import { createWorkspace } from "./workspace-fixture.js";

const D123_OFFICE = officeKey(createOfficeAddress("slack", "D123"));

describe("ActorExecutionResolver image mode", () => {
  let tmpDir: string;

  const workspace = () => createWorkspace({ root: tmpDir, stateDir: tmpDir });

  beforeEach(() => {
    tmpDir = join(tmpdir(), `mikan-image-vault-test-${Date.now()}-${Math.random()}`);
    mkdirSync(join(tmpDir, "vaults"), { recursive: true });
    writeFileSync(
      join(tmpDir, "settings.json"),
      JSON.stringify({
        llm: { provider: "anthropic", model: "claude-sonnet-4-6", thinkingLevel: "off" },
      }),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (existsSync(tmpDir)) rmSync(tmpDir, { recursive: true, force: true });
  });

  test.each([
    ["a conversation", undefined],
    ["a retired full override", JSON.stringify({ sandbox: { image: { workspaceMount: "full" } } })],
  ])(
    "provisions %s with the uniform office mounts and no credential mount",
    async (_case, settings) => {
      if (settings) {
        mkdirSync(join(tmpDir, D123_OFFICE), { recursive: true });
        writeFileSync(join(tmpDir, D123_OFFICE, "settings.json"), `${settings}\n`);
      }
      const provision = vi
        .fn<DockerContainerManager["provision"]>()
        .mockRejectedValue(new Error("provisioning stops the call before docker runs"));
      const resolver = new ActorExecutionResolver({ provision, markUsed: () => {} });

      await withAdmittedProjection(
        workspace(),
        createOfficeAddress("slack", "D123"),
        async (projection) => {
          const decision = await resolver.resolve({
            projection,
            userId: "U123",
            address: createOfficeAddress("slack", "D123"),
          });
          const ran = await decision.env.exec("pwd", undefined, BACKGROUND_CONTEXT);
          expect(ran.ok ? "ran" : ran.error.message).toBe(
            "This conversation's computer needs maintenance by the operator before it can run. Tell the operator which platform you used and when this happened.",
          );

          expect(provision.mock.calls[0]?.[1]?.projection).toBe(projection);
          expect(provision).toHaveBeenCalledWith(D123_OFFICE, {
            projection,
            conversationId: "D123",
            mounts: [
              {
                source: join(tmpDir, D123_OFFICE),
                target: `/workspace/${D123_OFFICE}`,
                readOnly: false,
              },
              { source: join(tmpDir, "MEMORY.md"), target: "/workspace/MEMORY.md", readOnly: true },
              { source: join(tmpDir, "skills"), target: "/workspace/skills", readOnly: true },
            ],
          });
          expect(decision.env.id).toMatch(/^sandbox:[a-f0-9]{64}$/);
          expect(decision.env.cwd).toBe(`/workspace/${D123_OFFICE}`);
        },
      );
    },
  );
});

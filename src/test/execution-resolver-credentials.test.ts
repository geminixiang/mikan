import { withAdmittedProjection } from "./fixtures/admitted-projection.js";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const executions = vi.hoisted(
  () => [] as Array<{ container: string; env: Record<string, string> | undefined }>,
);
vi.mock("../sandbox/container.js", () => ({
  createContainerExecutionEnv: (options: { container: string; env?: Record<string, string> }) => {
    executions.push({ container: options.container, env: options.env });
    return {};
  },
}));

const { ActorExecutionResolver } = await import("../sandbox/workspace-launch.js");
const { scrubRunCredentials } = await import("../harness/execution-resolver.js");
const { createOfficeAddress, officeKey } = await import("../office/index.js");
const { createWorkspace } = await import("./workspace-fixture.js");
const { identityFixture } = await import("./identity-fixture.js");

const CHANNEL = createOfficeAddress("slack", "C1");
const DM = createOfficeAddress("slack", "D1");

describe("ActorExecutionResolver gives no run any credential", () => {
  let stateDir: string;

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), "mikan-resolver-credentials-"));
    mkdirSync(join(stateDir, "workspace"), { recursive: true });
    for (const vault of [officeKey(DM), "shared/team"]) {
      mkdirSync(join(stateDir, "vaults", vault), { recursive: true });
      writeFileSync(join(stateDir, "vaults", vault, "env"), "GH_TOKEN=legacy-token\n");
    }
    writeFileSync(
      join(stateDir, "settings.json"),
      JSON.stringify({ sandbox: { defaultSharedVault: "team" } }),
    );
    executions.length = 0;
  });

  afterEach(() => rmSync(stateDir, { recursive: true, force: true }));

  const resolver = () => new ActorExecutionResolver(undefined);
  const owner = identityFixture().person("slack", "U1");

  test.each([
    [
      "the owner's own DM run",
      { userId: "U1", address: DM, personal: { vaultKey: officeKey(DM), owner } },
    ],
    ["a channel run", { userId: "U1", address: CHANNEL }],
  ])(
    "%s runs in the office container with no environment, despite legacy grants",
    async (_case, actor) => {
      await withAdmittedProjection(
        createWorkspace({ root: join(stateDir, "workspace"), stateDir }),
        actor.address,
        async (projection) => {
          const decision = await resolver().resolve({ ...actor, projection });
          expect(decision).not.toHaveProperty("jobEnv");

          expect(executions).toEqual([
            { container: `mikan-sandbox-${officeKey(actor.address)}`, env: undefined },
          ]);
          expect(existsSync(join(stateDir, "run-credentials"))).toBe(false);
          decision.release();
        },
      );
    },
  );

  test("startup does not scrub through a linked credential directory", () => {
    const workspace = join(stateDir, "workspace");
    const office = join(workspace, "office");
    mkdirSync(office);
    writeFileSync(join(office, "keep"), "synthetic");
    symlinkSync(workspace, join(stateDir, "run-credentials"));
    expect(() => scrubRunCredentials(stateDir)).toThrow(/symbolic link/);
    expect(readdirSync(office)).toEqual(["keep"]);
  });

  test("startup still scrubs credential files staged by an earlier version", () => {
    const staged = join(stateDir, "run-credentials", "slack-d1-abc", "run-1");
    mkdirSync(staged, { recursive: true });
    writeFileSync(join(staged, "gcloud-adc.json"), "{}");

    scrubRunCredentials(stateDir);

    expect(readdirSync(join(stateDir, "run-credentials", "slack-d1-abc"))).toEqual([]);
  });
});

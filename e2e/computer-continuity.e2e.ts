import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, onTestFinished, test } from "vitest";
import { officeInstallations } from "../src/office/installations.js";
import { DockerContainerManager } from "../src/sandbox/provisioner.js";
import { ActorExecutionResolver } from "../src/sandbox/workspace-launch.js";
import { installSessionStorage } from "../src/sessions/session-store.js";
import { withAdmittedProjection } from "../src/test/fixtures/admitted-projection.js";
import { publicOccurrenceFixture } from "../src/test/fixtures/public-occurrence.js";
import { TEST_CONTEXT } from "../src/test/tool-api.js";
import { createWorkspace } from "../src/test/workspace-fixture.js";

const runEngine = promisify(execFile);
const image = process.env.MIKAN_TEST_SANDBOX_IMAGE ?? "mikan-sandbox:local-arm64";

test("a DM keeps its computer and installed software while a public channel changes files", async () => {
  const root = mkdtempSync(
    join(realpathSync(process.env.MIKAN_TEST_FIXTURE_ROOT ?? process.cwd()), ".mikan-guest-"),
  );
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const paths = { root: join(root, "work"), stateDir: join(root, "state") };
  const address = {
    platform: "slack",
    conversationId: `D${randomUUID().replaceAll("-", "").toUpperCase()}`,
  } as const;
  const manager = new DockerContainerManager(image, {
    execFileImpl: (file, args) => {
      if (args[0] === "pull") throw Error("Requires a cached sandbox image");
      return runEngine(file, args);
    },
  });
  const key = createWorkspace(paths).office(address).key;
  onTestFinished(async () => {
    await runEngine(manager.engine, ["rm", "-f", DockerContainerManager.containerName(key)]);
    await runEngine(manager.engine, ["network", "rm", DockerContainerManager.networkName(key)]);
  });

  async function turn(ts: string, command: string) {
    const workspace = createWorkspace(paths);
    const installations = officeInstallations(workspace, installSessionStorage);
    await publicOccurrenceFixture(() => true, installations, "acme").receipt("C-public", ts)();
    const channel = workspace.office({ platform: "slack", conversationId: "C-public" });
    writeFileSync(join(channel.dir, "report"), ts);
    return withAdmittedProjection(
      workspace,
      address,
      async (projection) => {
        const execution = new ActorExecutionResolver(manager).session(address, manager);
        await execution.resolveForRun(projection);
        try {
          let output = "";
          const result = await execution
            .env()!
            .exec(command, { onOutput: (text) => (output += text) }, TEST_CONTEXT);
          if (!result.ok) throw result.error;
          const { stdout } = await runEngine(manager.engine, [
            "inspect",
            "-f",
            "{{.Id}}",
            DockerContainerManager.containerName(key),
          ]);
          return { output: output.trim(), id: stdout.trim() };
        } finally {
          execution.endRun();
        }
      },
      installations,
      "peer",
      undefined,
    );
  }

  const first = await turn("101.1", "echo installed > /root/tool; echo draft > note; ls /shared");
  expect(first.output.split("\n").toSorted()).toEqual(["MEMORY.md", "skills"]);
  const second = await turn("102.1", "cat /root/tool note");
  expect(second.output).toBe("installed\ndraft");
  expect(second.id).toBe(first.id);
  expect(readFileSync(join(createWorkspace(paths).office(address).dir, "note"), "utf8")).toBe(
    "draft\n",
  );
});

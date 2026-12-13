import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test, expect, onTestFinished } from "vitest";

test("packed CLI: two people get DM answers after one setup without exported tokens", () => {
  const root = mkdtempSync(
    join(realpathSync(process.env.MIKAN_TEST_FIXTURE_ROOT ?? process.cwd()), ".mikan-install-"),
  );
  const home = join(root, "home");
  mkdirSync(home, { mode: 0o700 });
  const engine = process.env.CONTAINER_ENGINE ?? "docker";
  onTestFinished(() => {
    const owner = createHash("sha256")
      .update(join(home, ".mikan", "workspace"))
      .digest("hex");
    for (const [list, remove] of [
      [
        ["ps", "-aq"],
        ["rm", "-f"],
      ],
      [
        ["network", "ls", "-q"],
        ["network", "rm"],
      ],
    ] as const) {
      const ids = execFileSync(engine, [...list, "--filter", "label=mikan.workspace=" + owner], {
        encoding: "utf8",
      }).trim();
      if (ids) execFileSync(engine, [...remove, ...ids.split(/\s+/)]);
    }
    rmSync(root, { recursive: true, force: true });
  });
  const tar = execFileSync("npm", ["pack", "--silent", "--pack-destination", root], {
    encoding: "utf8",
  }).trim();
  execFileSync("npm", [
    "install",
    "-g",
    "--prefix",
    root,
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    join(root, tar),
  ]);
  const image = process.env.MIKAN_TEST_SANDBOX_IMAGE ?? "mikan-sandbox:local-arm64";
  const cli = join(root, "bin", "mikan");
  const run = (args: string[], containerEngine = engine) =>
    spawnSync(cli, args, {
      encoding: "utf8",
      timeout: 60000,
      env: {
        HOME: home,
        PATH: process.env.PATH,
        DOCKER_HOST: process.env.DOCKER_HOST,
        CONTAINER_ENGINE: containerEngine,
        MIKAN_TEST_SANDBOX_IMAGE: image,
        NODE_OPTIONS: "--import=./e2e/first-dm.mjs",
      },
    });
  const version = run(["--version"]);
  expect(version.status, version.stderr).toBe(0);
  expect(tar).toBe("geminixiang-mikan-" + version.stdout.trim() + ".tgz");
  const setup = run(["onboard"]);
  expect(setup.status, setup.stderr).toBe(0);
  expect(setup.stdout).toMatch(
    /Step 1.*chat adapter[\s\S]*Step 2.*LLM provider[\s\S]*Step 3.*sandbox image/,
  );
  const command = setup.stdout.split("\n").find((line) => line.startsWith("mikan --env-file "));
  expect(command).toBe("mikan --env-file ~/.mikan/mikan.env --sandbox=oci:" + image);
  const args = command!
    .split(" ")
    .slice(1)
    .map((arg) => arg.replace(/^~/, home));
  const broken = run(args, "missing-engine");
  expect(broken.status).toBe(1);
  expect(broken.stderr).toContain("missing-engine info");
  expect(broken.stdout).not.toContain("Telegram bot started");
  const daemon = run(args);
  expect(daemon.status, daemon.stderr + daemon.stdout).toBe(0);
  expect(daemon.stdout).toMatch(/Workspace write\/read check passed[\s\S]*Telegram bot started/);
  expect(daemon.stdout, daemon.stderr).toContain("Model received first DM with saved key");
  const peers = new Set(
    Array.from(daemon.stdout.matchAll(/DM reply: (\d+) .*First answer/g), (match) => match[1]),
  );
  expect(peers.size).toBe(2);
  const costs = daemon.stdout.split("\n").filter((line) => line.includes("Model costs:"));
  expect(costs).toHaveLength(1);
  expect(costs[0]).toContain("the configured model account pays");
  expect(costs[0]).toContain("Telegram: anyone who can DM the bot or mention it in a group");
  expect(costs[0]).not.toMatch(/Slack|Discord|GitHub/);
  expect(daemon.stdout + daemon.stderr + setup.stdout).not.toContain("example-saved-key");
});

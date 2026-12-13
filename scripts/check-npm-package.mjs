import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));
const tempDir = mkdtempSync(join(realpathSync(tmpdir()), "mikan-package-check-"));
const npm = process.platform === "win32" ? "npm.cmd" : "npm";

try {
  const packResult = JSON.parse(
    execFileSync(npm, ["pack", "--ignore-scripts", "--json", "--pack-destination", tempDir], {
      cwd: rootDir,
      encoding: "utf8",
    }),
  )[0];
  if (packResult.files.some((file) => file.path.includes("agent-sandbox"))) {
    throw new Error("npm package must not contain Agent Sandbox files");
  }
  const runbook = "docs/testing/unattributed-connection.md";
  if (!packResult.files.some((file) => file.path === runbook && file.size > 0)) {
    throw new Error(`npm package is missing the issuer recovery runbook: ${runbook}`);
  }
  const tarball = join(tempDir, packResult.filename);
  const prefix = join(tempDir, "global");
  execFileSync(
    npm,
    ["install", "-g", "--ignore-scripts", "--no-audit", "--no-fund", "--prefix", prefix, tarball],
    { stdio: "pipe" },
  );

  const globalRoot = execFileSync(npm, ["root", "-g", "--prefix", prefix], {
    encoding: "utf8",
  }).trim();
  const packageDir = join(globalRoot, "@geminixiang", "mikan");
  const supervisorGuide = readFileSync(join(packageDir, "docs/testing/issuer-startup.md"), "utf8");
  for (const instruction of [
    "/etc/mikan/observe-issuer",
    "pm2 start /etc/mikan/ecosystem.config.cjs",
    "[Unit]",
    "[Service]",
    "ExecStart=/bin/bash",
    "[Install]",
    "systemctl restart mikan",
    "verified at daemon preflight",
    "## Configure a provider OAuth app",
    "https://issuer.example.com/oauth/callback",
  ]) {
    if (!supervisorGuide.includes(instruction))
      throw Error(`Installed issuer guide lacks: ${instruction}`);
  }
  if (!readFileSync(join(packageDir, runbook), "utf8").includes("(issuer-startup.md)"))
    throw Error("Installed recovery guide must link to the packaged supervisor setup");
  if (process.platform !== "win32") {
    const home = join(tempDir, "trial-home"),
      vault = join(home, ".mikan", "personal-vault");
    mkdirSync(vault, { recursive: true, mode: 0o700 });
    const endpoint = "https://issuer.example.com/mcp",
      proof = {
        v: 1,
        origin: "https://issuer.example.com",
        storeId: "19725cbb-9ba7-4c31-b2e3-3608d27febf0",
      };
    const observer = join(home, "fixture-observer");
    writeFileSync(observer, `#!/bin/sh\nprintf '%s' '${JSON.stringify(proof)}'\n`, { mode: 0o700 });
    const wrapper = join(packageDir, "scripts/with-issuer-observation.sh");
    const env = { ...process.env, HOME: home };
    execFileSync(
      "/bin/bash",
      [
        wrapper,
        observer,
        process.execPath,
        join(packageDir, "dist/infrastructure/pin-issuer.js"),
        vault,
        endpoint,
      ],
      { env },
    );
    if (
      JSON.stringify(JSON.parse(readFileSync(join(vault, "issuer-pin.json"), "utf8"))) !==
      JSON.stringify(proof)
    )
      throw Error("Packaged observation pipe failed");
    const result = execFileSync(
      "/bin/bash",
      [wrapper, observer, process.execPath, join(packageDir, "dist/main.js"), "doctor"],
      { env, encoding: "utf8" },
    );
    if (!result.includes("not verified")) throw Error("Fresh installation misreports readiness");
  }
  const packageJson = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
  for (const dependency of ["agentic-sandbox-client", "@kubernetes/client-node"]) {
    if (packageJson.dependencies?.[dependency]) {
      throw new Error(`npm package must not depend on ${dependency}`);
    }
  }
  const version = execFileSync(
    process.execPath,
    [join(packageDir, "dist", "main.js"), "--version"],
    {
      encoding: "utf8",
    },
  ).trim();
  if (version !== packageJson.version) {
    throw new Error(`packed CLI version mismatch: expected ${packageJson.version}, got ${version}`);
  }

  const sizeKiB = Math.ceil(statSync(tarball).size / 1024);
  if (sizeKiB > 2048) throw new Error(`npm package is unexpectedly large: ${sizeKiB} KiB`);
  console.log(`Verified global install of ${packResult.filename}: ${sizeKiB} KiB, CLI ${version}.`);
} finally {
  rmSync(tempDir, { recursive: true, force: true });
}

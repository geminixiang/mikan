import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { beginOnboarding } from "../dist/env-manifest.js";

const image = "docker.io/library/debian:trixie-slim";
const docker = (args) => execFileSync("docker", args, { encoding: "utf8", timeout: 10_000 }).trim();
const socket =
  process.env.DOCKER_HOST ??
  docker(["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"]);
assert.match(socket, /^unix:\/\//, "Local verification requires a Docker Unix socket");
try {
  docker(["--host", socket, "image", "inspect", image]);
} catch {
  throw Error(`Docker must be running with ${image} already available locally`);
}

const scratch = join(process.cwd(), ".workspace");
mkdirSync(scratch, { recursive: true });
const root = realpathSync(mkdtempSync(join(scratch, "mikan-local-")));
const home = join(root, "home");
const state = join(home, ".mikan");
const workspace = join(root, "workspace");
const environment = {
  PATH: process.env.PATH,
  HOME: home,
  DOCKER_HOST: socket,
  CONTAINER_ENGINE: "docker",
};

let daemon;
try {
  mkdirSync(home);
  const onboarding = beginOnboarding(state, workspace);
  try {
    writeFileSync(
      join(state, "settings.json"),
      JSON.stringify({
        llm: { provider: "anthropic", model: "claude-sonnet-4-6", thinkingLevel: "off" },
        github: { repos: ["acme/example"] },
      }),
      { mode: 0o600 },
    );
    onboarding.recordFreshBaseline();
  } finally {
    onboarding.release();
  }

  const reservation = createServer().listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const { port } = reservation.address();
  await new Promise((resolve, reject) =>
    reservation.close((error) => (error ? reject(error) : resolve())),
  );
  const origin = `http://127.0.0.1:${port}`;
  const httpModule = pathToFileURL(join(process.cwd(), "dist/harness/http.js")).href;
  const preload = `
    await import(${JSON.stringify(httpModule)});
    globalThis.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.href === "https://api.github.com/user" && init?.method === "GET")
        return Response.json({ login: "fixture-bot", id: 12345 });
      if (url.origin === "http://127.0.0.1:17482") {
        if (url.pathname === "/mcp" && init?.method === "POST") {
          console.log("fixture: issuer authentication checked");
          return new Response(null, { status: 401 });
        }
        if (url.pathname === "/openapi.json" && init?.method === "GET") {
          console.log("fixture: issuer capabilities checked");
          return Response.json({ paths: {} });
        }
      }
      throw Error("Local verification blocked an unexpected outbound fetch");
    };
  `;
  daemon = spawn(
    process.execPath,
    [
      "--import",
      `data:text/javascript,${encodeURIComponent(preload)}`,
      "dist/main.js",
      "--sandbox",
      `oci:${image}`,
      workspace,
    ],
    {
      env: {
        ...environment,
        GITHUB_AGENT_TOKEN: "fixture-only",
        GITHUB_WEBHOOK_SECRET: "fixture-only",
        OPENCONNECTOR_ENDPOINT: "http://127.0.0.1:17482/mcp",
        OPENCONNECTOR_ADMIN_TOKEN: "fixture-only",
        LINK_HOST: "127.0.0.1",
        LINK_PORT: String(port),
        LINK_URL: origin,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let log = "";
  for (const stream of [daemon.stdout, daemon.stderr]) stream.on("data", (chunk) => (log += chunk));
  try {
    const deadline = Date.now() + 30_000;
    while (!log.includes("GitHub bot started as @fixture-bot") && Date.now() < deadline) {
      assert.equal(daemon.exitCode, null, "Mikan exited during startup");
      await delay(100);
    }
    assert.match(log, /GitHub bot started as @fixture-bot/);
    assert.match(log, /Workspace write\/read check passed/);
    assert.equal(log.match(/fixture: issuer authentication checked/g)?.length, 2);
    assert.match(log, /fixture: issuer capabilities checked/);
    assert.doesNotMatch(log, /personal accounts.*unavailable|OpenConnector.*failed/i);
    const response = await fetch(`${origin}/health`, { signal: AbortSignal.timeout(3_000) });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
    console.log("Mikan daemon, OCI workspace, and Vault startup checks passed");
  } catch (error) {
    console.error(log);
    throw error;
  }

  const exited = once(daemon, "exit");
  daemon.kill("SIGTERM");
  const shutdownTimeout = setTimeout(() => daemon.kill("SIGKILL"), 10_000);
  try {
    assert.deepEqual(await exited, [0, null], "Mikan should shut down cleanly");
  } finally {
    clearTimeout(shutdownTimeout);
  }

  execFileSync(
    join(process.cwd(), "node_modules/.bin/vitest"),
    [
      "run",
      "--config",
      ".config/vitest.config.ts",
      "src/test/container-provisioner-engine.test.ts",
      "src/test/egress-provisioning.test.ts",
      "src/test/github-computer-egress.test.ts",
      "src/test/vault-personal-kernel.test.ts",
    ],
    { env: environment, stdio: "inherit", timeout: 180_000 },
  );
} finally {
  if (daemon && daemon.exitCode === null && daemon.signalCode === null) {
    const exited = once(daemon, "exit");
    daemon.kill("SIGKILL");
    await exited;
  }
  rmSync(root, { recursive: true, force: true });
}

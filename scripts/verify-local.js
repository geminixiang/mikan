import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { beginOnboarding } from "../dist/env-manifest.js";

const slack = process.argv[2] === "--slack";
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

const scratch =
  process.platform === "linux" && process.getuid?.() === 0
    ? tmpdir()
    : join(process.cwd(), ".workspace");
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

async function verifySlackReplies(daemon, events) {
  for (const [user, channel, text] of [
    ["U1", "D1", "Alice fixture message"],
    ["U2", "D2", "Bob fixture message"],
    ["U1", "D1", "Alice follow-up"],
  ]) {
    daemon.send({ id: text, user, channel, text });
    const reply = () =>
      events.find((event) => event.type === "reply" && event.text?.includes(text));
    const timeout = Date.now() + 30_000;
    while (!reply() && Date.now() < timeout && daemon.exitCode === null) await delay(100);
    assert.equal(reply()?.channel, channel, "The actual Mikan reply must reach its own DM");
  }
  const replies = events.filter((event) => event.type === "reply");
  assert.equal(replies.length, 3);
  const contexts = events.filter((event) => event.type === "model-context");
  assert.equal(contexts.length, 3);
  const inputs = contexts.map((event) => event.inputs.join("\n"));
  assert.doesNotMatch(inputs[0], /Bob fixture message/);
  assert.doesNotMatch(inputs[1], /Alice fixture message/);
  assert.match(inputs[2], /Alice fixture message/, "Alice should resume her existing history");
  assert.doesNotMatch(inputs[2], /Bob fixture message/);
  const filter = `label=mikan.workspace=${createHash("sha256").update(workspace).digest("hex")}`;
  const owned = docker(["--host", socket, "ps", "-aq", "--filter", filter]);
  assert.equal(owned.split("\n").filter(Boolean).length, 2, "Expected two managed OCI containers");
  console.log("Slack fixture E2E passed: three real replies and two isolated OCI containers");
}

let daemon;
try {
  mkdirSync(home);
  const onboarding = beginOnboarding(state, workspace);
  try {
    writeFileSync(
      join(state, "settings.json"),
      JSON.stringify({
        llm: slack
          ? { provider: "faux", model: "faux-1", thinkingLevel: "off" }
          : { provider: "anthropic", model: "claude-sonnet-4-6", thinkingLevel: "off" },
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
      ...(slack
        ? ["scripts/local-slack-fixture.js"]
        : ["--import", `data:text/javascript,${encodeURIComponent(preload)}`, "dist/main.js"]),
      "--sandbox",
      `oci:${image}`,
      workspace,
    ],
    {
      env: {
        ...environment,
        ...(slack
          ? { SLACK_APP_TOKEN: "xapp-fixture", SLACK_BOT_TOKEN: "xoxb-fixture" }
          : {
              GITHUB_AGENT_TOKEN: "fixture-only",
              GITHUB_WEBHOOK_SECRET: "fixture-only",
              OPENCONNECTOR_ENDPOINT: "http://127.0.0.1:17482/mcp",
              OPENCONNECTOR_ADMIN_TOKEN: "fixture-only",
            }),
        LINK_HOST: "127.0.0.1",
        LINK_PORT: String(port),
        LINK_URL: origin,
      },
      stdio: slack ? ["ignore", "pipe", "pipe", "ipc"] : ["ignore", "pipe", "pipe"],
    },
  );
  const events = [];
  daemon.on("message", (event) => events.push(event));
  let log = "";
  const ready = slack ? "Mikan connected to Slack" : "GitHub bot started as @fixture-bot";
  for (const stream of [daemon.stdout, daemon.stderr]) stream.on("data", (chunk) => (log += chunk));
  try {
    const deadline = Date.now() + 30_000;
    while (!log.includes(ready) && Date.now() < deadline) {
      assert.equal(daemon.exitCode, null, "Mikan exited during startup");
      await delay(100);
    }
    assert.ok(log.includes(ready), "Mikan did not connect to the fixture");
    assert.match(log, /Workspace write\/read check passed/);
    if (!slack) {
      assert.equal(log.match(/fixture: issuer authentication checked/g)?.length, 2);
      assert.match(log, /fixture: issuer capabilities checked/);
      assert.doesNotMatch(log, /personal accounts.*unavailable|OpenConnector.*failed/i);
    }
    const response = await fetch(`${origin}/health`, { signal: AbortSignal.timeout(3_000) });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
    if (slack) {
      await verifySlackReplies(daemon, events);
    } else {
      console.log("Mikan daemon, OCI workspace, and Vault startup checks passed");
    }
  } catch (error) {
    console.error(log);
    if (slack) console.error(events);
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

  if (!slack)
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
  try {
    if (slack) {
      const filter = `label=mikan.workspace=${createHash("sha256").update(workspace).digest("hex")}`;
      const run = (...args) => docker(["--host", socket, ...args]);
      const containers = run("ps", "-aq", "--filter", filter).split("\n").filter(Boolean);
      if (containers.length) run("rm", "-f", ...containers);
      const networks = run("network", "ls", "-q", "--filter", filter).split("\n").filter(Boolean);
      if (networks.length) run("network", "rm", ...networks);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

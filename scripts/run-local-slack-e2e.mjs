import {
  chmodSync,
  existsSync,
  mkdtempSync,
  openSync,
  closeSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { spawn, spawnSync } from "node:child_process";
import { readMikanEnvFile } from "../dist/env-file.js";

const repo = new URL("../", import.meta.url).pathname;
const source = process.env.SLACK_QA_CONFIG_DIR ?? join(homedir(), ".mikan");
const envFile = join(source, "mikan.env");
const env = {
  ...process.env,
  ...(existsSync(envFile) ? readMikanEnvFile(envFile) : {}),
};
for (const key of [
  "SLACK_APP_TOKEN",
  "SLACK_BOT_TOKEN",
  "SLACK_QA_USER_TOKEN",
  "SLACK_QA_CHANNEL_ID",
]) {
  if (!env[key]) throw new Error(`Missing ${key}; set it before running real Slack E2E`);
}
const disabled = new Set([
  "LINK_PORT",
  "LINK_URL",
  "GITHUB_TOKEN",
  "GITHUB_AGENT_TOKEN",
  "GITHUB_WEBHOOK_SECRET",
  "DISCORD_BOT_TOKEN",
  "TELEGRAM_BOT_TOKEN",
]);
for (const key of Object.keys(env)) {
  const name = key.replace(/^MIKAN_/, "");
  if (/^export\s/.test(key) || /^(SENTRY_|OTEL_|OTLP_)/.test(name) || disabled.has(name))
    delete env[key];
}
const settings = JSON.parse(readFileSync(join(source, "settings.json"), "utf8"));
delete settings.sandbox;
delete settings.sentry;
const modelsJson = join(source, "models.json");
const models = existsSync(modelsJson) ? readFileSync(modelsJson) : undefined;
async function identity(token) {
  const response = await fetch("https://slack.com/api/auth.test", {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(15000),
  });
  const auth = await response.json();
  if (!auth.ok) throw new Error(`Slack authentication failed: ${auth.error}`);
  return auth;
}
const botAuth = await identity(env.SLACK_BOT_TOKEN);
const userAuth = await identity(env.SLACK_QA_USER_TOKEN);
if (botAuth.team_id !== userAuth.team_id || botAuth.user_id === userAuth.user_id)
  throw new Error("QA requires distinct bot/user identities in the same workspace");
const base = mkdtempSync(join(tmpdir(), "mikan-slack-e2e-"));
chmodSync(base, 0o700);
const stateDir = join(base, ".mikan");
const workspace = join(base, "workspace");
Object.assign(env, {
  HOME: base,
  SLACK_QA_BOT_USER_ID: botAuth.user_id,
  SLACK_QA_WORKING_DIR: workspace,
  SLACK_QA_TIMEOUT_MS: env.SLACK_QA_TIMEOUT_MS ?? "60000",
});
const onboard = spawnSync(process.execPath, ["dist/main.js", "onboard", workspace], {
  cwd: repo,
  env,
  stdio: ["ignore", "ignore", "inherit"],
});
if (onboard.status !== 0) throw new Error("Could not initialize the QA state directory");
writeFileSync(join(stateDir, "settings.json"), JSON.stringify(settings), { mode: 0o600 });
if (models) writeFileSync(join(stateDir, "models.json"), models, { mode: 0o600 });
console.log(
  JSON.stringify({ workspace: botAuth.team_id, artifacts: base, model: settings.llm?.model }),
);
function launch(args, log) {
  const fd = openSync(join(base, log), "a", 0o600);
  const child = spawn(process.execPath, args, { cwd: repo, env, stdio: ["ignore", fd, fd] });
  closeSync(fd);
  const exited = new Promise((resolve, reject) => {
    child.once("exit", resolve);
    child.once("error", reject);
  });
  return { child, exited };
}
const daemon = launch(["dist/main.js", workspace, "--sandbox", "oci"], "daemon.log");
let tests;
const interrupt = Promise.withResolvers();
const stop = () => interrupt.reject(new Error("Slack QA interrupted"));
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
const aborted = Promise.race([daemon.exited, interrupt.promise]).then(() => {
  throw new Error("Test daemon exited; inspect private daemon.log");
});
try {
  let connected = false;
  for (let attempt = 0; attempt < 60; attempt++) {
    await Promise.race([aborted, delay(1000, undefined, { ref: false })]);
    if (readFileSync(join(base, "daemon.log"), "utf8").includes("connected to Slack")) {
      connected = true;
      break;
    }
  }
  if (!connected) throw new Error("Slack connection timeout; inspect private daemon.log");
  const filters = process.argv.slice(2);
  tests = launch(
    [
      "node_modules/vitest/vitest.mjs",
      "--run",
      "--config",
      ".config/vitest.e2e.config.ts",
      ...(filters.length ? filters : ["e2e/slack"]),
    ],
    "tests.log",
  );
  const code = await Promise.race([aborted, tests.exited]);
  console.log(JSON.stringify({ testExitCode: code, testLog: join(base, "tests.log") }));
  process.exitCode = code ?? 1;
} finally {
  tests?.child.kill("SIGTERM");
  daemon.child.kill("SIGTERM");
  const deadline = setTimeout(() => {
    tests?.child.kill("SIGKILL");
    daemon.child.kill("SIGKILL");
  }, 30000);
  await Promise.allSettled([daemon.exited, tests?.exited]);
  clearTimeout(deadline);
  process.removeListener("SIGINT", stop);
  process.removeListener("SIGTERM", stop);
  console.log("Local QA daemon stopped; private artifacts retained.");
}

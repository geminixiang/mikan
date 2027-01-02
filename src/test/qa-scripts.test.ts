import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { isMap, isSeq, parseDocument } from "yaml";
import { repositoryRoot } from "./doc-targets.js";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "mikan-qa-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function slackRun(mode: string) {
  const root = fixture();
  const script = "scripts/run-local-slack-e2e.mjs";
  for (const dir of ["scripts", "dist", "node_modules/vitest"]) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  copyFileSync(join(repositoryRoot, script), join(root, script));
  symlinkSync(join(repositoryRoot, "src/env-file.ts"), join(root, "dist/env-file.js"));
  writeFileSync(join(root, "settings.json"), mode === "invalid" ? "{" : "{}");
  writeFileSync(
    join(root, "mikan.env"),
    [
      "SENTRY_DSN=unused",
      "MIKAN_LINK_URL=unused",
      "SLACK_QA_CHANNEL_ID=fixture",
      "SLACK_BOT_TOKEN=older",
      "SLACK_BOT_TOKEN = fresh",
      "export SLACK_BOT_TOKEN=unused",
      'MODEL_SETTING=""quoted""',
    ].join("\n"),
  );
  writeFileSync(
    join(root, "offline.mjs"),
    `
    import { writeFileSync } from "node:fs";
    let id = 0;
    globalThis.fetch = async (_, { headers }) => {
      const expected = ["Bearer fresh", "Bearer qa"][id];
      writeFileSync("authenticated", "yes");
      if (headers.Authorization !== expected) throw Error("Unexpected QA identity");
      return Response.json({ ok: true, team_id: "fixture", user_id: String(++id) });
    };
  `,
  );
  writeFileSync(
    join(root, "dist/main.js"),
    `
    const fs = require("node:fs");
    const [command, workspace] = process.argv.slice(2);
    const state = process.env.HOME + "/.mikan";
    const onboard = command === "onboard";
    const leaked = Object.keys(process.env).filter(k => process.env[k] === "unused");
    const quoted = process.env.MODEL_SETTING === '"quoted"';
    fs.writeFileSync(onboard ? "onboard" : "daemon", JSON.stringify({ workspace: onboard ? workspace : command, leaked, quoted }));
    if (onboard) {
      fs.mkdirSync(state);
      fs.mkdirSync(workspace ?? state + "/workspace");
    } else {
      fs.writeFileSync("pid", String(process.pid));
      console.log("connected to Slack");
      if (process.env.MODE === "dead") process.exitCode = 1;
      else setTimeout(() => process.exit(1), 10000);
    }
  `,
  );
  writeFileSync(
    join(root, "node_modules/vitest/vitest.mjs"),
    `
    import { readFileSync, writeFileSync } from "node:fs";
    writeFileSync("tests", JSON.stringify({ workspace: process.env.SLACK_QA_WORKING_DIR, channel: process.env.SLACK_QA_CHANNEL_ID }));
    if (process.env.MODE === "crash") {
      process.on("SIGTERM", () => {
        writeFileSync("stopped", "yes");
        process.exit(0);
      });
      process.kill(Number(readFileSync("pid", "utf8")), "SIGTERM");
      setTimeout(() => process.exit(0), 2000);
    }
  `,
  );
  const result = spawnSync(process.execPath, ["--import", "./offline.mjs", script], {
    cwd: root,
    encoding: "utf8",
    timeout: 5000,
    env: {
      TMPDIR: root,
      SLACK_QA_CONFIG_DIR: root,
      SLACK_APP_TOKEN: "app",
      SLACK_BOT_TOKEN: "bot",
      SLACK_QA_USER_TOKEN: "qa",
      SLACK_QA_CHANNEL_ID: "ambient",
      MIKAN_SENTRY_DSN: "unused",
      OTEL_EXPORTER_OTLP_ENDPOINT: "unused",
      GITHUB_TOKEN: "unused",
      GITHUB_AGENT_TOKEN: "unused",
      MIKAN_DISCORD_BOT_TOKEN: "unused",
      TELEGRAM_BOT_TOKEN: "unused",
      MODE: mode,
    },
  });
  expect(result.error).toBeUndefined();
  return { root, result };
}

test("local Slack QA onboards a fresh workspace and reuses it without activating other integrations", () => {
  const { root, result } = slackRun("ready");
  expect(result.status, result.stderr).toBe(0);
  expect(existsSync(join(root, "authenticated"))).toBe(true);
  const tests = JSON.parse(readFileSync(join(root, "tests"), "utf8"));
  expect(tests).toEqual({ workspace: expect.any(String), channel: "fixture" });
  for (const phase of ["onboard", "daemon"]) {
    expect(JSON.parse(readFileSync(join(root, phase), "utf8"))).toEqual({
      workspace: tests.workspace,
      leaked: [],
      quoted: true,
    });
  }
});

test("invalid QA settings stop the run before authenticating", () => {
  const { root, result } = slackRun("invalid");
  expect(result.status).toBe(1);
  expect(existsSync(join(root, "authenticated"))).toBe(false);
});

test("a stale connected log cannot authorize Slack tests after daemon exit", () => {
  const { root, result } = slackRun("dead");
  expect(existsSync(join(root, "daemon"))).toBe(true);
  expect(existsSync(join(root, "tests"))).toBe(false);
  expect(result.status).toBe(1);
});

test("a daemon failure stops in-flight Slack tests and fails QA even if the tests exit cleanly", () => {
  const { root, result } = slackRun("crash");
  expect(existsSync(join(root, "stopped"))).toBe(true);
  expect(result.status).toBe(1);
});

test("Slack CI leaves workspace creation to onboard and checks liveness before trusting the log", () => {
  const workflow = parseDocument(
    readFileSync(join(repositoryRoot, ".github/workflows/slack-e2e.yml"), "utf8"),
  );
  const steps = workflow.getIn(["jobs", "slack-e2e", "steps"]);
  expect.assert(isSeq(steps));
  const step = steps.items.find((entry) => isMap(entry) && entry.get("name") === "Run Slack E2E");
  expect.assert(isMap(step));
  const run = String(step.get("run"));
  expect(run).not.toMatch(/mkdir .*\$WORKING_DIR/);
  expect(run).toContain('node dist/main.js onboard "$WORKING_DIR"');
  expect(run).toContain('node dist/main.js "$WORKING_DIR"');
  expect(run).toMatch(/kill -0 "\$MIKAN_PID"[^]*grep -q "connected to Slack"/);
});

test.each(["office-b", "MEMORY.md", "events", "missing-wget", "failed-wget", "ok"])(
  "Docker QA requires every isolation check and a successful network probe: %s",
  (scenario) => {
    const root = fixture();
    const workspace = join(root, "workspace");
    mkdirSync(workspace);
    if (scenario === "office-b" || scenario === "MEMORY.md" || scenario === "events") {
      mkdirSync(join(workspace, scenario));
    }
    if (scenario !== "missing-wget") {
      writeFileSync(join(root, "wget"), `#!/bin/sh\nexit ${scenario === "failed-wget" ? 1 : 0}\n`, {
        mode: 0o700,
      });
    }
    writeFileSync(
      join(root, "docker"),
      `#!/bin/sh
      [ "$1" = run ] || exit 0
      while [ "$1" != sh ]; do
        case "$1" in type=bind,*) office=\${1#*src=}; export office=\${office%,dst=*};; esac
        shift || exit 1
      done
      case "$4" in
        *-leak) echo 'No such file' >&2; exit 1;;
      esac
      command=$(printf '%s' "$4" | /usr/bin/sed 's|/workspace/office-a|"$office"|g; s|/workspace/|workspace/|g')
      /bin/sh "$2" "$3" "$command"
    `,
      { mode: 0o700 },
    );
    writeFileSync(join(root, "cat"), '#!/bin/sh\nexec /bin/cat "$@"\n', { mode: 0o700 });
    const result = spawnSync(
      process.execPath,
      [join(repositoryRoot, "scripts/verify-office-docker.mjs")],
      {
        cwd: root,
        env: { PATH: root },
        encoding: "utf8",
      },
    );
    expect(result.status, result.stderr).toBe(scenario === "ok" ? 0 : 1);
    expect(result.stdout.includes("PASS: outbound")).toBe(scenario === "ok");
  },
);

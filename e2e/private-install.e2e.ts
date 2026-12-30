import { execFile, fork, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, onTestFinished, test } from "vitest";
import {
  admittedOwnerWork,
  admittedWorkTools,
  cloudReadTools,
  verifiedComputerAdmission,
} from "../src/runtime/live-receipts.js";
import { enrollmentNoticeDelivery } from "../src/runtime/reply-outbox.js";
import { storedOfficeRecords } from "../src/office/scope.js";
import { startTurnJournal } from "../src/runtime/turn-journal.js";
import { githubEgressInstallation } from "../src/sandbox/github-installation.js";
import { ActorExecutionResolver } from "../src/sandbox/workspace-launch.js";
import { DockerContainerManager } from "../src/sandbox/provisioner.js";
import { installSessionStorage, personalToolInvocations } from "../src/sessions/session-store.js";
import { issueTestLink } from "../src/test/fixtures/host-links.js";
import { fixtureJournalFiles } from "../src/test/fixtures/open-connector/dispatch.js";
import { privateReceiptFixture } from "../src/test/fixtures/vault-private-receipt.js";
import { runTestTool, TEST_CONTEXT } from "../src/test/tool-api.js";
import { createWorkspace } from "../src/test/workspace-fixture.js";
import { isRecord } from "../src/unknown-values.js";
import { mountPersonalVault } from "../src/vault/personal-kernel.js";
import { nativeGcloudDescribe } from "./native-gcloud-describe.js";

const runEngine = promisify(execFile);
const image = process.env.MIKAN_TEST_SANDBOX_IMAGE ?? "mikan-sandbox:local-arm64";
const dm = "DM-one";
const npmHost = "us-central1-npm.pkg.dev";
const pyHost = "us-central1-python.pkg.dev";
const repository = "/acme-lab-1234/internal";
const npmSource = `https://${npmHost}${repository}`;
const pySource = `https://${pyHost}${repository}`;
const files = {
  demo: "demo-1.0.0-RC.1.tgz",
  plain: "plain-dep-1.0.0.tgz",
  wheel: "acme_demo-1.0.0-py3-none-any.whl",
  transit: "transitonly-1.0.0-py3-none-any.whl",
};
type Fixture = Awaited<ReturnType<typeof privateReceiptFixture>>;
function isStats(value: unknown): value is Stats {
  return (
    isRecord(value) &&
    ["upstream", "reads", "unexpected", "cancelled", "tokens"].every(
      (key) => typeof value[key] === "number",
    )
  );
}
interface Stats {
  upstream: number;
  reads: number;
  unexpected: number;
  cancelled: number;
  tokens: number;
}

function builtArtifacts(dir: string) {
  return new Promise<void>((done, fail) => {
    const child = spawn(
      "docker",
      ["run", "--rm", "-i", "--pull", "never", "--network", "none", "-v", `${dir}:/out`].concat([
        "--entrypoint",
        "python3",
        image,
        "-",
        "/out",
        pySource,
        npmSource,
      ]),
      { stdio: ["pipe", "ignore", "inherit"] },
    );
    child.on("error", fail);
    child.on("close", (code) => (code === 0 ? done() : fail(Error("artifact build failed"))));
    child.stdin.end(readFileSync(new URL("./private-install-artifacts.py", import.meta.url)));
  });
}
async function issuer(checkout: string, root: string) {
  const dir = join(root, "issuer");
  mkdirSync(join(dir, "artifacts"), { recursive: true });
  mkdirSync(join(dir, "catalog"));
  copyFileSync(
    join(checkout, "catalog/apps/google_cloud.json"),
    join(dir, "catalog/google_cloud.json"),
  );
  await builtArtifacts(join(dir, "artifacts"));
  const entry = (file: string, type: string) => ({ file, type });
  const target = "/artifacts-downloads/namespaces/acme-lab-1234/repositories/internal/downloads/";
  writeFileSync(
    join(dir, "artifacts.json"),
    JSON.stringify({
      [`${npmHost}${repository}/@acme%2fdemo`]: entry(files.demo + ".json", "application/json"),
      [`${npmHost}${repository}/plain-dep`]: entry(files.plain + ".json", "application/json"),
      ...Object.fromEntries(
        ["acme-demo", "transitonly", "check-group", "check-extra"].map((name) => [
          `${pyHost}${repository}/simple/${name}/`,
          entry(name + ".html", "text/html; charset=utf-8"),
        ]),
      ),
      ...Object.fromEntries(
        ["check-group", "check-extra"].map((name) => {
          const file = `${name.replace("-", "_")}-1.0.0-py3-none-any.whl`;
          return [
            `${pyHost}${repository}/${name}/${file}`,
            entry(file, "application/octet-stream"),
          ];
        }),
      ),
      [`${npmHost}${repository}/@acme/demo/-/@acme/${files.demo}`]: {
        location: target + "npmFixture",
      },
      [npmHost + target + "npmFixture"]: entry(files.demo, "application/octet-stream"),
      [`${npmHost}${repository}/plain-dep/-/${files.plain}`]: entry(
        files.plain,
        "application/octet-stream",
      ),
      [`${pyHost}${repository}/acme-demo/${files.wheel}`]: { location: target + "wheelFixture" },
      [pyHost + target + "wheelFixture"]: entry(files.wheel, "application/octet-stream"),
      [`${pyHost}${repository}/transitonly/${files.transit}`]: entry(
        files.transit,
        "application/octet-stream",
      ),
    }),
  );
  const child = fork(
    new URL("../src/test/fixtures/open-connector/cloud-issuer.mjs", import.meta.url),
    [checkout, dir],
    {
      env: { PATH: process.env.PATH, HOME: dir },
      stdio: ["ignore", "ignore", "pipe", "ipc"],
      execArgv: [],
    },
  );
  let diagnostics = "";
  child.stderr?.on("data", (bytes: Buffer) => (diagnostics += bytes.toString()));
  const closed = once(child, "close");
  onTestFinished(async () => {
    child.kill("SIGTERM");
    await closed;
  });
  const held: (() => void)[] = [];
  const answers: ((stats: Stats) => void)[] = [];
  let pendingHolds = 0;
  const ready = new Promise<{ port: number; admin: string }>((done, fail) => {
    void closed.then(() => fail(Error("cloud issuer stopped: " + diagnostics.slice(-2000))));
    child.on("message", (message: unknown) => {
      if (!isRecord(message)) return;
      if (typeof message.port === "number" && typeof message.admin === "string")
        done({ port: message.port, admin: message.admin });
      if (message.event === "held") {
        const waiter = held.shift();
        if (waiter) waiter();
        else pendingHolds++;
      }
      if (isStats(message.stats)) answers.shift()?.(message.stats);
    });
  });
  const { port, admin } = await ready;
  const origin = `http://127.0.0.1:${port}`;
  const send = (message: object) =>
    new Promise<Stats>((done) => {
      answers.push(done);
      child.send(message);
    });
  const api = (path: string, init: RequestInit = {}) =>
    fetch(origin + path, {
      ...init,
      headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" },
    });
  const configured = await api("/api/oauth/configs/google_cloud", {
    method: "PUT",
    body: JSON.stringify({
      clientId: "fixture",
      clientSecret: randomUUID(),
      extra: {
        garRepositories: `${npmSource}\n${pySource}`,
        garReadRepositories: `https://${npmHost}/acme-lab-1234/metadata`,
      },
    }),
  });
  expect(configured.ok).toBe(true);
  return {
    origin,
    wheel: readFileSync(join(dir, "artifacts", files.wheel)),
    admin,
    api,
    mode(mode: "ok" | "html" | "truncate" | "hold") {
      pendingHolds = 0;
      return send({ mode });
    },
    release: () => send({ release: true }),
    stats: () => send({}),
    nextHold: () =>
      new Promise<void>((done) => {
        if (pendingHolds) {
          pendingHolds--;
          done();
        } else held.push(done);
      }),
    async tokens() {
      const inventory: unknown = await (await api("/api/runtime-tokens")).json();
      if (!Array.isArray(inventory)) throw Error("Invalid issuer inventory");
      return inventory.length;
    },
  };
}
function fixtureEngine(run: Fixture["actual"]) {
  expect(run.attachEngine("fixture", 1)).toBe(true);
  const invocations = personalToolInvocations();
  return {
    ...invocations,
    proof: async () => {
      const occurrence = invocations.currentOccurrence();
      return occurrence && { occurrence, workId: run.workId, instance: "fixture", conversation: 1 };
    },
  };
}
function tap(fx: Fixture) {
  const prompt = fx.prompts.at(-1);
  if (!isRecord(prompt) || !Array.isArray(prompt.blocks) || typeof prompt.text !== "string")
    throw Error("Missing confirmation prompt");
  const button: unknown = prompt.blocks.at(-1)?.elements?.[0];
  if (!isRecord(button) || typeof button.value !== "string")
    throw Error("Missing confirmation button");
  const index = fx.messages.findLastIndex((message) => message.text === prompt.text);
  const ts = "500." + String(index + 1).padStart(6, "0");
  return {
    type: "block_actions",
    team: { id: "acme" },
    user: { id: "one" },
    channel: { id: dm },
    container: { channel_id: dm, message_ts: ts },
    message: {
      ts,
      text: prompt.text,
      blocks: structuredClone(prompt.blocks) as { text: { text: string } }[],
    },
    actions: [
      { type: "button", action_ts: "800.001", action_id: button.action_id, value: button.value },
    ],
  };
}

async function cloudOffice() {
  const checkout = process.env.MIKAN_TEST_CLOUD_OC_CHECKOUT;
  if (!checkout)
    throw Error(
      "Set MIKAN_TEST_CLOUD_OC_CHECKOUT to the Cloud read and download-capable OC checkout",
    );
  const root = mkdtempSync(
    join(realpathSync(process.env.MIKAN_TEST_FIXTURE_ROOT ?? process.cwd()), ".mikan-install-e2e-"),
  );
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const paths = { root: join(root, "work"), stateDir: join(root, "state") };
  mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
  const stateDir = realpathSync(paths.stateDir);
  const workspace = createWorkspace(paths);
  const office = workspace.office({ platform: "slack", conversationId: dm });
  office.ensure();
  return { workspace, office, stateDir, oc: await issuer(checkout, root) };
}
async function cloudVault(stateDir: string, oc: Awaited<ReturnType<typeof issuer>>, r: Fixture) {
  let now = Date.now();
  const pageOrigin = "https://mikan.invalid";
  const mounted = await mountPersonalVault({
    stateDir,
    endpoint: oc.origin + "/mcp",
    adminToken: oc.admin,
    issuerIdentity: "fixture-issuer",
    journalFiles: fixtureJournalFiles(stateDir),
    publicJournalFiles: fixtureJournalFiles(stateDir),
    pageOrigin,
    clock: () => now,
    signingKey: Buffer.alloc(32, 7),
    issueLinkToken: issueTestLink,
    ownerAdmission: (work) => admittedOwnerWork(r.journal, work),
    computerAdmission: (projection) => verifiedComputerAdmission(r.journal, projection),
    readLoginDecision: r.github.read,
    installReceipt: r.enrollment.installReceipt,
    readReceipt: r.enrollment.readReceipt,
    connectNotices: enrollmentNoticeDelivery([r.github.recovery]),
  });
  onTestFinished(() => mounted.close());
  r.github.connect(mounted);
  expect(mounted.cloudReads).toBe(true);

  async function login(button?: string) {
    const before = r.messages.length;
    const link = button ?? (await r.loginSlash("one", "google_cloud"));
    if (!link?.startsWith(pageOrigin)) throw Error("No login link");
    const page = await mounted.handlePage(
      new Request(link, {
        method: "POST",
        headers: { origin: pageOrigin, "content-type": "application/x-www-form-urlencoded" },
        body: "",
      }),
    );
    const state = new URL(page.headers.get("location") ?? "").searchParams.get("state") ?? "";
    const callback = await oc.api(
      `/oauth/callback?state=${encodeURIComponent(state)}&code=${randomUUID()}`,
      { redirect: "manual" },
    );
    expect([200, 302]).toContain(callback.status);
    now += 3000;
    await mounted.poll();
    const text = r.messages
      .slice(before)
      .map((message) => message.text ?? "")
      .join(" ");
    const command = text.match(/confirm google_cloud [0-9a-f-]{36}/)?.[0];
    expect(text).not.toContain("oct_");
    if (button) {
      const click = tap(r);
      expect(click.actions[0]?.action_id).toBe("mikan.login.confirm");
      await r.github.click(click);
      expect(mounted.pendingGitHub("acme")).toHaveLength(0);
    } else {
      if (!command) throw Error("No confirmation command");
      await r.loginSlash("one", command);
    }
    expect(r.messages.slice(before).some((m) => m.text?.includes("Connected to"))).toBe(true);
  }
  return { mounted, login };
}

test(
  "Google Cloud sign-in grants only the approved repository metadata in a verified DM",
  { timeout: 180_000 },
  async () => {
    const { stateDir, oc } = await cloudOffice();
    const r = await privateReceiptFixture(stateDir, "Check my Cloud account", { office: dm });
    const { mounted, login } = await cloudVault(stateDir, oc, r);
    let sequence = 1000;
    const scenario = (text: string) =>
      privateReceiptFixture(stateDir, text, {
        journal: r.journal,
        firstSequence: (sequence += 100),
        office: dm,
      });
    async function requestCloudButton() {
      const fx = await scenario("Help me connect Google Cloud");
      try {
        const tools = admittedWorkTools(
          fx.journal,
          fixtureEngine(fx.actual),
          undefined,
          mounted.requestLogin,
        )(fx.actual);
        const tool = tools.find((candidate) => candidate.name === "request_login");
        if (!tool) throw Error("Missing connector login tool");
        const result = await runTestTool(tool, { service: "google_cloud" }, { taskId: 1 });
        expect(JSON.stringify(result)).not.toContain("/enroll/");
        const card = fx.prompts.at(-1);
        if (!isRecord(card) || !Array.isArray(card.blocks))
          throw Error("Missing Cloud sign-in card");
        const button: unknown = card.blocks.at(-1)?.elements?.[0];
        if (!isRecord(button) || typeof button.url !== "string")
          throw Error("Missing sign-in button");
        return button.url;
      } finally {
        await fx.close();
      }
    }
    const noReadTool = async () => {
      const fx = await scenario("Read the repository");
      expect(cloudReadTools(fx.actual, r.journal, fixtureEngine(fx.actual), mounted)).toEqual([]);
      await fx.close();
    };
    await r.close();
    await noReadTool();
    await login(await requestCloudButton());

    const reading = await scenario("Describe the metadata Artifact Registry repository");
    const [describe] = cloudReadTools(
      reading.actual,
      r.journal,
      fixtureEngine(reading.actual),
      mounted,
    );
    if (describe?.name !== "describe_gar_repository")
      throw Error("The linked DM has no Cloud read tool");
    const name = "projects/acme-lab-1234/locations/us-central1/repositories/metadata";
    const summary = { name, format: "NPM" };
    const invokeDescribe = async (requested: string) => {
      const reply = await runTestTool(describe, { name: requested });
      const [item] = reply.content;
      if (reply.content.length !== 1 || item?.type !== "text")
        throw Error("Expected one text result");
      return item.text;
    };
    expect(JSON.parse(await invokeDescribe(name))).toEqual(summary);
    expect(await oc.tokens()).toBe(0);
    await expect(
      invokeDescribe("projects/acme-lab-1234/locations/us-central1/repositories/internal"),
    ).rejects.toThrow();
    expect(await oc.tokens()).toBe(0);
    expect((await oc.stats()).reads).toBe(1);
    expect(
      await nativeGcloudDescribe({
        image,
        name,
        async read(requested) {
          const reply = await invokeDescribe(requested);
          expect(JSON.parse(reply)).toEqual(summary);
          return reply;
        },
      }),
    ).toEqual(summary);
    expect(await oc.tokens()).toBe(0);
    expect(await oc.stats()).toMatchObject({ reads: 2, upstream: 0, unexpected: 0 });
    await reading.close();

    await expect(r.loginSlash("one", "forget google_cloud")).resolves.toContain(
      "can no longer use",
    );
    await noReadTool();
    expect(await oc.tokens()).toBe(0);
  },
);

test(
  "native uv and npm on the verified Cloud DM computer without GitHub",
  { timeout: 300_000 },
  async () => {
    const { office, workspace, stateDir, oc } = await cloudOffice();
    const journal = startTurnJournal(
      join(stateDir, "receipt.sqlite"),
      storedOfficeRecords(stateDir, installSessionStorage, workspace),
    );
    onTestFinished(() => journal.close());
    const r = await privateReceiptFixture(stateDir, "Set up my computer", { office: dm, journal });
    const { mounted, login } = await cloudVault(stateDir, oc, r);
    const manager = new DockerContainerManager(image, {
      workspaceRoot: workspace.root,
      engine: "docker",
      githubEgress: githubEgressInstallation(mounted.githubOwnerFor),
      garOwnerFor: (p) => mounted.garOwnerFor(p),
      execFileImpl(file, args) {
        if (args[0] === "pull") throw Error("Requires a cached sandbox image");
        if (args[0] === "run") return runEngine(file, ["run", "--pull=never", ...args.slice(1)]);
        if (args[0] === "network" && args[1] === "create")
          return runEngine(file, ["network", "create", "--internal", ...args.slice(2)]);
        return runEngine(file, args);
      },
    });
    onTestFinished(() => manager.remove(office.key));
    const session = new ActorExecutionResolver(manager).session(office.address, manager);
    const guest = async (script: string) => {
      let stdout = "";
      const result = await session.env()!.exec(
        ["sh", "-ec", script],
        {
          cwd: "/workspace",
          onOutput(text, _, info) {
            if (info.stream === "stdout") stdout += text;
          },
        },
        TEST_CONTEXT,
      );
      if (!result.ok) throw result.error;
      expect(result.value.exitCode, script).toBe(0);
      return stdout.trim();
    };
    const turn = (fx: Fixture, run: () => Promise<void>) =>
      fx.close(async (_, receipt) => {
        await session.resolveForRun(receipt.workspaceProjection());
        try {
          await run();
          return "done";
        } finally {
          session.endRun();
        }
      });
    await turn(r, async () => {
      expect(manager.garEnv(office.key)).toBeUndefined();
      await guest("touch /tmp/persistent-computer");
    });
    await login();
    const linked = await privateReceiptFixture(stateDir, "Install and run the tests", {
      office: dm,
      journal,
      firstSequence: 100,
    });
    const manifest = `[project]
name = "consumer"
version = "0.1.0"
requires-python = ">=3.13"
dependencies = ["acme-demo==1.0.0"]
[[tool.uv.index]]
name = "internal"
url = "https://oauth2accesstoken@${pyHost}${repository}/simple/"
default = true
[project.optional-dependencies]
tests = ["check-extra==1.0.0"]
[dependency-groups]
checks = ["check-group==1.0.0"]
`;
    writeFileSync(join(office.dir, "pyproject.toml"), manifest);
    writeFileSync(
      join(office.dir, "test_native.py"),
      `import unittest, acme_demo, transitonly, check_group, check_extra
from pathlib import Path
class Installed(unittest.TestCase):
    def test_packages(self):
        for package in (acme_demo, transitonly, check_group, check_extra):
            self.assertEqual(Path(package.__file__).with_name("owner.txt").read_text(), package.__name__.replace("_", "-"))
`,
    );
    writeFileSync(
      join(office.dir, "package.json"),
      JSON.stringify({
        name: "consumer",
        version: "1.0.0",
        dependencies: { "@acme/demo": "1.0.0-RC.1" },
      }),
    );
    writeFileSync(
      join(office.dir, ".npmrc"),
      `registry=${npmSource}/\naudit=false\nupdate-notifier=false\nfund=false\nfetch-retries=0\n`,
    );
    await turn(linked, async () => {
      await guest("test -f /tmp/persistent-computer");
      await guest("UV_HTTP_RETRIES=0 uv lock --no-python-downloads");
      const lock = readFileSync(join(office.dir, "uv.lock"), "utf8");
      expect(lock).toContain(`${pySource}/simple`);
      expect(lock).toContain(`${pySource}/acme-demo/${files.wheel}`);
      expect(lock).not.toContain("oauth2accesstoken");
      expect(
        await guest(`uv sync --locked --no-cache
.venv/bin/python -c 'from importlib.util import find_spec; assert not find_spec("check_group") and not find_spec("check_extra")'
touch .venv/keep
.venv/bin/stagepy`),
      ).toBe("synthetic-python");
      await guest(`uv sync --locked --no-cache --group checks --extra tests
test -f .venv/keep
uv run --no-sync python -m unittest test_native`);
      expect(readFileSync(join(office.dir, "uv.lock"), "utf8")).toBe(lock);
      expect(readFileSync(join(office.dir, "pyproject.toml"), "utf8")).toBe(manifest);
      await guest("npm install --cache=/tmp/npm-install");
      expect(readFileSync(join(office.dir, "package-lock.json"), "utf8")).toContain(
        `${npmSource}/@acme/demo/-/@acme/${files.demo}`,
      );
      const beforeCi = (await oc.stats()).upstream;
      expect(
        await guest(`npm ci --cache=/tmp/npm-ci >/dev/null
test -f node_modules/@acme/demo/postinstall-ran
node_modules/.bin/stagejs
cat node_modules/plain-dep/owner.txt`),
      ).toBe("synthetic-js\nplain-dep");
      expect((await oc.stats()).upstream).toBeGreaterThanOrEqual(beforeCi + 2);
    });
    const ca = manager.garEnv(office.key)?.NODE_EXTRA_CA_CERTS;
    if (!ca) throw Error("Missing GAR trust");
    const probe = async (path: string) =>
      (
        await manager.exec(office.key, [
          "sh",
          "-c",
          `curl -s --path-as-is --max-time 30 --resolve ${pyHost}:443:127.0.0.1 --cacert "$1" -o /dev/null -w '%{http_code}:%{exitcode}' "$2" || true`,
          "probe",
          ca,
          `https://${pyHost}${path}`,
        ])
      ).stdout.trim();
    const index = `${repository}/simple/acme-demo/`;
    const wheel = `${repository}/acme-demo/${files.wheel}`;
    expect(await probe(index)).toBe("200:0");
    const beforeDenials = (await oc.stats()).upstream;
    for (const prefix of ["-other", "/../other", "/%2e%2e/other"])
      expect(await probe(`${repository}${prefix}/simple/acme-demo/`)).toBe("403:0");
    expect((await oc.stats()).upstream).toBe(beforeDenials);
    for (const mode of ["html", "truncate"] as const) {
      await oc.mode(mode);
      if (mode === "html") expect(await probe(wheel)).toBe("502:0");
      else {
        const result = await manager.exec(office.key, [
          "sh",
          "-c",
          `curl -s --max-time 30 --cacert "$1" -o /workspace/partial.whl -w '%{http_code}:%{exitcode}' "$2" || true`,
          "probe",
          ca,
          `https://${pyHost}${wheel}`,
        ]);
        expect(result.stdout.trim()).toMatch(/^200:[1-9]\d*$/);
        const partial = readFileSync(join(office.dir, "partial.whl"));
        expect(partial.length).toBeGreaterThan(0);
        expect(partial.length).toBeLessThanOrEqual(oc.wheel.length);
        expect(partial.equals(oc.wheel.subarray(0, partial.length))).toBe(true);
      }
      expect(await oc.tokens()).toBe(0);
    }
    await oc.mode("hold");
    const pending = probe(wheel);
    try {
      await Promise.race([
        oc.nextHold(),
        pending.then(() => {
          throw Error("Download ended before unlink");
        }),
      ]);
      expect(await oc.tokens()).toBeGreaterThan(0);
      expect(await r.loginSlash("one", "forget google_cloud")).toContain("can no longer use");
      expect(await oc.tokens()).toBe(0);
    } finally {
      await oc.release();
    }
    expect(await pending).not.toBe("200:0");
    const afterUnlink = (await oc.stats()).upstream;
    expect(await probe(index)).toMatch(/^(000|403):/);
    expect(await oc.stats()).toMatchObject({ upstream: afterUnlink, unexpected: 0 });
    expect(await oc.tokens()).toBe(0);
  },
);

import { execFile, fork, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, onTestFinished, test, vi } from "vitest";
import type { InstallHost } from "../src/adapters/slack/types.js";
import {
  freeInstallBytes,
  openInstallStage,
  readInstallInputs,
  sweepInstallStages,
} from "../src/office/install-stage.js";
import {
  admittedOwnerWork,
  admittedWorkTools,
  cloudReadTools,
} from "../src/runtime/live-receipts.js";
import { installAdmission, privateInstalls } from "../src/runtime/private-install.js";
import { enrollmentNoticeDelivery } from "../src/runtime/reply-outbox.js";
import { DockerContainerManager } from "../src/sandbox/provisioner.js";
import { personalToolInvocations } from "../src/sessions/session-store.js";
import { issueTestLink } from "../src/test/fixtures/host-links.js";
import { fixtureJournalFiles } from "../src/test/fixtures/open-connector/dispatch.js";
import { privateReceiptFixture } from "../src/test/fixtures/vault-private-receipt.js";
import { runTestTool } from "../src/test/tool-api.js";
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

function engine(...args: string[]) {
  return runEngine("docker", args, { maxBuffer: 8 * 1024 * 1024 }).then((r) => r.stdout.trim());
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
      ]),
      { stdio: ["pipe", "ignore", "inherit"] },
    );
    child.on("error", fail);
    child.on("close", (code) => (code === 0 ? done() : fail(Error("artifact build failed"))));
    child.stdin.end(readFileSync(new URL("./private-install-artifacts.py", import.meta.url)));
  });
}
function projects(dir: string) {
  const read = (file: string) => readFileSync(join(dir, file));
  const integrity = (file: string) =>
    "sha512-" + createHash("sha512").update(read(file)).digest("base64");
  const sha256 = (file: string) => createHash("sha256").update(read(file)).digest("hex");
  const wheel = (name: string, file: string, dependencies: string) =>
    `[[package]]\nname = "${name}"\nversion = "1.0.0"\nsource = { registry = "${pySource}/simple/" }\n${dependencies}wheels = [\n    { url = "${pySource}/${name}/${file}", hash = "sha256:${sha256(file)}" },\n]\n`;
  return {
    npm: {
      "package.json": JSON.stringify({
        name: "consumer",
        version: "1.0.0",
        dependencies: { "@acme/demo": "1.0.0-RC.1" },
      }),
      "package-lock.json": JSON.stringify({
        name: "consumer",
        version: "1.0.0",
        lockfileVersion: 3,
        requires: true,
        packages: {
          "": { name: "consumer", version: "1.0.0", dependencies: { "@acme/demo": "1.0.0-RC.1" } },
          "node_modules/@acme/demo": {
            version: "1.0.0-RC.1",
            resolved: `${npmSource}/@acme/demo/-/@acme/${files.demo}`,
            integrity: integrity(files.demo),
            hasInstallScript: true,
            dependencies: { "plain-dep": "1.0.0" },
            bin: { stagejs: "bin/hello.js" },
          },
          "node_modules/plain-dep": {
            version: "1.0.0",
            resolved: `${npmSource}/plain-dep/-/${files.plain}`,
            integrity: integrity(files.plain),
          },
        },
      }),
    },
    uv: {
      "pyproject.toml": `[project]\nname="consumer"\nversion="0.1.0"\nrequires-python=">=3.13"\ndependencies=["acme-demo==1.0.0"]\n[[tool.uv.index]]\nname="internal"\nurl="${pySource.replace("https://", "https://oauth2accesstoken@")}/simple/"\ndefault=true\n`,
      "uv.lock": [
        'version = 1\nrevision = 3\nrequires-python = ">=3.13"\n',
        wheel("acme-demo", files.wheel, 'dependencies = [\n    { name = "transitonly" },\n]\n'),
        '[[package]]\nname = "consumer"\nversion = "0.1.0"\nsource = { virtual = "." }\ndependencies = [\n    { name = "acme-demo" },\n]\n\n[package.metadata]\nrequires-dist = [{ name = "acme-demo", specifier = "==1.0.0" }]\n',
        wheel("transitonly", files.transit, ""),
      ].join("\n"),
    },
  };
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
    admin,
    api,
    artifacts: join(dir, "artifacts"),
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
async function proposal(fx: Fixture, input: Record<string, string>) {
  const tools = admittedWorkTools(fx.journal, fixtureEngine(fx.actual))(fx.actual);
  const tool = tools.find((candidate) => candidate.name === "propose_install");
  if (!tool) throw Error("propose_install is not registered");
  return runTestTool(tool, input, { taskId: 1 });
}
function tap(fx: Fixture) {
  const prompt = fx.prompts.at(-1);
  if (!isRecord(prompt) || !Array.isArray(prompt.blocks) || typeof prompt.text !== "string")
    throw Error("Missing install prompt");
  const button: unknown = prompt.blocks.at(-1)?.elements?.[0];
  if (!isRecord(button) || typeof button.value !== "string") throw Error("Missing install button");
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

test(
  "a verified DM can describe an allowed Cloud repository without widening approved private installs",
  { timeout: 1_200_000 },
  async () => {
    const checkout = process.env.MIKAN_TEST_CLOUD_OC_CHECKOUT;
    if (!checkout)
      throw Error(
        "Set MIKAN_TEST_CLOUD_OC_CHECKOUT to the Cloud read and download-capable OC checkout",
      );
    const root = mkdtempSync(
      join(
        realpathSync(process.env.MIKAN_TEST_FIXTURE_ROOT ?? process.cwd()),
        ".mikan-install-e2e-",
      ),
    );
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const paths = { root: join(root, "work"), stateDir: join(root, "state") };
    mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
    const stateDir = realpathSync(paths.stateDir);
    const workspace = createWorkspace(paths);
    const office = workspace.office({ platform: "slack", conversationId: dm });
    office.ensure();
    const owner = createHash("sha256").update(resolve(workspace.root)).digest("hex");
    const execFileImpl = (file: string, args: string[]) => {
      if (args[0] === "pull") throw Error("Requires a cached sandbox image");
      return runEngine(file, args);
    };
    const manager = new DockerContainerManager(image, {
      workspaceRoot: workspace.root,
      execFileImpl,
    });
    const computer = DockerContainerManager.containerName(office.key);
    const installers = () =>
      engine(
        "ps",
        "-aq",
        "--filter",
        "label=mikan.installer",
        "--filter",
        `label=mikan.workspace=${owner}`,
      );
    const networks = () =>
      engine(
        "network",
        "ls",
        "-q",
        "--filter",
        `label=mikan.workspace=${owner}`,
        "--filter",
        "name=installer",
      );
    onTestFinished(async () => {
      for (const id of (await installers()).split("\n").filter(Boolean))
        await engine("rm", "-f", id);
      await engine("rm", "-f", computer).catch(() => undefined);
      for (const id of (await networks()).split("\n").filter(Boolean))
        await engine("network", "rm", id);
      await engine("network", "rm", DockerContainerManager.networkName(office.key)).catch(
        () => undefined,
      );
    });
    const oc = await issuer(checkout, root);
    const sources = projects(oc.artifacts);
    function project(directory: string, tool: "npm" | "uv") {
      const dir = join(office.dir, directory);
      mkdirSync(dir, { recursive: true });
      for (const [name, text] of Object.entries(sources[tool]))
        writeFileSync(join(dir, name), text);
      return dir;
    }
    const inComputer = (script: string) => engine("exec", computer, "sh", "-c", script);
    await manager.provision(office.key, {
      mounts: [{ source: office.dir, target: "/workspace" }],
      conversationId: dm,
    });

    let vault: Awaited<ReturnType<typeof mountPersonalVault>> | undefined;
    const installs = privateInstalls({
      workspaceRoot: () => workspace.root,
      office: (channel) => (channel === dm ? { key: office.key, dir: office.dir } : undefined),
      available: () => !!vault?.cloudDownloads,
      cloudAccount: (person, place) => vault?.cloudAccount(person, place),
      async downloadCloud(holder, request) {
        if (!vault) throw Error("OpenConnector unavailable");
        await vault.downloadCloud(holder, request);
      },
      installer: (options) => manager.installer(options),
      freeBytes: freeInstallBytes,
    });
    const outcomes: string[] = [];
    const waiting: (() => void)[] = [];
    let dispatched = 0;
    const installHost: InstallHost = {
      available: installs.available,
      review: installs.review,
      dispatch(target, approved, report) {
        dispatched++;
        installs.dispatch(
          target,
          approved as Parameters<typeof installs.dispatch>[1],
          async (text) => {
            await report(text);
            outcomes.push(text);
            waiting.shift()?.();
          },
        );
      },
    };
    const nextOutcome = () =>
      new Promise<string>((done) => waiting.push(() => done(outcomes.at(-1) ?? "")));
    onTestFinished(() => installs.close());

    const r = await privateReceiptFixture(stateDir, "Please install the dependencies", {
      office: dm,
      installHost,
    });
    let now = Date.now();
    const pageOrigin = "https://mikan.invalid";
    vault = await mountPersonalVault({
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
      installAdmission,
      readLoginDecision: r.github.read,
      installReceipt: r.enrollment.installReceipt,
      readReceipt: r.enrollment.readReceipt,
      connectNotices: enrollmentNoticeDelivery([r.github.recovery]),
    });
    const mounted = vault;
    onTestFinished(() => mounted.close());
    r.github.connect(mounted);
    expect(mounted.cloudDownloads).toBe(true);
    expect(mounted.cloudReads).toBe(true);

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
    async function login(button = false) {
      const before = r.messages.length;
      const link = button ? await requestCloudButton() : await r.loginSlash("one", "google_cloud");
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
    let sequence = 1000;
    const scenario = (text = "Please install the dependencies") =>
      privateReceiptFixture(stateDir, text, {
        journal: r.journal,
        firstSequence: (sequence += 100),
        office: dm,
        installHost,
      });
    async function proposed(directory: string, tool: "npm" | "uv") {
      const fx = await scenario();
      await proposal(fx, { manager: tool, directory });
      await fx.close();
      return { fx, body: tap(fx) };
    }
    async function settled() {
      expect(await oc.tokens()).toBe(0);
      expect(await installers()).toBe("");
      expect(await networks()).toBe("");
      const stages = join(workspace.root, ".mikan-install");
      expect(existsSync(stages) ? readdirSync(stages) : []).toEqual([]);
      expect((await oc.stats()).unexpected).toBe(0);
    }

    project("apps/web", "npm");
    await expect(
      proposal(r, { manager: "npm", directory: "apps/web", source: npmSource }),
    ).rejects.toThrow("propose_install is not registered");
    await r.close();
    const unlinked = await scenario();
    await expect(
      proposal(unlinked, { manager: "npm", directory: "apps/web", source: npmSource }),
    ).rejects.toThrow("No confirmed Google Cloud account");
    expect(
      cloudReadTools(unlinked.actual, r.journal, fixtureEngine(unlinked.actual), mounted),
    ).toEqual([]);
    await unlinked.close();
    await login();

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

    await oc.mode("hold");
    const first = await proposed("apps/web", "npm");
    expect(first.body.message.text).toContain("Private source: " + npmSource);
    const held = oc.nextHold();
    const finished = nextOutcome();
    await first.fx.github.click(first.body);
    await held;
    const [installer] = (await installers()).split("\n");
    if (!installer) throw Error("No installer container");
    const address = await engine(
      "inspect",
      "-f",
      "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
      installer,
    );
    const reach = `node -e 'const s=require("node:net").connect({host:process.argv[1],port:443,timeout:3000});s.once("connect",()=>{console.log("open");s.destroy()});s.once("timeout",()=>{console.log("closed");s.destroy()});s.once("error",()=>console.log("closed"))'`;
    expect(await inComputer(`${reach} ${address}; ${reach} 127.0.0.1`)).toBe("closed\nclosed");
    expect(
      await inComputer(
        `env | grep -ic -e proxy -e ca_cert -e ssl_cert || true; grep -c pkg.dev /etc/hosts || true; test -e /scratch && echo scratch || true; ls /workspace/apps/web | tr '\\n' ' '`,
      ),
    ).toBe("0\n0\npackage-lock.json package.json");
    const inside = (script: string) => engine("exec", installer, "sh", "-c", script);
    const secret = `${oc.admin.slice(0, -1)}[${oc.admin.slice(-1)}]`;
    expect(await inside("grep -c pkg.dev /etc/hosts; env | grep -ic proxy || true")).toBe("1\n0");
    expect(
      await inside(
        `cat /proc/[0-9]*/environ /proc/[0-9]*/cmdline 2>/dev/null | tr '\\0' '\\n' | grep -c -e 'oct[_]' -e 'Beare[r]' -e '${secret}' || true; grep -rl -e 'oct[_]' -e '${secret}' /scratch 2>/dev/null | wc -l`,
      ),
    ).toBe("0\n0");
    expect(
      await inside(
        `cd /workspace/apps/web; (mv package-lock.json moved 2>&1 || true) | grep -c 'Read-only'; ls /workspace; ls -A /workspace/apps`,
      ),
    ).toBe("1\napps\nweb");
    const outstanding = await oc.tokens();
    expect(outstanding).toBeGreaterThan(0);
    const upstreamBefore = (await oc.stats()).upstream;
    const probe = `node -e 'const https=require("node:https"),ca=require("node:fs").readFileSync("/scratch/relay.crt");const get=(path)=>new Promise((done)=>https.get({host:"${npmHost}",path,ca,agent:false},(res)=>{res.resume();res.on("end",()=>done(res.statusCode))}).on("error",()=>done("error")));(async()=>{const seen=[];for(const path of process.argv.slice(1))seen.push(await get(path));console.log(seen.join(" "))})()'`;
    const escapes = [
      `${repository}/../other/a/-/a-1.0.0.tgz`,
      `${repository}/%2e%2e/other/a/-/a-1.0.0.tgz`,
      `${repository}/@acme%2fdemo`,
      "/acme-lab-1234/other/a/-/a-1.0.0.tgz",
    ];
    expect(await inside(`${probe} ${escapes.join(" ")}`)).toBe("502 502 502 403");
    expect((await oc.stats()).upstream).toBe(upstreamBefore);
    expect(await oc.tokens()).toBe(outstanding);
    await oc.release();
    expect(await finished).toBe(
      "Installed the locked dependencies in apps/web with npm ci. Install scripts were not run.",
    );
    expect(
      await inComputer(
        "cd /workspace/apps/web && node_modules/.bin/stagejs && cat node_modules/plain-dep/owner.txt && echo && ls node_modules/@acme/demo | grep -c postinstall-ran || true",
      ),
    ).toBe("synthetic-js\nplain-dep\n0");
    expect((await oc.stats()).upstream).toBe(2);
    await settled();

    await oc.mode("ok");
    await first.fx.github.click(first.body);
    project("apps/api", "uv");
    const second = await proposed("apps/api", "uv");
    const forged = [
      { ...second.body, user: { id: "two" } },
      {
        ...second.body,
        channel: { id: "DM-two" },
        container: { ...second.body.container, channel_id: "DM-two" },
      },
      { ...second.body, team: { id: "other" } },
      { ...second.body, actions: [{ ...second.body.actions[0]!, value: randomUUID() }] },
      { ...second.body, message: { ...second.body.message, text: second.body.message.text + " " } },
      { ...second.body, actions: first.body.actions },
    ];
    for (const body of forged) await second.fx.github.click(body);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 301_000);
    await second.fx.github.click(second.body);
    clock.mockRestore();
    await second.fx.github.click(second.body);
    expect(dispatched).toBe(1);
    expect((await oc.stats()).upstream).toBe(2);
    expect(
      lstatSync(join(office.dir, "apps/api/.venv"), { throwIfNoEntry: false }),
    ).toBeUndefined();

    const third = await proposed("apps/api", "uv");
    expect(third.body.message.text).toContain("Private source: " + pySource);
    const uvDone = nextOutcome();
    await third.fx.github.click(third.body);
    expect(await uvDone).toBe(
      "Installed the locked dependencies in apps/api with uv sync. Install scripts were not run.",
    );
    expect(
      await inComputer(
        "cd /workspace/apps/api && head -1 .venv/bin/stagepy && .venv/bin/stagepy && cat .venv/lib/python*/site-packages/transitonly/owner.txt",
      ),
    ).toBe("#!/workspace/apps/api/.venv/bin/python\nsynthetic-python\ntransitonly");
    await settled();

    const again = await scenario();
    await expect(
      proposal(again, { manager: "npm", directory: "apps/web", source: npmSource }),
    ).rejects.toThrow("node_modules already exists there");
    await again.close();
    project("apps/two", "npm");
    const raced = await proposed("apps/two", "npm");
    await inComputer(
      "mkdir /workspace/apps/two/node_modules && echo keep > /workspace/apps/two/node_modules/sentinel",
    );
    const before = raced.fx.messages.length;
    await raced.fx.github.click(raced.body);
    expect(raced.fx.messages.slice(before).map((m) => m.text?.slice(0, 44))).toEqual([
      "The files or the account changed after this ",
    ]);
    expect(dispatched).toBe(2);

    project("apps/three", "npm");
    await oc.mode("hold");
    const appearing = await proposed("apps/three", "npm");
    const heldAgain = oc.nextHold();
    const appeared = nextOutcome();
    await appearing.fx.github.click(appearing.body);
    await heldAgain;
    await inComputer(
      "mkdir /workspace/apps/three/node_modules && echo keep > /workspace/apps/three/node_modules/sentinel",
    );
    await oc.release();
    expect(await appeared).toBe(
      "Nothing was installed in apps/three: node_modules appeared during the install. I did not retry.",
    );
    expect(readdirSync(join(office.dir, "apps/three/node_modules"))).toEqual(["sentinel"]);
    await settled();

    for (const [directory, mode] of [
      ["apps/four", "html"],
      ["apps/five", "truncate"],
    ] as const) {
      project(directory, "npm");
      await oc.mode(mode);
      const failing = await proposed(directory, "npm");
      const failed = nextOutcome();
      await failing.fx.github.click(failing.body);
      expect(await failed).toMatch(
        new RegExp(
          `^Nothing was installed in ${directory}: (a private download was refused|the package manager reported an error)\\. I did not retry\\.$`,
        ),
      );
      expect(readdirSync(join(office.dir, directory)).toSorted()).toEqual([
        "package-lock.json",
        "package.json",
      ]);
      await settled();
    }

    project("apps/six", "npm");
    await oc.mode("hold");
    const revoked = await proposed("apps/six", "npm");
    const heldForget = oc.nextHold();
    const forgotten = nextOutcome();
    await revoked.fx.github.click(revoked.body);
    await heldForget;
    expect(await r.loginSlash("one", "forget google_cloud")).toContain("can no longer use");
    expect(await forgotten).toMatch(/^Nothing was installed in apps\/six: /);
    await oc.release();
    expect(readdirSync(join(office.dir, "apps/six")).toSorted()).toEqual([
      "package-lock.json",
      "package.json",
    ]);
    await settled();
    const afterForget = await scenario();
    await expect(
      proposal(afterForget, { manager: "npm", directory: "apps/six", source: npmSource }),
    ).rejects.toThrow("No confirmed Google Cloud account");
    expect(
      cloudReadTools(afterForget.actual, r.journal, fixtureEngine(afterForget.actual), mounted),
    ).toEqual([]);
    await afterForget.close();

    await oc.mode("ok");
    await login(true);
    const stale = await proposed("apps/six", "npm");
    await login();
    const count = dispatched;
    await stale.fx.github.click(stale.body);
    expect(dispatched).toBe(count);
    const control = await proposed("apps/six", "npm");
    const controlled = nextOutcome();
    await control.fx.github.click(control.body);
    expect(await controlled).toBe(
      "Installed the locked dependencies in apps/six with npm ci. Install scripts were not run.",
    );
    await settled();

    project("apps/seven", "npm");
    await oc.mode("hold");
    const interrupted = await proposed("apps/seven", "npm");
    const heldRestart = oc.nextHold();
    const abandoned = nextOutcome();
    await interrupted.fx.github.click(interrupted.body);
    await heldRestart;
    expect(await installers()).not.toBe("");
    const restarted = () =>
      new DockerContainerManager(image, { workspaceRoot: workspace.root, execFileImpl }).reconcile(
        workspace.root,
      );
    await restarted();
    expect(await installers()).toBe("");
    expect(await networks()).toBe("");
    expect(await abandoned).toMatch(/^Nothing was installed in apps\/seven: /);
    await oc.release();
    sweepInstallStages(workspace.root);
    expect(readdirSync(join(office.dir, "apps/seven")).toSorted()).toEqual([
      "package-lock.json",
      "package.json",
    ]);
    await settled();

    const crashedInputs = readInstallInputs(office.dir, "apps/seven", "npm");
    if (typeof crashedInputs === "string") throw Error(crashedInputs);
    const crashed = openInstallStage({
      root: workspace.root,
      office: office.key,
      directory: "apps/seven",
      manager: "npm",
      inputs: crashedInputs,
    });
    await manager.installer({
      mounts: crashed.mounts,
      workdir: crashed.workdir,
      host: npmHost,
      lifetimeSeconds: 120,
      computer: office.key,
    });
    writeFileSync(
      join(crashed.scratch, "..", "claim.json"),
      JSON.stringify({ office: office.key, directory: "apps/seven", output: "node_modules" }),
    );
    mkdirSync(join(office.dir, "apps/seven/node_modules"), { mode: 0o300 });
    expect((await installers()).split("\n").filter(Boolean)).toHaveLength(1);
    await restarted();
    expect(sweepInstallStages(workspace.root)).toBe(1);
    expect(readdirSync(join(office.dir, "apps/seven")).toSorted()).toEqual([
      "package-lock.json",
      "package.json",
    ]);
    await settled();

    await oc.mode("ok");
    project("apps/eight", "npm");
    const lost = await proposed("apps/eight", "npm");
    const total = dispatched;
    await lost.fx.restart();
    await lost.fx.github.click(lost.body);
    expect(dispatched).toBe(total);
    expect(readdirSync(join(office.dir, "apps/eight")).toSorted()).toEqual([
      "package-lock.json",
      "package.json",
    ]);
    await settled();
  },
);

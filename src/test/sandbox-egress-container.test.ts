import { execFile, execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { createEgressHost, githubCliProfile } from "../sandbox/egress/host.js";
import { createCertificateAuthority, issueServerCertificate } from "../sandbox/egress/proxy.js";
import type { EgressHost, LaunchSpec, WorkEgress } from "../sandbox/egress/types.js";
import { containerEngine } from "../sandbox/engine.js";
import { publishedSandboxImage } from "../sandbox/published-image.js";
import {
  ALICE_TOKEN,
  BOB_TOKEN,
  PRINCIPALS,
  TestWork,
  type TestEffect,
} from "./fixtures/egress/harness.js";
import { fakeGithub, keepaliveClient, programSource } from "./fixtures/egress/guest-programs.js";

const execFileAsync = promisify(execFile);
const ENGINE = containerEngine();
const IMAGE = process.env.MIKAN_EGRESS_TEST_IMAGE ?? publishedSandboxImage();
const FAKE_HOSTS = ["github.com", "api.github.com", "evil.example.com"];

function available(): boolean {
  if (spawnSync(ENGINE, ["info"], { stdio: "ignore" }).status !== 0) return false;
  return spawnSync(ENGINE, ["image", "inspect", IMAGE], { stdio: "ignore" }).status === 0;
}

const suffix = randomUUID().slice(0, 8);
const network = `mikan-egress-test-${suffix}`;
const alice = `mikan-egress-alice-${suffix}`;
const bob = `mikan-egress-bob-${suffix}`;
const fake = `mikan-egress-fake-${suffix}`;
const hostLog: string[] = [];
const LS_REMOTE = "git ls-remote https://github.com/acme/repo.git";
let host: EgressHost<TestEffect>;
const forcedUids: number[] = [];

interface Started {
  egress: WorkEgress;
  work: TestWork;
  spec: LaunchSpec;
  uid: string;
  env: Record<string, string>;
}

function engine(args: string[], input?: string): string {
  return execFileSync(ENGINE, args, { input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
}

async function run(container: string, user: string, env: Record<string, string>, script: string) {
  const envArgs = Object.entries(env).flatMap(([name, value]) => ["-e", `${name}=${value}`]);
  try {
    const { stdout, stderr } = await execFileAsync(ENGINE, [
      "exec",
      "--user",
      user,
      ...envArgs,
      container,
      "sh",
      "-c",
      script,
    ]);
    return { ok: true, output: stdout + stderr };
  } catch (error) {
    const failed = error as { stdout?: string; stderr?: string };
    return { ok: false, output: `${failed.stdout ?? ""}${failed.stderr ?? ""}` };
  }
}

function sandbox(name: string): void {
  engine([
    "run",
    "-d",
    "--name",
    name,
    "--network",
    network,
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--entrypoint",
    "sleep",
    IMAGE,
    "infinity",
  ]);
}

function writeFile(container: string, path: string, content: string, mode: number): void {
  const directory = path.slice(0, path.lastIndexOf("/"));
  engine(
    [
      "exec",
      "-i",
      "--user",
      "0",
      container,
      "sh",
      "-c",
      `mkdir -p '${directory}' && cat > '${path}' && chmod ${mode.toString(8)} '${path}'`,
    ],
    content,
  );
}

async function startWork(work: TestWork, container: string): Promise<Started> {
  const { egress } = work.open(host, container);
  const spec = host.launchSpec(await egress.attach());
  const profile = githubCliProfile(spec, "/usr/bin/gh");
  for (const file of profile.files) writeFile(container, file.path, file.content, file.mode);
  return {
    egress,
    work,
    spec,
    uid: String(spec.runAsUid),
    env: {
      ...profile.env,
      HOME: `/tmp/home-${spec.runAsUid}`,
      PATH: `${profile.pathPrepend}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
    },
  };
}

function upstreamCalls(): {
  host: string;
  method: string;
  path: string;
  principal: string | null;
}[] {
  const text = spawnSync(ENGINE, ["exec", fake, "cat", "/tmp/calls.jsonl"], { encoding: "utf8" });
  return (text.stdout ?? "")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function instanceId(container: string): string {
  return engine(["inspect", "--format", "{{.Id}}", container]).trim();
}

function sidecars(instance: string): string[] {
  const listed = engine(["ps", "-aq", "--filter", `label=mikan.egress-instance=${instance}`]);
  return listed.split("\n").filter(Boolean);
}

function guestFile(container: string, path: string): string {
  return spawnSync(ENGINE, ["exec", container, "cat", path], { encoding: "utf8" }).stdout ?? "";
}

describe.skipIf(!available())("egress broker in real containers", () => {
  const aliceWork = new TestWork(ALICE_TOKEN);
  let aliceLease: Started;

  beforeAll(async () => {
    engine(["network", "create", network]);
    const authority = createCertificateAuthority("fake github test root");
    const certificates = Object.fromEntries(
      FAKE_HOSTS.map((name) => [name, issueServerCertificate(authority, name)]),
    );
    engine([
      "run",
      "-d",
      "--name",
      fake,
      "--network",
      network,
      ...FAKE_HOSTS.flatMap((name) => ["--network-alias", name]),
      "-e",
      `FAKE_CERTIFICATES=${JSON.stringify(certificates)}`,
      "-e",
      `FAKE_PRINCIPALS=${JSON.stringify(PRINCIPALS)}`,
      "--entrypoint",
      "node",
      IMAGE,
      "-e",
      programSource(fakeGithub),
    ]);
    sandbox(alice);
    sandbox(bob);
    await vi.waitFor(
      () =>
        expect(spawnSync(ENGINE, ["logs", fake], { encoding: "utf8" }).stdout).toContain("ready"),
      { timeout: 30_000, interval: 200 },
    );
    host = createEgressHost<TestEffect>({
      engine: ENGINE,
      image: IMAGE,
      upstreamCa: authority.certificate.pem,
      diagnostics: (code) => hostLog.push(code),
      candidateUid: () => forcedUids.shift() ?? 100_000 + Math.floor(Math.random() * 1e8),
    });
    aliceLease = await startWork(aliceWork, alice);
  }, 120_000);

  afterAll(async () => {
    await host?.stop();
    for (const name of [alice, bob]) {
      const id = spawnSync(ENGINE, ["inspect", "--format", "{{.Id}}", name], { encoding: "utf8" });
      for (const sidecar of id.status === 0 ? sidecars(id.stdout.trim()) : []) {
        spawnSync(ENGINE, ["rm", "-f", sidecar], { stdio: "ignore" });
      }
    }
    for (const name of [alice, bob, fake]) {
      spawnSync(ENGINE, ["rm", "-f", name], { stdio: "ignore" });
    }
    spawnSync(ENGINE, ["network", "rm", network], { stdio: "ignore" });
  }, 60_000);

  test("git clone, fetch and push and gh API act as the DM owner", async () => {
    const before = upstreamCalls().length;
    const result = await run(
      alice,
      aliceLease.uid,
      aliceLease.env,
      [
        "set -e",
        'mkdir -p "$HOME" && cd "$HOME"',
        "git clone --quiet https://github.com/acme/repo.git",
        "cd repo && git fetch --quiet origin",
        "git -c user.name=alice -c user.email=alice@example.com commit --quiet --allow-empty -m e",
        "git push --quiet origin HEAD:main",
        "gh api /user --jq .login",
        "gh auth token || true",
      ].join("\n"),
    );
    expect(result).toMatchObject({ ok: true, output: expect.stringContaining("alice") });
    expect(result.output).not.toContain(ALICE_TOKEN);
    const calls = upstreamCalls().slice(before);
    expect(calls.some((call) => call.path.endsWith("/git-receive-pack"))).toBe(true);
    expect(calls.some((call) => call.host === "api.github.com" && call.path === "/user")).toBe(
      true,
    );
    expect(calls.every((call) => call.principal === "alice")).toBe(true);
    expect(aliceWork.claims.map((claim) => claim.kind)).toEqual(["git"]);
    expect(aliceWork.outcomes).toEqual(["acknowledged"]);
  }, 120_000);

  test("a sibling uid or root in the same DM cannot use the route", async () => {
    const before = upstreamCalls().length;
    for (const user of [String(aliceLease.spec.runAsUid + 1), "0"]) {
      const result = await run(alice, user, { ...aliceLease.env, HOME: "/tmp" }, LS_REMOTE);
      expect(result.ok).toBe(false);
    }
    expect(upstreamCalls()).toHaveLength(before);
  }, 60_000);

  test("another DM cannot reach this DM's route", async () => {
    const before = upstreamCalls().length;
    const port = aliceLease.spec.loopbackProxyPort;
    const url = "https://github.com/acme/repo.git/info/refs?service=git-upload-pack";
    const result = await run(
      bob,
      aliceLease.uid,
      {},
      `curl -sS --max-time 5 --proxy http://127.0.0.1:${port} ${url}`,
    );
    expect(result.ok).toBe(false);
    const bobWork = await startWork(new TestWork(BOB_TOKEN), bob);
    const own = await run(
      bob,
      bobWork.uid,
      bobWork.env,
      'mkdir -p "$HOME" && gh api /user --jq .login',
    );
    expect(own.output.trim()).toBe("bob");
    expect(
      upstreamCalls()
        .slice(before)
        .map((call) => call.principal),
    ).toEqual(["bob"]);
    await bobWork.egress.close();
  }, 60_000);

  test("a foreign host and a redirect to it are refused before contact", async () => {
    const port = aliceLease.spec.loopbackProxyPort;
    const direct = await run(
      alice,
      aliceLease.uid,
      aliceLease.env,
      `curl -sS --max-time 5 --proxy http://127.0.0.1:${port} https://evil.example.com/`,
    );
    expect(direct.ok).toBe(false);
    const redirected = await run(alice, aliceLease.uid, aliceLease.env, "gh api /repos/acme/moved");
    expect(redirected.ok).toBe(false);
    expect(upstreamCalls().filter((call) => call.host === "evil.example.com")).toEqual([]);
  }, 60_000);

  test("the token and CA key are absent from guest env, processes, files and logs", async () => {
    await run(alice, aliceLease.uid, aliceLease.env, "nohup sleep 30 >/dev/null 2>&1 &");
    const half = Math.floor(ALICE_TOKEN.length / 2);
    const needle = { HEAD: ALICE_TOKEN.slice(0, half), TAIL: ALICE_TOKEN.slice(half) };
    const scan = await run(
      alice,
      "0",
      needle,
      [
        "for p in /proc/[0-9]*; do cat $p/environ $p/cmdline 2>/dev/null; echo; done",
        "ps auxww",
        "grep -rIal --exclude-dir=node-compile-cache -- '-----BEGIN PRIVATE KEY-----' /tmp /run /root /etc/ssl 2>/dev/null && echo KEY-FILE-$((40+2)) || true",
        'grep -rIal -- "$HEAD$TAIL" /tmp /run /root /etc /home /var 2>/dev/null && echo TOKEN-FILE-$((40+2)) || true',
      ].join("\n"),
    );
    expect(scan.output).toContain("sleep 30");
    expect(scan.output).not.toContain(ALICE_TOKEN);
    expect(scan.output).not.toContain("TOKEN-FILE-42");
    expect(scan.output).not.toContain("KEY-FILE-42");
    for (const sidecar of sidecars(instanceId(alice))) {
      expect(engine(["inspect", sidecar])).not.toContain(ALICE_TOKEN);
      const logs = spawnSync(ENGINE, ["logs", sidecar], { encoding: "utf8" });
      expect(`${logs.stdout}${logs.stderr}`).not.toContain(ALICE_TOKEN);
    }
    expect(hostLog.join("\n")).not.toContain(ALICE_TOKEN);
    const hostProcesses = spawnSync("ps", ["-axww", "-o", "command"], { encoding: "utf8" }).stdout;
    expect(hostProcesses).not.toContain(ALICE_TOKEN);
  }, 60_000);

  test("revoke, close, stale keep-alive, surviving child and uid reuse make no call", async () => {
    const work = new TestWork(ALICE_TOKEN);
    const lease = await startWork(work, alice);
    const out = `/tmp/keepalive-${lease.uid}`;
    const go = `/tmp/go-${lease.uid}`;
    engine([
      "exec",
      "-d",
      "--user",
      lease.uid,
      alice,
      "node",
      "-e",
      programSource(keepaliveClient),
      String(lease.spec.loopbackProxyPort),
      `${lease.env.GIT_CONFIG_VALUE_1}`,
      out,
      go,
    ]);
    await vi.waitFor(() => expect(guestFile(alice, out)).toContain("200"), { timeout: 20_000 });
    engine([
      "exec",
      "-d",
      "--user",
      lease.uid,
      ...Object.entries(lease.env).flatMap(([name, value]) => ["-e", `${name}=${value}`]),
      alice,
      "sh",
      "-c",
      `while [ ! -f ${go} ]; do sleep 0.1; done; ${LS_REMOTE} > ${out}.child 2>&1; echo exit=$? >> ${out}.child`,
    ]);
    work.revoke();
    const revoked = await run(alice, lease.uid, lease.env, LS_REMOTE);
    expect(revoked.output).toContain("this request is not authorized");
    const before = upstreamCalls().length;
    await lease.egress.close();
    engine(["exec", "--user", "0", alice, "touch", go]);
    await vi.waitFor(() => expect(guestFile(alice, `${out}.child`)).toMatch(/exit=[1-9]/), {
      timeout: 20_000,
    });
    await vi.waitFor(() => expect(guestFile(alice, out)).toMatch(/closed|error/), {
      timeout: 20_000,
    });
    const next = await startWork(new TestWork(ALICE_TOKEN), alice);
    expect(next.uid).not.toBe(lease.uid);
    const reused = await run(
      alice,
      lease.uid,
      { ...lease.env, GIT_CONFIG_VALUE_0: `http://127.0.0.1:${next.spec.loopbackProxyPort}` },
      LS_REMOTE,
    );
    expect(reused.ok).toBe(false);
    expect(upstreamCalls()).toHaveLength(before);
    await next.egress.close();
  }, 120_000);

  test("a replaced container under the same name gets a new sidecar; old routes are dead", async () => {
    const old = await startWork(new TestWork(BOB_TOKEN), bob);
    const oldInstance = instanceId(bob);
    expect(sidecars(oldInstance)).toHaveLength(1);
    spawnSync(ENGINE, ["rm", "-f", bob], { stdio: "ignore" });
    sandbox(bob);
    await expect(old.egress.attach()).rejects.toThrow(/closed/);
    expect(sidecars(oldInstance)).toEqual([]);
    const fresh = await startWork(new TestWork(BOB_TOKEN), bob);
    expect(sidecars(instanceId(bob))).toHaveLength(1);
    const before = upstreamCalls().length;
    const stale = await run(
      bob,
      old.uid,
      { ...old.env, GIT_CONFIG_VALUE_0: `http://127.0.0.1:${old.spec.loopbackProxyPort}` },
      LS_REMOTE,
    );
    expect(stale.ok).toBe(false);
    expect(upstreamCalls()).toHaveLength(before);
    const own = await run(
      bob,
      fresh.uid,
      fresh.env,
      'mkdir -p "$HOME" && gh api /user --jq .login',
    );
    expect(own.output.trim()).toBe("bob");
    await fresh.egress.close();
    expect(sidecars(instanceId(bob))).toEqual([]);
  }, 120_000);

  test("recovery after a crash removes every sidecar before routes are reused", async () => {
    const crashed = createEgressHost<TestEffect>({
      engine: ENGINE,
      image: IMAGE,
      upstreamCa: undefined,
    });
    const route = await new TestWork(ALICE_TOKEN).open(crashed, alice).egress.attach();
    const spec = crashed.launchSpec(route);
    const live = sidecars(instanceId(alice));
    expect(live.length).toBeGreaterThan(0);
    const restarted = createEgressHost<TestEffect>({
      engine: ENGINE,
      image: IMAGE,
      upstreamCa: undefined,
    });
    await restarted.recover();
    expect(sidecars(instanceId(alice))).toEqual([]);
    const before = upstreamCalls().length;
    const stale = await run(
      alice,
      String(spec.runAsUid),
      {
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "http.https://github.com/.proxy",
        GIT_CONFIG_VALUE_0: `http://127.0.0.1:${spec.loopbackProxyPort}`,
        HOME: "/tmp",
      },
      LS_REMOTE,
    );
    expect(stale.ok).toBe(false);
    expect(upstreamCalls()).toHaveLength(before);
    await crashed.stop();
    aliceLease = await startWork(aliceWork, alice);
  }, 120_000);

  test("the guest cannot see the sidecar, and SIGUSR1 opens no inspector", async () => {
    const lease = await startWork(new TestWork(ALICE_TOKEN), alice);
    const seen = await run(alice, "0", {}, 'ps -eo args | grep -c "await run[S]idecar" || true');
    expect(seen.output.trim()).toBe("0");
    for (const sidecar of sidecars(instanceId(alice))) engine(["kill", "-s", "USR1", sidecar]);
    const inspector = await run(
      alice,
      "0",
      {},
      "curl -s --max-time 3 http://127.0.0.1:9229/json/list",
    );
    expect(inspector.ok).toBe(false);
    expect((await run(alice, lease.uid, lease.env, LS_REMOTE)).ok).toBe(true);
    await lease.egress.close();
  }, 60_000);

  test("a uid still held by a surviving process is not reissued even when forced", async () => {
    const lease = await startWork(new TestWork(ALICE_TOKEN), alice);
    engine(["exec", "-d", "--user", lease.uid, alice, "sleep", "30"]);
    await lease.egress.close();
    forcedUids.push(...Array.from({ length: 64 }, () => lease.spec.runAsUid));
    const { egress } = new TestWork(ALICE_TOKEN).open(host, alice);
    await expect(egress.attach()).rejects.toThrow(/no unused work uid/);
    spawnSync(ENGINE, ["exec", "--user", "0", alice, "pkill", "-u", lease.uid], {
      stdio: "ignore",
    });
  }, 60_000);
});

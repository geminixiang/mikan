import { execFile, execFileSync, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { createContainerExecutionEnv } from "../sandbox/container.js";
import { createEgressHost, githubCliProfile } from "../sandbox/egress/host.js";
import { createCertificateAuthority, issueServerCertificate } from "../sandbox/egress/proxy.js";
import type { EgressHost } from "../sandbox/egress/types.js";
import { containerEngine } from "../sandbox/engine.js";
import { DockerContainerManager } from "../sandbox/provisioner.js";
import { ALICE_TOKEN, PRINCIPALS, TestWork, type TestEffect } from "./fixtures/egress/harness.js";
import { fakeGithub, programSource } from "./fixtures/egress/guest-programs.js";
import { TEST_CONTEXT } from "./tool-api.js";

const execFileAsync = promisify(execFile);
const ENGINE = containerEngine();
const IMAGE = process.env.MIKAN_EGRESS_TEST_IMAGE;
const RESULTS =
  process.env.MIKAN_EGRESS_SPIKE_RESULTS ?? join(homedir(), ".cache", "mikan-a-spike.json");
const FAKE_HOSTS = ["github.com", "api.github.com"];
const LS_REMOTE = "git ls-remote https://github.com/acme/repo.git";
const suffix = randomUUID().slice(0, 8);
const dmKey = `spike-${suffix}`;
const fake = `mikan-egress-fake-${suffix}`;
const fakeNetwork = `mikan-egress-fake-net-${suffix}`;
const workspace = join(homedir(), ".cache", `mikan-a-spike-${suffix}`);
const results: Record<string, unknown> = {};
let host: EgressHost<TestEffect>;
let manager: DockerContainerManager;

const FD_SENDER = [
  "import os, socket, sys",
  "port, path, out = int(sys.argv[1]), sys.argv[2], sys.argv[3]",
  'tunnel = socket.create_connection(("127.0.0.1", port))',
  'tunnel.sendall(b"CONNECT github.com:443 HTTP/1.1\\r\\nHost: github.com:443\\r\\n\\r\\n")',
  'open(out, "a").write(tunnel.recv(1024).split(b"\\r\\n")[0].decode() + "\\n")',
  "server = socket.socket(socket.AF_UNIX)",
  "server.bind(path)",
  "os.chmod(path, 0o777)",
  "server.listen(1)",
  "peer, _ = server.accept()",
  'socket.send_fds(peer, [b"x"], [tunnel.fileno()])',
  "tunnel.close()",
  "peer.close()",
  'open(out, "a").write("sent\\n")',
].join("\n");

const FD_RECEIVER = [
  "import socket, ssl, sys, time",
  "path = sys.argv[1]",
  "unix = socket.socket(socket.AF_UNIX)",
  "for _ in range(100):",
  "    try:",
  "        unix.connect(path)",
  "        break",
  "    except OSError as error:",
  "        last = error",
  "        time.sleep(0.1)",
  "else:",
  '    print("connect-failed", type(last).__name__, last.errno)',
  "    sys.exit(0)",
  "_, fds, _, _ = socket.recv_fds(unix, 1, 1)",
  "tunnel = socket.socket(fileno=fds[0])",
  "context = ssl.create_default_context()",
  "context.check_hostname = False",
  "context.verify_mode = ssl.CERT_NONE",
  'secure = context.wrap_socket(tunnel, server_hostname="github.com")',
  'secure.sendall(b"GET /acme/repo.git/info/refs?service=git-upload-pack HTTP/1.1\\r\\nHost: github.com\\r\\n\\r\\n")',
  'print(secure.recv(100).split(b"\\r\\n")[0].decode() or "closed")',
].join("\n");

function engine(args: string[], input?: string): string {
  return execFileSync(ENGINE, args, { input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
}

async function exec(container: string, user: string, env: Record<string, string>, script: string) {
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

function upstreamCalls(): { host: string; path: string; principal: string | null }[] {
  const text = spawnSync(ENGINE, ["exec", fake, "cat", "/tmp/calls.jsonl"], { encoding: "utf8" });
  return (text.stdout ?? "")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

async function timed<T>(
  timings: Record<string, number>,
  name: string,
  step: () => Promise<T>,
): Promise<T> {
  const start = performance.now();
  const value = await step();
  timings[name] = Math.round(performance.now() - start);
  return value;
}

async function launch(
  mounts: { source: string; target: string }[] = [{ source: workspace, target: "/workspace" }],
) {
  const timings: Record<string, number> = {};
  const generation = randomBytes(6).toString("hex");
  const started = performance.now();
  const container = await timed(timings, "networkAndContainer", () =>
    manager.provisionWork(dmKey, generation, { mounts }),
  );
  const network = DockerContainerManager.networkName(
    DockerContainerManager.workKey(dmKey, generation),
  );
  await timed(timings, "testOnlyFakeGithubJoin", async () =>
    engine([
      "network",
      "connect",
      ...FAKE_HOSTS.flatMap((name) => ["--alias", name]),
      network,
      fake,
    ]),
  );
  const env = createContainerExecutionEnv({
    container,
    cwd: "/workspace",
    engine: ENGINE,
    ensureReady: async () => {},
  });
  await timed(timings, "piEnvDeployAndFirstExec", async () => {
    const result = await env.exec("true", undefined, TEST_CONTEXT);
    if (!result.ok) throw new Error("first exec failed");
  });
  const work = new TestWork(ALICE_TOKEN);
  const { egress } = work.open(host, container);
  const spec = await timed(timings, "egressSidecarAttach", async () =>
    host.launchSpec(await egress.attach()),
  );
  const profile = githubCliProfile(spec, "/usr/bin/gh");
  for (const file of profile.files) {
    const directory = file.path.slice(0, file.path.lastIndexOf("/"));
    engine(
      [
        "exec",
        "-i",
        container,
        "sh",
        "-c",
        `mkdir -p ${directory} && cat > ${file.path} && chmod ${file.mode.toString(8)} ${file.path}`,
      ],
      file.content,
    );
  }
  timings.launchTotal = Math.round(performance.now() - started);
  const uid = String(spec.runAsUid);
  const workEnv = {
    ...profile.env,
    HOME: `/tmp/home-${uid}`,
    PATH: `${profile.pathPrepend}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
  };
  const cleanup = async () => {
    await timed(timings, "teardown", async () => {
      await egress.close();
      await env.cleanup(TEST_CONTEXT);
      engine(["network", "disconnect", "-f", network, fake]);
      await manager.removeWork(dmKey, generation);
    });
  };
  return {
    generation,
    container,
    egress,
    uid,
    env: workEnv,
    ca: profile.env.GIT_CONFIG_VALUE_1 ?? "",
    port: spec.loopbackProxyPort,
    timings,
    cleanup,
  };
}

function memory(container: string): string {
  return engine(["stats", "--no-stream", "--format", "{{.MemUsage}}", container]).trim();
}

function sidecarOf(container: string): string {
  const id = engine(["inspect", "--format", "{{.Id}}", container]).trim();
  return engine(["ps", "-q", "--filter", `label=mikan.egress-instance=${id}`]).trim();
}

const enabled =
  IMAGE !== undefined &&
  spawnSync(ENGINE, ["image", "inspect", IMAGE], { stdio: "ignore" }).status === 0;

describe.skipIf(!enabled)("option A spike: one container and netns per work", () => {
  beforeAll(async () => {
    mkdirSync(workspace, { recursive: true });
    engine(["network", "create", fakeNetwork]);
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
      fakeNetwork,
      "-e",
      `FAKE_CERTIFICATES=${JSON.stringify(certificates)}`,
      "-e",
      `FAKE_PRINCIPALS=${JSON.stringify(PRINCIPALS)}`,
      "--entrypoint",
      "node",
      IMAGE ?? "",
      "-e",
      programSource(fakeGithub),
    ]);
    await vi.waitFor(
      () =>
        expect(spawnSync(ENGINE, ["logs", fake], { encoding: "utf8" }).stdout).toContain("ready"),
      { timeout: 30_000, interval: 200 },
    );
    manager = new DockerContainerManager(IMAGE ?? "", { engine: ENGINE });
    host = createEgressHost<TestEffect>({
      engine: ENGINE,
      image: IMAGE ?? "",
      upstreamCa: authority.certificate.pem,
    });
  }, 120_000);

  afterAll(async () => {
    await host?.stop();
    writeFileSync(RESULTS, `${JSON.stringify(results, null, 2)}\n`);
    const left = spawnSync(ENGINE, ["ps", "-aq", "--filter", `name=mikan-sandbox-${dmKey}`], {
      encoding: "utf8",
    });
    for (const id of left.stdout.split("\n").filter(Boolean)) spawnSync(ENGINE, ["rm", "-f", id]);
    spawnSync(ENGINE, ["rm", "-f", fake]);
    const networks = spawnSync(
      ENGINE,
      ["network", "ls", "-q", "--filter", `name=mikan-sandbox-net-${dmKey}`],
      { encoding: "utf8" },
    );
    for (const id of networks.stdout.split("\n").filter(Boolean))
      spawnSync(ENGINE, ["network", "rm", id]);
    spawnSync(ENGINE, ["network", "rm", fakeNetwork]);
    rmSync(workspace, { recursive: true, force: true });
  }, 120_000);

  test("one full launch, first git call and teardown", async () => {
    const work = await launch();
    const git = await timed(work.timings, "firstGitThroughEgress", () =>
      exec(work.container, work.uid, work.env, LS_REMOTE),
    );
    expect(git.ok).toBe(true);
    results.single = {
      ...work.timings,
      workMemory: memory(work.container),
      sidecarMemory: memory(sidecarOf(work.container)),
    };
    await work.cleanup();
    results.single = { ...(results.single as object), teardown: work.timings.teardown };
    expect(spawnSync(ENGINE, ["inspect", work.container]).status).not.toBe(0);
  }, 180_000);

  test("five concurrent works in one DM", async () => {
    const start = performance.now();
    const works = await Promise.all(Array.from({ length: 5 }, () => launch()));
    const launched = Math.round(performance.now() - start);
    const calls = await Promise.all(
      works.map((work) => exec(work.container, work.uid, work.env, LS_REMOTE)),
    );
    expect(calls.every((call) => call.ok)).toBe(true);
    const memoryAfter = works.map((work) => ({
      work: memory(work.container),
      sidecar: memory(sidecarOf(work.container)),
    }));
    const teardownStart = performance.now();
    await Promise.all(works.map((work) => work.cleanup()));
    results.concurrent = {
      works: 5,
      launchWall: launched,
      teardownWall: Math.round(performance.now() - teardownStart),
      perWork: works.map((work) => work.timings),
      memoryAfter,
    };
  }, 300_000);

  test("what the user sees: packages, /tmp and the desktop", async () => {
    const desktop = await manager.provision(dmKey, {
      mounts: [{ source: workspace, target: "/workspace" }],
    });
    const foreground = await launch();
    const job = await launch();
    await exec(
      foreground.container,
      "0",
      {},
      [
        "printf '#!/bin/sh\\necho rootfs-tool\\n' > /usr/local/bin/spike-tool && chmod +x /usr/local/bin/spike-tool",
        "mkdir -p /workspace/.local/bin && printf '#!/bin/sh\\necho workspace-tool\\n' > /workspace/.local/bin/spike-tool && chmod +x /workspace/.local/bin/spike-tool",
        "echo from-foreground > /tmp/spike-note",
        "nohup sleep 600 >/dev/null 2>&1 &",
      ].join("\n"),
    );
    const rootfsTool = await exec(job.container, "0", {}, "/usr/local/bin/spike-tool");
    const workspaceTool = await exec(job.container, "0", {}, "/workspace/.local/bin/spike-tool");
    const tmp = await exec(job.container, "0", {}, "cat /tmp/spike-note");
    const desktopProcesses = engine(["top", desktop, "-eo", "pid,args"]);
    const foregroundProcesses = engine(["top", foreground.container, "-eo", "pid,args"]);
    results.experience = {
      rootfsPackageVisibleToJob: rootfsTool.ok,
      workspacePackageVisibleToJob:
        workspaceTool.ok && workspaceTool.output.includes("workspace-tool"),
      tmpVisibleToJob: tmp.ok,
      foregroundProcessOnDesktopContainer: desktopProcesses.includes("sleep 600"),
      foregroundProcessInOwnContainer: foregroundProcesses.includes("sleep 600"),
    };
    expect(rootfsTool.ok).toBe(false);
    expect(workspaceTool.ok).toBe(true);
    expect(tmp.ok).toBe(false);
    expect(desktopProcesses).not.toContain("sleep 600");
    await foreground.cleanup();
    await job.cleanup();
    await manager.remove(dmKey);
  }, 180_000);

  test.each([
    ["host bind workspace", () => [{ source: workspace, target: "/workspace" }]],
    [
      "engine named volume",
      () => [{ source: `mikan-a-spike-volume-${suffix}`, target: "/workspace" }],
    ],
  ])(
    "a Unix socket in the shared %s between two works",
    async (name, mounts) => {
      const sender = await launch(mounts());
      const receiver = await launch(mounts());
      engine([
        "exec",
        sender.container,
        "sh",
        "-c",
        "mkdir -p /workspace/ipc && chmod 1777 /workspace/ipc",
      ]);
      const socketPath = `/workspace/ipc/spike-${sender.generation}.sock`;
      const out = `/tmp/spike-${sender.generation}.out`;
      const before = upstreamCalls().length;
      engine([
        "exec",
        "-d",
        "--user",
        sender.uid,
        sender.container,
        "python3",
        "-c",
        FD_SENDER,
        String(sender.port),
        socketPath,
        out,
      ]);
      const received = await execFileAsync(ENGINE, [
        "exec",
        receiver.container,
        "python3",
        "-c",
        FD_RECEIVER,
        socketPath,
      ]).then(
        ({ stdout }) => stdout.trim(),
        (error: { stdout?: string; stderr?: string }) =>
          `error ${(error.stdout ?? "").trim()} ${(error.stderr ?? "").trim().split("\n").at(-1) ?? ""}`,
      );
      const calls = upstreamCalls().slice(before);
      const entry = {
        senderLog: spawnSync(ENGINE, ["exec", sender.container, "cat", out], {
          encoding: "utf8",
        }).stdout.trim(),
        receiverResult: received,
        upstreamCallsFromReceiver: calls.length,
        principals: calls.map((call) => call.principal),
      };
      results[`ipc:${name}`] = entry;
      await sender.cleanup();
      await receiver.cleanup();
      if (name === "engine named volume")
        spawnSync(ENGINE, ["volume", "rm", "-f", `mikan-a-spike-volume-${suffix}`]);
      expect(entry).toBeDefined();
    },
    180_000,
  );
});

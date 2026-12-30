import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, onTestFinished, test, vi } from "vitest";
import { installConfirmation } from "../adapters/slack/install-confirmation.js";
import type { InstallTarget } from "../adapters/slack/types.js";
import * as log from "../log.js";
import {
  installAdmission,
  parseInstallSource,
  privateInstalls,
} from "../runtime/private-install.js";

const host = "us-central1-npm.pkg.dev";
const source = `https://${host}/acme-lab-1234/internal`;
const artifact = "/acme-lab-1234/internal/@acme/demo/-/demo-1.0.0.tgz";
const integrity = "sha512-AAAA";
const lock = JSON.stringify({
  lockfileVersion: 3,
  packages: {
    "": {},
    "node_modules/@acme/demo": { resolved: source + "/@acme/demo/-/demo-1.0.0.tgz", integrity },
    "node_modules/plain": {
      resolved: "https://registry.npmjs.org/plain/-/plain-1.0.0.tgz",
      integrity,
    },
  },
});
const target: InstallTarget = {
  installation: "acme",
  channel: "D1",
  thread: "99.001",
  owner: "one",
  occurrence: "100.1",
  manager: "npm",
  directory: "apps/web",
  source,
};
function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}
type Guest = (io: {
  candidate: string;
  get(path: string): Promise<{ status?: number; body: string; failed: boolean }>;
  killed: Promise<void>;
}) => Promise<number>;
function fixture(
  guest: Guest = async () => 0,
  limits: Partial<Parameters<typeof privateInstalls>[1]> = {},
) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "private-install-")));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const officeDir = join(root, "v1-slack-d1-0123456789abcdef");
  const project = join(officeDir, "apps/web");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "package.json"), "{}");
  writeFileSync(join(project, "package-lock.json"), lock);
  writeFileSync(join(project, "pyproject.toml"), "[project]");
  writeFileSync(join(project, "uv.lock"), "version = 1");
  let account: { account: string; generation: string; label: string } | undefined = {
    account: "account-a",
    generation: "generation-1",
    label: "work-account",
  };
  let free = 8 * 1024 ** 3;
  const holders: object[] = [];
  const downloadCloud = vi.fn(
    async (
      holder: object,
      request: {
        segments: readonly string[];
        maxBytes: number;
        signal: AbortSignal;
        write(chunk: Uint8Array, signal: AbortSignal): Promise<void>;
      },
    ) => {
      holders.push(holder);
      const admission = installAdmission(holder);
      if (!admission?.current() || !admission.allows(request.segments)) throw Error("Unapproved");
      await request.write(Buffer.from("private-bytes"), request.signal);
    },
  );
  const launches: {
    options: {
      mounts: { source: string; target: string; readOnly?: boolean }[];
      workdir: string;
      host: string;
      computer: string;
    };
    commands: { argv: readonly string[]; env: Record<string, string> }[];
    removed: number;
  }[] = [];
  let failStart = false;
  let enabled = true;
  const broken = { root: false, free: false, report: "" as "" | "throws" | "rejects" };
  const installer = vi.fn(async (options: (typeof launches)[number]["options"]) => {
    if (failStart) throw Error("engine down");
    const launch = { options, commands: [] as (typeof launches)[number]["commands"], removed: 0 };
    launches.push(launch);
    let socket = "";
    let relayClosed = () => {};
    const killed = barrier();
    return {
      id: "a".repeat(64),
      async attach(path: string, _signal: AbortSignal, failed: () => void) {
        socket = path;
        relayClosed = failed;
      },
      exec(argv: readonly string[], env: Record<string, string>) {
        launch.commands.push({ argv, env });
        const ca = readFileSync(join(options.mounts[2]!.source, "relay.crt"));
        return guest({
          candidate: options.mounts[1]!.source,
          killed: killed.promise,
          get: (path) =>
            new Promise((resolve) => {
              const req = https.get(
                { socketPath: socket, servername: host, ca, path, agent: false, headers: { host } },
                (res) => {
                  let body = "";
                  res.on("data", (chunk: Buffer) => (body += chunk.toString()));
                  res.on("end", () => resolve({ status: res.statusCode, body, failed: false }));
                  res.on("error", () => resolve({ status: res.statusCode, body, failed: true }));
                },
              );
              req.on("error", () => resolve({ body: "", failed: true }));
            }),
        });
      },
      async remove() {
        launch.removed++;
        killed.resolve();
        relayClosed();
      },
    };
  });
  const installs = privateInstalls(
    {
      workspaceRoot() {
        if (broken.root) throw Error("workspace unavailable");
        return root;
      },
      office: (channel) =>
        channel === "D1" ? { key: "v1-slack-d1-0123456789abcdef", dir: officeDir } : undefined,
      cloudAccount: () => account,
      downloadCloud,
      installer,
      freeBytes() {
        if (broken.free) throw Error("statfs failed");
        return free;
      },
      available: () => enabled,
    },
    { watchMs: 5, ...limits },
  );
  const reports: string[] = [];
  async function run(change: Partial<InstallTarget> = {}) {
    const wanted = { ...target, ...change };
    const reviewed = installs.review(wanted);
    if (typeof reviewed === "string") throw Error(reviewed);
    const done = barrier();
    const status = installs.dispatch(wanted, reviewed, (text) => {
      reports.push(text);
      done.resolve();
      if (broken.report === "throws") throw Error("Slack client failed");
      return broken.report === "rejects"
        ? Promise.reject(Error("Slack refused"))
        : Promise.resolve();
    });
    return done.promise.then(() => status);
  }
  const output = join(project, "node_modules");
  return {
    installs,
    run,
    reports,
    launches,
    downloadCloud,
    holders,
    project,
    output,
    officeDir,
    stages: () =>
      existsSync(join(root, ".mikan-install")) ? readdirSync(join(root, ".mikan-install")) : [],
    setAccount: (next: typeof account) => (account = next),
    setFree: (bytes: number) => (free = bytes),
    failStart: () => (failStart = true),
    broken,
    root,
    disable: () => (enabled = false),
    settled() {
      expect(this.stages()).toEqual([]);
      expect(launches.every((launch) => launch.removed > 0)).toBe(true);
      for (const holder of holders)
        expect(installAdmission(holder)?.current() ?? false).toBe(false);
    },
  };
}
const installed: Guest = async ({ candidate, get }) => {
  const reply = await get(artifact);
  writeFileSync(join(candidate, "installed.txt"), reply.body);
  return reply.status === 200 ? 0 : 1;
};

test.each([
  ["npm", source],
  ["uv", "https://us-central1-python.pkg.dev/acme-lab-1234/internal"],
] as const)("accepts one exact %s repository root", (manager, text) => {
  expect(parseInstallSource(text, manager)?.href).toBe(text);
});
test.each([
  "http://us-central1-npm.pkg.dev/acme-lab-1234/internal",
  source + "/",
  source + "/extra",
  source + "/../other",
  "https://us-central1-npm.pkg.dev/acme-lab-1234",
  source + "?x=1",
  source + "#x",
  "https://user:pass@us-central1-npm.pkg.dev/acme-lab-1234/internal",
  "https://us-central1-npm.pkg.dev:8443/acme-lab-1234/internal",
  "https://us-central1-python.pkg.dev/acme-lab-1234/internal",
  "https://npm.pkg.dev.evil.example/acme-lab-1234/internal",
  "https://registry.npmjs.org/acme-lab-1234/internal",
  "https://US-CENTRAL1-npm.pkg.dev/acme-lab-1234/internal",
  "us-central1-npm.pkg.dev/acme-lab-1234/internal",
  "",
])("refuses the npm source %j", (text) => {
  expect(parseInstallSource(text, "npm")).toBeUndefined();
});

test("installs through a one-use grant, publishes once and reports in a fixed sentence", async () => {
  const f = fixture(installed);
  await f.run();
  expect(f.reports).toEqual([
    "Installed the locked dependencies in apps/web with npm ci. Install scripts were not run.",
  ]);
  expect(readFileSync(join(f.output, "installed.txt"), "utf8")).toBe("private-bytes");
  const [launch] = f.launches;
  expect(launch?.options).toMatchObject({
    host,
    workdir: "/workspace/apps/web",
    computer: "v1-slack-d1-0123456789abcdef",
  });
  expect(launch?.options.mounts.map((m) => [m.target, !!m.readOnly])).toEqual([
    ["/workspace/apps/web", true],
    ["/workspace/apps/web/node_modules", false],
    ["/scratch", false],
  ]);
  expect(launch?.commands).toHaveLength(1);
  expect(launch?.commands[0]?.argv.slice(0, 3)).toEqual(["npm", "ci", "--ignore-scripts"]);
  expect(f.downloadCloud.mock.calls[0]?.[1]).toMatchObject({
    segments: [host, "acme-lab-1234", "internal", "@acme", "demo", "-", "demo-1.0.0.tgz"],
    maxBytes: 64 * 1024 * 1024,
  });
  expect(f.holders).toHaveLength(1);
  expect(installAdmission({ ...f.holders[0] })).toBeUndefined();
  f.settled();
});

test("a uv install uses the Python layout and the uv command", async () => {
  const f = fixture(async ({ candidate }) => {
    writeFileSync(join(candidate, "pyvenv.cfg"), "home = /usr/bin");
    return 0;
  });
  await f.run({
    manager: "uv",
    source: "https://us-central1-python.pkg.dev/acme-lab-1234/internal",
  });
  expect(f.reports).toEqual([
    "Installed the locked dependencies in apps/web with uv sync. Install scripts were not run.",
  ]);
  expect(existsSync(join(f.project, ".venv/pyvenv.cfg"))).toBe(true);
  expect(f.launches[0]?.commands[0]?.argv.slice(0, 3)).toEqual(["uv", "sync", "--locked"]);
  expect(f.launches[0]?.options.host).toBe("us-central1-python.pkg.dev");
  f.settled();
});

const uvTarget = {
  ...target,
  manager: "uv",
  source: "https://us-central1-python.pkg.dev/acme-lab-1234/internal",
  thread: null,
} as const;

test("an existing .venv needs a separate owner decision before moving anything", () => {
  const f = fixture();
  const env = join(f.project, ".venv");
  mkdirSync(env);
  writeFileSync(join(env, "sentinel"), "keep");
  const refusal = f.installs.review(uvTarget);
  expect(refusal).toMatch(/check.*works/i);
  expect(refusal).toMatch(/explicit permission.*move/i);
  expect(refusal).toMatch(/scripts.*still.*\.venv/i);
  expect(refusal).toContain("propose_install");
  expect(readFileSync(join(env, "sentinel"), "utf8")).toBe("keep");
  expect(f.launches).toHaveLength(0);
});

test.skipIf(["uv", "python3"].some((cmd) => spawnSync(cmd, ["--version"]).status !== 0))(
  "offline uv: only an owner tap after a manual move installs at the original path",
  async () => {
    const f = fixture(async ({ candidate }) => {
      const { commands, options } = f.launches[0]!;
      const { argv, env } = commands[0]!;
      const inputs = options.mounts[0]!.source;
      const saved = join(f.root, "office-project");
      renameSync(f.project, saved);
      renameSync(inputs, f.project);
      execFileSync(argv[0]!, argv.slice(1), {
        cwd: f.project,
        env: { ...offline, UV_LINK_MODE: env.UV_LINK_MODE },
        stdio: "pipe",
      });
      renameSync(venv, candidate);
      renameSync(f.project, inputs);
      renameSync(saved, f.project);
      return 0;
    });
    const offline = {
      PATH: process.env.PATH,
      HOME: f.root,
      TMPDIR: f.root,
      UV_OFFLINE: "1",
      UV_NO_CACHE: "1",
      UV_PYTHON_DOWNLOADS: "never",
      UV_NO_BUILD: "1",
      UV_NO_CONFIG: "1",
    };
    const run = (cmd: string, ...args: string[]) =>
      execFileSync(cmd, args, {
        cwd: f.project,
        env: offline,
        encoding: "utf8",
        stdio: "pipe",
      }).trim();
    run(
      "python3",
      "-I",
      fileURLToPath(new URL("../../e2e/private-install-artifacts.py", import.meta.url)),
      f.root,
    );
    const wheel = join(f.root, "acme_demo-1.0.0-py3-none-any.whl");
    const transit = join(f.root, "transitonly-1.0.0-py3-none-any.whl");
    writeFileSync(
      join(f.project, "pyproject.toml"),
      `[project]
name = "consumer"
version = "0.1.0"
requires-python = ">=3.10"
dependencies = ["acme-demo @ ${pathToFileURL(wheel)}", "transitonly @ ${pathToFileURL(transit)}"]
`,
    );
    rmSync(join(f.project, "uv.lock"));
    run("uv", "lock");
    const venv = join(f.project, ".venv");
    const backup = join(f.project, ".venv-old");
    renameSync(wheel, wheel + ".missing");
    expect(() => run("uv", "sync", "--locked", "--no-install-project")).toThrow();
    const original = lstatSync(venv).ino;
    expect(existsSync(join(venv, "pyvenv.cfg"))).toBe(true);
    expect(existsSync(join(venv, "bin/stagepy"))).toBe(false);
    renameSync(wheel + ".missing", wheel);
    const messages: Record<string, unknown>[] = [];
    const done = barrier();
    const active = () => true;
    const approval = installConfirmation(
      f.installs,
      {
        async postMessage(message) {
          messages.push({ ...message, ts: "1.2" });
          if ("text" in message && message.text?.startsWith("Installed")) done.resolve();
          return { ok: true, channel: message.channel, ts: "1.2" };
        },
      },
      active,
    );
    const prepare = () => approval.offer(uvTarget)!(uvTarget, active, active);
    expect(prepare).toThrow(/explicit permission/);
    expect(messages).toHaveLength(0);
    renameSync(venv, backup);
    await prepare()();
    expect(f.launches).toHaveLength(0);
    const card = messages[0]!;
    if (!Array.isArray(card.blocks)) throw Error("Missing approval card");
    const button = card.blocks[1].elements[0];
    approval.confirm(uvTarget, card, button.value);
    await done.promise;
    expect(messages[1]?.text).toMatch(/^Installation request accepted/);
    expect(messages[2]?.text).toMatch(/^Installed/);
    expect(f.launches[0]?.options.mounts[1]?.target).toBe("/workspace/apps/web/.venv");
    expect(lstatSync(backup).ino).toBe(original);
    const script = join(venv, "bin/stagepy");
    expect(readFileSync(script, "utf8")).toContain(`${venv}/bin/python`);
    expect(prepare).toThrow(/explicit permission/);
    expect(f.launches).toHaveLength(1);
    expect(run(script)).toBe("synthetic-python");
    expect(run("uv", "run", "--no-sync", "stagepy")).toBe("synthetic-python");
    f.settled();
  },
);

test("a review is refused with a sentence the model can act on", () => {
  const f = fixture();
  const review = (change: Partial<InstallTarget> = {}) =>
    f.installs.review({ ...target, ...change });
  expect(review({ source: source + "/" })).toMatch(/^source must be/);
  expect(review({ channel: "D2" })).toMatch(/unavailable/);
  expect(review({ directory: "apps/missing" })).toMatch(/must contain/);
  writeFileSync(
    join(f.project, "package-lock.json"),
    lock.replace("registry.npmjs.org", "evil.example"),
  );
  expect(review()).toMatch(/may only resolve/);
  expect(
    review({ manager: "uv", source: "https://us-central1-python.pkg.dev/acme-lab-1234/internal" }),
  ).toMatchObject({ account: "account-a", generation: "generation-1", label: "work-account" });
  mkdirSync(f.output);
  expect(review()).toMatch(/already exists/);
  f.setAccount(undefined);
  expect(review()).toMatch(/No confirmed Google Cloud account/);
  expect(f.installs.available()).toBe(true);
  f.disable();
  expect(f.installs.available()).toBe(false);
  expect(review()).toMatch(/unavailable/);
});

test("the grant reaches only the approved repository and dies with the install", async () => {
  const seen: (number | undefined)[] = [];
  const f = fixture(async ({ get }) => {
    seen.push((await get("/acme-lab-1234/other/a/-/a-1.0.0.tgz")).status);
    seen.push((await get(artifact)).status);
    return 0;
  });
  await f.run();
  expect(seen).toEqual([403, 200]);
  expect(f.downloadCloud).toHaveBeenCalledTimes(1);
  const [holder] = f.holders;
  expect(installAdmission(holder!)?.current() ?? false).toBe(false);
  await expect(
    f.downloadCloud(holder!, {
      segments: [host, "acme-lab-1234", "internal", "a.tgz"],
      maxBytes: 1,
      signal: new AbortController().signal,
      write: async () => undefined,
    }),
  ).rejects.toThrow("Unapproved");
});

const failing: Guest = async () => 1;
const refusedDownload: Guest = async ({ get }) =>
  (await get("/acme-lab-1234/internal/b/-/b-1.tgz")).status === 200 ? 0 : 1;
const untilKilled: Guest = async ({ killed }) => {
  await killed;
  return 137;
};
const oversized: Guest = async ({ candidate, killed }) => {
  writeFileSync(join(candidate, "payload"), Buffer.alloc(4096));
  await killed;
  return 137;
};
const crowded: Guest = async ({ candidate }) => {
  for (const name of ["a", "b", "c", "d"]) writeFileSync(join(candidate, name), "");
  return 0;
};
test.each([
  ["the package manager reported an error", failing, {}],
  ["a private download was refused", refusedDownload, { refuse: true }],
  ["the install ran past its time limit", untilKilled, { deadlineMs: 30 }],
  [
    "the dependencies exceed the size limit",
    oversized,
    { candidate: { bytes: 1024, entries: 100 } },
  ],
  [
    "the dependencies exceed the size limit",
    crowded,
    { candidate: { bytes: 1024 * 1024, entries: 3 }, watchMs: 60_000 },
  ],
] as const)("%s: nothing is published and nothing is retried", async (reason, guest, options) => {
  const { refuse, ...limits } = { refuse: false, ...options };
  const f = fixture(guest, limits);
  if (refuse) f.downloadCloud.mockRejectedValue(Error("Download rejected"));
  await f.run();
  expect(f.reports).toEqual([`Nothing was installed in apps/web: ${reason}. I did not retry.`]);
  expect(lstatSync(f.output, { throwIfNoEntry: false })).toBeUndefined();
  expect(readdirSync(f.project).toSorted()).toEqual([
    "package-lock.json",
    "package.json",
    "pyproject.toml",
    "uv.lock",
  ]);
  expect(f.launches).toHaveLength(1);
  f.settled();
});

test.each([
  [
    "node_modules appeared during the install",
    (f: { output: string; project: string }) => {
      mkdirSync(f.output);
      writeFileSync(join(f.output, "sentinel"), "keep");
    },
  ],
  [
    "the manifest or lock changed during the install",
    (f: { output: string; project: string }) =>
      writeFileSync(join(f.project, "package.json"), '{"changed":1}'),
  ],
  [
    "the directory was moved or replaced",
    (f: { output: string; project: string }) => rmSync(f.project, { recursive: true }),
  ],
] as const)("%s: the candidate is discarded", async (reason, interfere) => {
  const paths = { output: "", project: "" };
  const f = fixture(async ({ candidate }) => {
    writeFileSync(join(candidate, "installed.txt"), "candidate");
    interfere(paths);
    return 0;
  });
  Object.assign(paths, { output: f.output, project: f.project });
  await f.run();
  expect(f.reports).toEqual([`Nothing was installed in apps/web: ${reason}. I did not retry.`]);
  if (existsSync(f.output)) expect(readdirSync(f.output)).toEqual(["sentinel"]);
  f.settled();
});

test("low disk space and an engine failure stop before any download", async () => {
  const f = fixture(installed);
  f.setFree(1024);
  await f.run();
  f.setFree(8 * 1024 ** 3);
  f.failStart();
  await f.run();
  expect(f.reports).toEqual([
    "Nothing was installed in apps/web: the workspace is low on disk space. I did not retry.",
    "Nothing was installed in apps/web: the installer could not start. I did not retry.",
  ]);
  expect(f.downloadCloud).not.toHaveBeenCalled();
  expect(f.launches).toHaveLength(0);
  f.settled();
});

test.each(["root", "free"] as const)(
  "a host failure before staging (%s) is reported once and frees the office",
  async (step) => {
    const f = fixture(installed);
    f.broken[step] = true;
    await f.run();
    f.broken[step] = false;
    await f.run();
    expect(f.reports).toEqual([
      "Nothing was installed in apps/web: the installer could not start. I did not retry.",
      "Installed the locked dependencies in apps/web with npm ci. Install scripts were not run.",
    ]);
    f.settled();
  },
);

test("a stage that cannot be created is reported once and frees the office", async () => {
  const f = fixture(installed);
  writeFileSync(join(f.root, ".mikan-install"), "not a directory");
  expect(await f.run()).toBeUndefined();
  rmSync(join(f.root, ".mikan-install"));
  await f.run();
  expect(f.reports).toEqual([
    "Nothing was installed in apps/web: the installer could not start. I did not retry.",
    "Installed the locked dependencies in apps/web with npm ci. Install scripts were not run.",
  ]);
});

test.skipIf(process.getuid?.() === 0)(
  "a published install is reported as installed even when its stage cannot be removed",
  async () => {
    const stages = { dir: "" };
    const f = fixture(async ({ candidate }) => {
      writeFileSync(join(candidate, "installed.txt"), "candidate");
      chmodSync(stages.dir, 0o500);
      return 0;
    });
    stages.dir = join(f.root, ".mikan-install");
    mkdirSync(stages.dir);
    onTestFinished(() => chmodSync(stages.dir, 0o700));
    const warned = vi.spyOn(log, "logWarning").mockImplementation(() => undefined);
    onTestFinished(() => warned.mockRestore());
    await f.run();
    expect(f.reports).toEqual([
      "Installed the locked dependencies in apps/web with npm ci. Install scripts were not run.",
    ]);
    expect(readFileSync(join(f.output, "installed.txt"), "utf8")).toBe("candidate");
    expect(warned).toHaveBeenCalledWith("Install stage could not be removed", expect.any(String));
    chmodSync(stages.dir, 0o700);
    await f.run({
      manager: "uv",
      source: "https://us-central1-python.pkg.dev/acme-lab-1234/internal",
    });
    expect(f.reports).toHaveLength(2);
  },
);

test.each(["throws", "rejects"] as const)(
  "a result message that %s neither leaks a rejection nor keeps the office busy",
  async (mode) => {
    const f = fixture(failing);
    f.broken.report = mode;
    await f.run();
    await f.run();
    await f.installs.close();
    expect(f.reports).toHaveLength(2);
    expect(f.launches).toHaveLength(2);
    f.settled();
  },
);

test("the relay socket directory never outlives an install, even when it cannot be prepared", async () => {
  const f = fixture(installed);
  const sockets = join(f.root, "sockets");
  mkdirSync(sockets);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  vi.stubEnv("TMPDIR", sockets);
  await f.run();
  expect(readdirSync(sockets)).toEqual([]);
  f.failStart();
  const uv = {
    manager: "uv",
    source: "https://us-central1-python.pkg.dev/acme-lab-1234/internal",
  } as const;
  await f.run(uv);
  expect(readdirSync(sockets)).toEqual([]);
  vi.stubEnv("TMPDIR", join(f.root, "missing"));
  await f.run(uv);
  expect(f.reports.slice(1)).toEqual([
    "Nothing was installed in apps/web: the installer could not start. I did not retry.",
    "Nothing was installed in apps/web: the installer could not start. I did not retry.",
  ]);
  expect(f.downloadCloud).toHaveBeenCalledTimes(1);
  f.settled();
});

test("one office runs one install; the second approval is spent, not queued", async () => {
  const release = barrier();
  const entered = barrier();
  const f = fixture(async ({ candidate }) => {
    entered.resolve();
    await release.promise;
    writeFileSync(join(candidate, "installed.txt"), "first");
    return 0;
  });
  const first = f.run();
  await entered.promise;
  await f.run({ occurrence: "100.2" });
  expect(f.reports).toEqual([
    "Nothing was installed in apps/web: another install is already running in this conversation. I did not retry.",
  ]);
  release.resolve();
  await first;
  expect(f.reports).toHaveLength(2);
  expect(f.launches).toHaveLength(1);
  f.settled();
});

test("shutdown retires a running install without publishing or reporting", async () => {
  const entered = barrier();
  const f = fixture(async ({ candidate, killed }) => {
    writeFileSync(join(candidate, "installed.txt"), "partial");
    entered.resolve();
    await killed;
    return 137;
  });
  void f.run();
  await entered.promise;
  await f.installs.close();
  expect(f.reports).toEqual([]);
  expect(lstatSync(f.output, { throwIfNoEntry: false })).toBeUndefined();
  f.settled();
  const digest = createHash("sha256").update(lock).digest("hex");
  expect(f.installs.review(target)).toMatchObject({ digest });
});

const pythonRoot = "https://us-central1-python.pkg.dev/acme-lab-1234/internal";
const uvPackages = (...registries: string[]) =>
  registries
    .map(
      (registry, i) =>
        `[[package]]\nname = "fixture-${i}"\nsource = { registry = "${registry}" }\n`,
    )
    .join("\n");

test("approval derives a single private registry from the lock alongside public packages", () => {
  const f = fixture();
  writeFileSync(
    join(f.project, "uv.lock"),
    uvPackages("https://pypi.org/simple", pythonRoot + "/simple/", pythonRoot + "/simple"),
  );
  expect(f.installs.review({ ...target, source: "", manager: "uv" })).toMatchObject({
    source: pythonRoot,
  });
  expect(f.installs.review({ ...target, source: "" })).toMatchObject({ source });
  expect(f.launches).toHaveLength(0);
});
test.each([
  uvPackages(pythonRoot + "/simple", pythonRoot + "2/simple"),
  uvPackages("https://pypi.org/simple"),
  uvPackages(pythonRoot.replace("https://", "https://example@") + "/simple"),
  uvPackages(pythonRoot + "/simple?x=1"),
  uvPackages(pythonRoot + "/../other/simple/"),
  uvPackages(pythonRoot + "/%2e%2e/other/simple/"),
  "# " + pythonRoot + "/simple",
  "not TOML [",
])("no install when the lock cannot identify one unambiguous private registry %#", (lockText) => {
  const f = fixture();
  writeFileSync(join(f.project, "uv.lock"), lockText);
  expect(f.installs.review({ ...target, source: "", manager: "uv" })).toMatch(
    /one Artifact Registry/,
  );
  expect(f.launches).toHaveLength(0);
});

test("a direct wheel source and an index must agree on a single approved root", () => {
  const f = fixture();
  const direct = `[[package]]
name = "fixture"
source = { url = "${pythonRoot}/files/fixture-1.0-py3-none-any.whl" }
`;
  const review = () => f.installs.review({ ...uvTarget, source: "" });
  const file = join(f.project, "uv.lock");
  writeFileSync(file, direct);
  expect(review()).toMatchObject({ source: pythonRoot });
  writeFileSync(file, direct + uvPackages(pythonRoot + "2/simple"));
  expect(review()).toMatch(/one Artifact Registry/);
});

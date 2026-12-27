import { expect, test, vi } from "vitest";
import { startInstaller, sweepInstallers, installCommand } from "../sandbox/installer.js";

const id = "a".repeat(64);
const image = "sha256:" + "b".repeat(64);
const mounts = [
  { source: "/srv/ws/.mikan-install/stage-1/inputs", target: "/workspace/app", readOnly: true },
  { source: "/srv/ws/.mikan-install/stage-1/candidate", target: "/workspace/app/node_modules" },
  { source: "/srv/ws/.mikan-install/stage-1/scratch", target: "/scratch" },
];
function inspected(change: { image?: string; network?: string; mounts?: unknown[] } = {}) {
  const reported =
    change.mounts ??
    mounts.map((m) => ({ Type: "bind", Source: m.source, Destination: m.target, RW: !m.readOnly }));
  return [change.image ?? image, change.network ?? "net-1", JSON.stringify(reported)].join("\t");
}
function engine(inspect = inspected()) {
  const calls: string[][] = [];
  const run = vi.fn(async (args: string[]) => {
    calls.push(args);
    if (args[0] === "run") return { stdout: id + "\n" };
    if (args[0] === "inspect") return { stdout: inspect + "\n" };
    return { stdout: "" };
  });
  return { run, calls };
}
const options = (run: ReturnType<typeof engine>["run"]) => ({
  run,
  engine: "docker",
  image,
  token: "token-1",
  network: "net-1",
  owner: "owner-1",
  isolation: ["--cap-drop", "ALL"],
  mounts,
  workdir: "/workspace/app",
  host: "us-central1-npm.pkg.dev",
  lifetimeSeconds: 960,
});

test("launches a disposable container that maps only the approved host to its own loopback", async () => {
  const e = engine();
  const installer = await startInstaller(options(e.run));
  const launch = e.calls[0]!;
  expect(launch.slice(0, 2)).toEqual(["run", "-d"]);
  expect(launch.join(" ")).toContain(
    "--network net-1 --add-host us-central1-npm.pkg.dev:127.0.0.1",
  );
  expect(launch.filter((arg) => arg === "--add-host")).toHaveLength(1);
  expect(launch).toEqual(
    expect.arrayContaining(["--read-only", "--pull", "never", "--cap-drop", "ALL"]),
  );
  expect(launch).toEqual(
    expect.arrayContaining(["mikan.installer=token-1", "mikan.workspace=owner-1"]),
  );
  expect(launch.some((arg) => arg.startsWith("mikan.managed") || arg.includes("PROXY"))).toBe(
    false,
  );
  expect(launch.filter((arg, i) => launch[i - 1] === "-v")).toEqual([
    mounts[0]!.source + ":/workspace/app:ro",
    mounts[1]!.source + ":/workspace/app/node_modules",
    mounts[2]!.source + ":/scratch",
  ]);
  expect(launch.slice(-5)).toEqual(["/workspace/app", "--entrypoint", "sleep", image, "960"]);
  expect(installer.id).toBe(id);
  await installer.remove();
  await installer.remove();
  expect(e.calls.filter((call) => call[0] === "rm")).toEqual([["rm", "-f", id]]);
});

test.each([
  ["another image", { image: "sha256:" + "c".repeat(64) }],
  ["another network", { network: "host" }],
  [
    "a writable input mount",
    {
      mounts: mounts.map((m) => ({
        Type: "bind",
        Source: m.source,
        Destination: m.target,
        RW: true,
      })),
    },
  ],
  [
    "an extra mount",
    {
      mounts: [...mounts, { source: "/", target: "/host" }].map((m) => ({
        Type: "bind",
        Source: m.source,
        Destination: m.target,
        RW: true,
      })),
    },
  ],
  [
    "a volume",
    {
      mounts: mounts.map((m) => ({
        Type: "volume",
        Source: m.source,
        Destination: m.target,
        RW: !m.readOnly,
      })),
    },
  ],
])("removes a container that came up with %s", async (_name, change) => {
  const e = engine(inspected(change));
  await expect(startInstaller(options(e.run))).rejects.toThrow("Unverified installer");
  expect(e.calls.at(-1)).toEqual(["rm", "-f", id]);
});

test("runs the fixed command with only the given environment and reports its exit code", async () => {
  const e = engine();
  const installer = await startInstaller(options(e.run));
  expect(await installer.exec(["npm", "ci"], { HOME: "/scratch/home" })).toBe(0);
  expect(e.calls.at(-1)).toEqual([
    "exec",
    "--env",
    "HOME=/scratch/home",
    id,
    "sh",
    "-c",
    'exec "$@" >/scratch/install.log 2>&1',
    "sh",
    "npm",
    "ci",
  ]);
  e.run.mockRejectedValueOnce(Object.assign(Error("exit"), { code: 7 }));
  expect(await installer.exec(["npm", "ci"], {})).toBe(7);
  e.run.mockRejectedValueOnce(Object.assign(Error("spawn"), { code: "ENOENT" }));
  await expect(installer.exec(["npm", "ci"], {})).rejects.toThrow("spawn");
});

test("the fixed commands disable scripts, builds, retries and interpreter downloads", () => {
  expect(installCommand("npm").argv).toEqual([
    "npm",
    "ci",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    "--fetch-retries=0",
    "--cache",
    "/scratch/npm",
  ]);
  expect(installCommand("uv").argv).toEqual([
    "uv",
    "sync",
    "--locked",
    "--no-install-project",
    "--no-build",
    "--no-python-downloads",
    "--no-cache",
    "--no-progress",
  ]);
  for (const manager of ["npm", "uv"] as const)
    expect(Object.keys(installCommand(manager).env).some((key) => key.includes("PROXY"))).toBe(
      false,
    );
});

test("startup removes only containers whose labels name this workspace's installer", async () => {
  const labels: Record<string, string> = {
    ["1".repeat(64)]: "token-1\towner-1",
    ["2".repeat(64)]: "token-2\towner-2",
    ["3".repeat(64)]: "\towner-1",
  };
  const removed: string[] = [];
  const run = vi.fn(async (args: string[]) => {
    if (args[0] === "ps") return { stdout: Object.keys(labels).join("\n") + "\nnot-an-id\n" };
    if (args[0] === "inspect") return { stdout: labels[args.at(-1)!] + "\n" };
    if (args[0] === "rm") removed.push(args.at(-1)!);
    return { stdout: "" };
  });
  expect(await sweepInstallers(run, "owner-1")).toBe(1);
  expect(removed).toEqual(["1".repeat(64)]);
  expect(run.mock.calls[0]?.[0]).toEqual(
    expect.arrayContaining(["label=mikan.installer", "label=mikan.workspace=owner-1"]),
  );
  expect(await sweepInstallers(vi.fn().mockRejectedValue(Error("engine down")), "owner-1")).toBe(0);
});

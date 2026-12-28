import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import { SandboxBridges } from "../sandbox/bridges.js";

const root = "/workspace";
const docker = () => "/usr/local/bin/docker";
const owner = createHash("sha256").update(root).digest("hex");
const key = "installer-fixture";
const name = SandboxBridges.networkName(key);
const original = "a".repeat(64);
const replacement = "b".repeat(64);

function dockerError(stderr: string) {
  return Object.assign(Error(stderr), { code: 1, stderr: stderr + "\n" });
}

function engine() {
  let network: string | undefined = original;
  const removals: string[] = [];
  const run = async (args: string[]) => {
    const [kind, command] = args;
    const target = args.at(-1) ?? "";
    if (kind !== "network") throw Error(`Unexpected command: ${args.join(" ")}`);
    if (command === "ls") {
      const format = args[args.indexOf("--format") + 1];
      return { stdout: network ? (format === "{{.Name}}" ? name : `${name}\t${network}`) : "" };
    }
    if (command === "rm") removals.push(target);
    if (!network || (network !== target && name !== target)) {
      const missing = `Error response from daemon: network ${target} not found`;
      throw dockerError(command === "rm" ? `${missing}\nexit status 1` : missing);
    }
    if (command === "rm") {
      network = undefined;
      return { stdout: target };
    }
    if (command === "inspect")
      return {
        stdout: JSON.stringify({
          Id: network,
          Name: name,
          Driver: "bridge",
          Labels: {
            "mikan.managed": "true",
            "mikan.sandbox": "image",
            "mikan.vault-id": key,
            "mikan.workspace": owner,
          },
          Containers: {},
        }),
      };
    throw Error(`Unexpected command: ${args.join(" ")}`);
  };
  return {
    run,
    removals,
    replace: () => (network = replacement),
    network: () => network,
  };
}

function overlap(command: "inspect" | "rm", afterRemoval?: "replace") {
  const fake = engine();
  const live = new SandboxBridges({ run: fake.run, engine: docker, workspaceRoot: root });
  let listed = false;
  const restarting = new SandboxBridges({
    engine: docker,
    workspaceRoot: root,
    run: async (args) => {
      if (args[1] === command) {
        expect(listed).toBe(true);
        await live.removeInstance(key, original);
        if (afterRemoval === "replace") fake.replace();
      }
      const result = await fake.run(args);
      if (args[1] === "ls" && result.stdout.includes(name)) listed = true;
      return result;
    },
  });
  return { fake, reconcile: () => restarting.reconcile(async () => false) };
}

test("startup bridge cleanup succeeds when the installer removes the listed bridge before inspect", async () => {
  const { fake, reconcile } = overlap("inspect");
  await expect(reconcile()).resolves.toBeUndefined();
  expect(fake.removals).toEqual([original]);
  expect(fake.network()).toBeUndefined();
});

test.each(["inspect", "rm"] as const)(
  "a replacement with the same name and labels survives a concurrent removal before %s",
  async (command) => {
    const { fake, reconcile } = overlap(command, "replace");
    await expect(reconcile()).resolves.toBeUndefined();
    expect(fake.removals).toEqual(command === "inspect" ? [original] : [original, original]);
    expect(fake.network()).toBe(replacement);
  },
);

test("late installer cleanup never removes a replacement", async () => {
  const fake = engine();
  const live = new SandboxBridges({ run: fake.run, engine: docker, workspaceRoot: root });
  fake.replace();
  await expect(live.removeInstance(key, original)).resolves.toBeUndefined();
  expect(fake.removals).toEqual([]);
  expect(fake.network()).toBe(replacement);
});

test.each([
  ["inspect", dockerError("permission denied while trying to connect to the Docker daemon")],
  ["rm", dockerError("permission denied while trying to connect to the Docker daemon")],
  [
    "rm",
    dockerError(`Error response from daemon: network ${replacement} not found\nexit status 1`),
  ],
  [
    "rm",
    dockerError(`Error response from daemon: network ${original} not found\npermission denied`),
  ],
] as const)("startup cleanup surfaces a %s failure without retries", async (command, error) => {
  const fake = engine();
  let attempts = 0;
  const restarting = new SandboxBridges({
    engine: docker,
    workspaceRoot: root,
    run: async (args) => {
      if (args[1] !== command) return fake.run(args);
      attempts++;
      throw error;
    },
  });
  await expect(restarting.reconcile(async () => false)).rejects.toBe(error);
  expect(attempts).toBe(1);
  expect(fake.network()).toBe(original);
});

test("startup cleanup does not retry a removal whose acknowledgement was lost", async () => {
  const fake = engine();
  const disconnected = Object.assign(Error("engine connection lost"), { signal: "SIGTERM" });
  const restarting = new SandboxBridges({
    engine: docker,
    workspaceRoot: root,
    run: async (args) => {
      const result = await fake.run(args);
      if (args[1] === "rm") throw disconnected;
      return result;
    },
  });
  await expect(restarting.reconcile(async () => false)).rejects.toBe(disconnected);
  expect(fake.removals).toEqual([original]);
  expect(fake.network()).toBeUndefined();
});

test.each(["podman", "nerdctl"])(
  "startup cleanup preserves the existing %s CLI calls",
  async (cli) => {
    const fake = engine();
    const calls: string[][] = [];
    const restarting = new SandboxBridges({
      engine: () => cli,
      workspaceRoot: root,
      run: (args) => {
        calls.push(args);
        return fake.run(args);
      },
    });
    await restarting.reconcile(async () => false);
    expect(calls.map((args) => [args[1], args.at(-1)])).toEqual([
      ["ls", "{{.Name}}"],
      ["ls", "{{.Name}}"],
      ["inspect", name],
      ["rm", original],
    ]);
    expect(calls.flat()).not.toContain("--no-trunc");
  },
);

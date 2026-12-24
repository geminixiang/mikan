import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, test, vi } from "vitest";
import { DockerContainerManager } from "../sandbox/provisioner.js";
import { ActorExecutionResolver } from "../sandbox/workspace-launch.js";
import { githubComputerListener } from "../sandbox/github-attachment.js";
import { officeInstallations } from "../office/installations.js";
import { installSessionStorage } from "../sessions/session-store.js";
import type { WorkspaceProjection } from "../office/types.js";
import { withAdmittedProjection } from "./fixtures/admitted-projection.js";
import { publicOccurrenceFixture } from "./fixtures/public-occurrence.js";
import { createWorkspace } from "./workspace-fixture.js";
const run = promisify(execFile),
  image = "mikan-sandbox:local-arm64";
const available =
  spawnSync("docker", ["image", "inspect", image], { stdio: "ignore" }).status === 0;
const heldClient = readFileSync(
  new URL("./fixtures/held-egress-client.cjs", import.meta.url),
  "utf8",
);
test.skipIf(!available)(
  "a same-user channel takes the IP while the original DM TLS socket is open; only a different verified DM can still send",
  async ({ onTestFinished }) => {
    const root = mkdtempSync(join(homedir(), ".mikan-ip-reuse-"));
    const ws = createWorkspace({ root: join(root, "work"), stateDir: join(root, "state") });
    const key = join(root, "key"),
      cert = join(root, "cert");
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=api.github.com",
        "-addext",
        "subjectAltName=DNS:api.github.com",
        "-keyout",
        key,
        "-out",
        cert,
      ],
      { stdio: "ignore" },
    );
    chmodSync(cert, 0o644);
    const listen = vi.fn(
      githubComputerListener("docker", { cert: readFileSync(cert), key: readFileSync(key) }),
    );
    const signals = new AbortController();
    const api = (who: string) => vi.fn(async () => ({ status: 200, body: Buffer.from(who) }));
    const a = api("owner-A"),
      b = api("owner-B");
    const owner = (send: typeof a) => ({
      signal: signals.signal,
      current: () => true,
      linked: () => true,
      grant: async () => ({ signal: signals.signal, current: () => true, api: send }),
    });
    const owners = { A: owner(a), B: owner(b) };
    const bySender = new WeakMap<object, keyof typeof owners>();
    const ownerFor = vi.fn((p: object) => {
      const who = bySender.get(p);
      return who && owners[who];
    });
    const manager = new DockerContainerManager(image, {
      engine: "docker",
      githubEgress: { ownerFor, listen, cert: readFileSync(cert) },
    });
    const keys: string[] = [];
    onTestFinished(async () => {
      signals.abort();
      try {
        while (keys.length) await manager.remove(keys.pop()!);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
    const open = async (projection: WorkspaceProjection, id: string, who: keyof typeof owners) => {
      bySender.set(projection, who);
      const k = await new ActorExecutionResolver(manager).prepare({
        projection,
        address: { platform: "slack", conversationId: id },
      });
      keys.push(k);
      const name = DockerContainerManager.containerName(k);
      await run("docker", ["cp", cert, `${name}:/tmp/test-ca`]);
      return { name, network: DockerContainerManager.networkName(k) };
    };
    const dm = (id: string, who: keyof typeof owners) =>
      withAdmittedProjection(
        ws,
        { platform: "slack", conversationId: id },
        (p) => open(p, id, who),
        undefined,
        who,
      );
    const suffix = root.split("-").at(-1);
    const original = await dm("DA" + suffix, "A");
    const held = spawn("docker", ["exec", "-i", original.name, "node", "-e", heldClient], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    onTestFinished(() => {
      held.stdin.destroy();
      held.kill();
    });
    const exited = once(held, "close");
    let clientError = "";
    held.stderr.on("data", (chunk: Buffer) => {
      clientError += chunk.toString();
    });
    const nextMarker = (expected: string) =>
      Promise.race([
        once(held.stdout, "data").then(([chunk]) => chunk.toString()),
        exited.then(([code]) => {
          throw Error(`Held client exited before ${expected} (${code}): ${clientError}`);
        }),
      ]);
    expect(await nextMarker("ready")).toBe("ready");
    expect(a).toHaveBeenCalledOnce();
    const ip = async (name: string) =>
      (
        await run("docker", [
          "inspect",
          "-f",
          `{{(index .NetworkSettings.Networks "${original.network}").IPAddress}}`,
          name,
        ])
      ).stdout.trim();
    const previous = await ip(original.name);
    expect(previous).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
    const id = "CA" + suffix;
    const channel = publicOccurrenceFixture(
      () => true,
      officeInstallations(ws, installSessionStorage),
      "acme",
      async (turn) => {
        expect(turn.context.message.userId).toBe("A");
        const shared = await open(turn.context.message.projection!, id, "A");
        await run("docker", ["network", "disconnect", original.network, original.name]);
        try {
          await run("docker", [
            "network",
            "connect",
            "--ip",
            previous,
            original.network,
            shared.name,
          ]);
          try {
            expect(await ip(shared.name)).toBe(previous);
            const next = nextMarker("same-socket");
            held.stdin.write("again");
            expect(await next).toBe("same-socket");
            expect((await exited)[0]).toBe(0);
            expect(a).toHaveBeenCalledOnce();
            expect(listen).toHaveBeenCalledTimes(1);
            expect(ownerFor.mock.calls.map(([p]) => p)).not.toContain(
              turn.context.message.projection,
            );
            await expect(get(shared.name)).rejects.toThrow();
          } finally {
            await run("docker", ["network", "disconnect", original.network, shared.name]);
          }
        } finally {
          await run("docker", [
            "network",
            "connect",
            "--ip",
            previous,
            original.network,
            original.name,
          ]);
        }
      },
    );
    await channel.receipt(id, "thread", {
      actor: "A",
      kind: "shared",
      text: id,
      type: "message",
    })();
    expect(channel.dispatched).toHaveLength(1);
    const other = await dm("DB" + suffix, "B");
    expect((await get(other.name)).stdout).toBe("owner-B");
    expect(b).toHaveBeenCalledOnce();
    expect(a).toHaveBeenCalledOnce();
  },
  30000,
);
function get(name: string) {
  return run("docker", [
    "exec",
    name,
    "curl",
    "--fail",
    "--silent",
    "--max-time",
    "4",
    "--proxy",
    "http://127.0.0.1:17443",
    "--cacert",
    "/tmp/test-ca",
    "https://api.github.com/user",
  ]);
}

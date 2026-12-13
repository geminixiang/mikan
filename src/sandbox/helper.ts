import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, lstat } from "node:fs/promises";
import { dirname, join, relative, isAbsolute } from "node:path";
import { tmpdir } from "node:os";
import { packagedDaemon, type TransportEvents } from "@earendil-works/pi-env";
import { isRecord } from "../unknown-values.js";
import { stdinHandshake } from "./helper-handshake.js";
const run = promisify(execFile);
const hashes = {
  arm64: "10f0f5ebdc278447b70c64061cd30de8d0fd555b6402805ad2d05ff75c861d46",
  x64: "8d085377f551c153802db2965c1d7e2ada71aaf6cc0e7a1095a6629b115befe4",
};
export const helperMount = Object.freeze({
  source: dirname(dirname(packagedDaemon({ platform: "linux", arch: "arm64" }))),
  target: "/mikan-sandbox-helper",
  readOnly: true,
});
function contains(parent: string, child: string) {
  const path = relative(parent, child);
  return !isAbsolute(path) && path !== ".." && !path.startsWith("../");
}
function trustedMounts(mounts: unknown[]) {
  const root = helperMount.target;
  let match = false;
  for (const m of mounts) {
    if (!isRecord(m) || typeof m.Destination !== "string") return false;
    if (m.Destination === root) {
      if (match || m.Type !== "bind" || m.RW !== false || m.Source !== helperMount.source)
        return false;
      match = true;
    } else if (contains(root, m.Destination)) return false;
    if (
      m.Type === "bind" &&
      m.RW !== false &&
      (typeof m.Source !== "string" ||
        contains(m.Source, helperMount.source) ||
        contains(helperMount.source, m.Source))
    )
      return false;
  }
  return match;
}
async function verifiedHelper(engine: string, id: string, image: string) {
  const architecture = (
    await run(engine, ["image", "inspect", "--format", "{{.Architecture}}", image])
  ).stdout.trim();
  const arch = architecture === "amd64" ? "x64" : architecture;
  if (arch !== "arm64" && arch !== "x64") throw Error("Unsupported OCI image architecture");
  const path = `${helperMount.target}/pi-env-linux-${arch}/pi-env`;
  const dir = await mkdtemp(join(tmpdir(), "mikan-helper-"));
  try {
    const local = join(dir, "pi-env");
    await run(engine, ["cp", `${id}:${path}`, local]);
    if (
      !(await lstat(local)).isFile() ||
      createHash("sha256")
        .update(await readFile(local))
        .digest("hex") !== hashes[arch]
    )
      throw Error("Sandbox helper integrity verification failed");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  return path;
}
export function instanceTransport(
  resolveEngine: () => string,
  expectedId: string,
  lease?: AbortSignal,
) {
  if (!/^[0-9a-f]{64}$/.test(expectedId)) throw Error("Invalid provisioned OCI instance ID");
  return async (token: string, events: TransportEvents) => {
    const engine = resolveEngine();
    const info: unknown = JSON.parse(
      (await run(engine, ["inspect", "--format", "{{json .}}", expectedId])).stdout,
    );
    if (
      !isRecord(info) ||
      typeof info.Id !== "string" ||
      !/^[0-9a-f]{64}$/.test(info.Id) ||
      typeof info.Image !== "string" ||
      !Array.isArray(info.Mounts)
    )
      throw Error("Invalid OCI instance");
    const id = info.Id;
    if (expectedId !== id) throw Error("Sandbox instance replaced");
    if (
      !trustedMounts(info.Mounts) ||
      !isRecord(info.HostConfig) ||
      info.HostConfig.Privileged !== false ||
      !Array.isArray(info.HostConfig.CapDrop) ||
      !info.HostConfig.CapDrop.includes("ALL") ||
      (Array.isArray(info.HostConfig.CapAdd) && info.HostConfig.CapAdd.length)
    )
      throw Error("Sandbox requires the read-only host helper mount and dropped capabilities");
    const path = await verifiedHelper(engine, id, info.Image);
    lease?.throwIfAborted();
    const handshake = stdinHandshake(token, events);
    const child = spawn(engine, ["exec", "-i", id, path, "serve", "--token", ""], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let ended = false;
    let confirm!: () => void, refuse!: (error: Error) => void;
    const ready = new Promise<void>((resolve, reject) => {
      confirm = resolve;
      refuse = reject;
    });
    const end = () => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      child.stdin.destroy();
      child.kill();
      refuse(Error("Sandbox helper connection closed"));
      events.end("Sandbox helper connection closed");
    };
    const timer = setTimeout(end, 10000);
    timer.unref();
    child.on("error", end);
    child.on("close", end);
    child.stdin.on("error", end);
    child.stdout.on("data", (chunk: Buffer) => {
      if (ended) return;
      try {
        if (handshake.receive(chunk)) {
          clearTimeout(timer);
          confirm();
        }
      } catch {
        end();
      }
    });
    child.stderr.resume();
    child.stdin.write(handshake.request);
    await ready;
    return {
      write: (data: Uint8Array) => {
        child.stdin.write(data);
      },
      close: () => {
        child.stdin.end();
      },
    };
  };
}

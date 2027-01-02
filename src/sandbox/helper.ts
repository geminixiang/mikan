import { isInstanceId } from "./oci.js";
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
  arm64: "32c1ddc5e32748e834922575fbf2abb777dcc2ae01a2e4c5f687df53c4a48214",
  x64: "0a39d50ad7ce1e39bbece011bc144bd0f326f8aa1f53731351ea10fc7a4c9e58",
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
function emptySet(value: unknown) {
  return value === null || (Array.isArray(value) && !value.length);
}
async function emptyNativeCapabilities(engine: string, id: string) {
  const { stdout } = await run(engine, [
    "inspect",
    "--mode=native",
    "--format",
    "{{with .Spec.Process.Capabilities}}{{len .Bounding}} {{len .Effective}} {{len .Permitted}} {{len .Inheritable}} {{len .Ambient}}{{end}}",
    id,
  ]);
  return stdout.trim() === "0 0 0 0 0";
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
  if (!isInstanceId(expectedId)) throw Error("Invalid provisioned OCI instance ID");
  return async (token: string, events: TransportEvents) => {
    const engine = resolveEngine();
    const info: unknown = JSON.parse(
      (await run(engine, ["inspect", "--format", "{{json .}}", expectedId])).stdout,
    );
    if (
      !isRecord(info) ||
      !isInstanceId(info.Id) ||
      typeof info.Image !== "string" ||
      !Array.isArray(info.Mounts)
    )
      throw Error("Invalid OCI instance");
    const id = info.Id;
    if (expectedId !== id) throw Error("Sandbox instance replaced");
    if (!trustedMounts(info.Mounts))
      throw Error("Sandbox requires the read-only host helper mount");
    const host = info.HostConfig;
    if (!isRecord(host)) throw Error("Cannot verify sandbox host configuration");
    if (host.Privileged !== false) throw Error("Cannot verify sandbox privilege mode");
    if (!Array.isArray(host.CapDrop)) throw Error("Cannot verify sandbox capability drop list");
    const dropped =
      "BoundingCaps" in info || "EffectiveCaps" in info
        ? emptySet(info.BoundingCaps) && emptySet(info.EffectiveCaps)
        : host.CapDrop.includes("ALL") ||
          (host.CapDrop.length > 0 && (await emptyNativeCapabilities(engine, id)));
    if (!dropped) throw Error("Cannot confirm sandbox dropped all capabilities");
    if (Array.isArray(host.CapAdd) && host.CapAdd.length)
      throw Error("Sandbox cannot run with added capabilities");
    const path = await verifiedHelper(engine, id, info.Image);
    lease?.throwIfAborted();
    const handshake = stdinHandshake(token, events);
    const child = spawn(engine, ["exec", "-i", id, path, "serve", "--token", ""], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    await new Promise<void>((confirm, refuse) => {
      let ended = false;
      const end = () => {
        if (ended) return;
        ended = true;
        clearTimeout(timer);
        lease?.removeEventListener("abort", end);
        child.stdin.destroy();
        child.kill();
        refuse(Error("Sandbox helper connection closed"));
        events.end("Sandbox helper connection closed");
      };
      const timer = setTimeout(end, 10000);
      timer.unref();
      lease?.addEventListener("abort", end, { once: true });
      child.on("error", end);
      child.on("close", end);
      child.stdin.on("error", end);
      child.stdout.on("data", (chunk: Buffer) => {
        if (ended) return;
        try {
          if (handshake.receive(chunk)) {
            clearTimeout(timer);
            lease?.removeEventListener("abort", end);
            confirm();
          }
        } catch {
          end();
        }
      });
      child.stderr.resume();
      child.stdin.write(handshake.request);
    });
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

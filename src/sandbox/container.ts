import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";
import { ExecutionError, FileError, err, type ExecutionEnv } from "@earendil-works/pi-durable/env";
import { Connection, RemoteExecutionEnv, packagedDaemon } from "@earendil-works/pi-env";
import type { ContainerExecutionEnvOptions } from "./types.js";
import { execSimple } from "./utils.js";
import { containerEngine } from "./engine.js";
import { errorMessage } from "../unknown-values.js";
import * as log from "../log.js";

const execFileAsync = promisify(execFile);

const DAEMON_ARCH: Record<string, "x64" | "arm64"> = {
  x86_64: "x64",
  amd64: "x64",
  aarch64: "arm64",
  arm64: "arm64",
};

const INSTALL_DAEMON =
  '[ -x "$1" ] && exit 0; cat > "$1.$$" && chmod 755 "$1.$$" && mv -f "$1.$$" "$1"';

async function deployDaemon(engine: string, container: string): Promise<string> {
  const { stdout } = await execFileAsync(engine, ["exec", container, "uname", "-m"]);
  const arch = DAEMON_ARCH[stdout.trim()];
  if (!arch) throw new Error(`No pi-env daemon for ${stdout.trim()} in container ${container}`);
  const binary = readFileSync(packagedDaemon({ platform: "linux", arch }));
  const digest = createHash("sha256").update(binary).digest("hex").slice(0, 16);
  const path = `/tmp/mikan-pi-env-${digest}`;
  await new Promise<void>((resolve, reject) => {
    const child = execFile(
      engine,
      ["exec", "-i", container, "sh", "-c", INSTALL_DAEMON, "sh", path],
      (error) => (error ? reject(error) : resolve()),
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(binary);
  });
  return path;
}

const PATH_ONLY = new Set<PropertyKey>(["absolutePath", "joinPath"]);

function readiedEnv(
  env: RemoteExecutionEnv,
  ensureReady: () => Promise<void>,
  markUsed: () => void,
): ExecutionEnv {
  const before = async () => {
    await ensureReady();
    markUsed();
  };
  const guarded = new Proxy(env, {
    get(target, property, receiver) {
      const value: unknown = Reflect.get(target, property, receiver);
      if (typeof value !== "function") return value;
      if (PATH_ONLY.has(property)) return value.bind(target);
      return async (...args: unknown[]) => {
        try {
          await before();
        } catch (error) {
          const message = errorMessage(error);
          if (property === "cleanup") return undefined;
          return err(
            property === "exec"
              ? new ExecutionError("unknown", message)
              : new FileError("unknown", message),
          );
        }
        return Reflect.apply(value, target, args);
      };
    },
  });
  return Object.freeze({
    id: env.id,
    get cwd() {
      return env.cwd;
    },
    set cwd(path: string) {
      env.cwd = path;
    },
    absolutePath: guarded.absolutePath,
    joinPath: guarded.joinPath,
    readTextFile: guarded.readTextFile,
    openTextLineReader: guarded.openTextLineReader,
    readTextLines: guarded.readTextLines,
    readBinaryFile: guarded.readBinaryFile,
    openBinaryReader: guarded.openBinaryReader,
    writeFile: guarded.writeFile,
    appendFile: guarded.appendFile,
    truncateFile: guarded.truncateFile,
    flushFile: guarded.flushFile,
    flushDir: guarded.flushDir,
    renameFile: guarded.renameFile,
    fileInfo: guarded.fileInfo,
    listDir: guarded.listDir,
    listFiles: guarded.listFiles,
    openDirReader: guarded.openDirReader,
    watch: guarded.watch,
    canonicalPath: guarded.canonicalPath,
    exists: guarded.exists,
    createDir: guarded.createDir,
    remove: guarded.remove,
    createTempDir: guarded.createTempDir,
    createTempFile: guarded.createTempFile,
    cleanup: guarded.cleanup,
    exec: guarded.exec,
  });
}

export function createContainerExecutionEnv(options: ContainerExecutionEnvOptions): ExecutionEnv {
  let ready: Promise<void> | undefined;
  const provision =
    options.ensureReady ??
    (() => ensureContainerRunning(options.container, options.engine ?? containerEngine()));
  const ensureReady = async () => {
    options.lease?.throwIfAborted();
    ready ??= provision().catch((error: unknown) => {
      ready = undefined;
      throw error;
    });
    await ready;
    options.lease?.throwIfAborted();
  };
  const connection = new Connection({
    command: async () => {
      await ensureReady();
      const engine = options.engine ?? containerEngine();
      const daemon = await deployDaemon(engine, options.container);
      options.lease?.throwIfAborted();
      return [engine, "exec", "-i", options.container, daemon];
    },
    onLog: (text) => log.logWarning("Sandbox", text.trim()),
  });
  if (options.lease?.aborted) connection.close();
  else options.lease?.addEventListener("abort", () => connection.close(), { once: true });
  const env = new RemoteExecutionEnv({
    connection,
    id: `sandbox:${createHash("sha256")
      .update(JSON.stringify([options.engine ?? null, options.container]))
      .digest("hex")}`,
    cwd: options.cwd,
    shellEnv: options.env,
  });
  return readiedEnv(env, ensureReady, () => {
    options.lease?.throwIfAborted();
    options.markUsed?.();
  });
}

async function ensureContainerRunning(container: string, engine: string): Promise<void> {
  try {
    const running = await execSimple(engine, ["inspect", "-f", "{{.State.Running}}", container]);
    if (running.trim() === "true") {
      return;
    }
    await execSimple(engine, ["start", container]);
  } catch (error) {
    const details = errorMessage(error);
    throw new Error(
      `Container "${container}" is not available. ` +
        `Expected a pre-existing container or image provisioning to keep it running.\n${details}`.trim(),
      { cause: error },
    );
  }
}

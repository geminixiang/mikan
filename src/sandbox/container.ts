import { createHash } from "node:crypto";
import { instanceTransport } from "./helper.js";
import { ExecutionError, FileError, err, type ExecutionEnv } from "@earendil-works/pi-durable/env";
import { Connection, RemoteExecutionEnv } from "@earendil-works/pi-env";
import type { ContainerExecutionEnvOptions } from "./types.js";
import { execSimple } from "./utils.js";
import { containerEngine } from "./engine.js";
import { errorMessage, isRecord } from "../unknown-values.js";
import * as log from "../log.js";

const PATH_ONLY = new Set<PropertyKey>(["absolutePath", "joinPath"]);

async function withGuestEnv(
  options: unknown,
  guestEnv: () => Promise<Record<string, string> | undefined>,
) {
  const given = isRecord(options) ? options : {};
  if (given.inheritEnv === false) return options;
  const added = await guestEnv().catch(() => undefined);
  return added
    ? { ...given, env: { ...added, ...(isRecord(given.env) ? given.env : {}) } }
    : options;
}

function readiedEnv(
  env: RemoteExecutionEnv,
  ensureReady: () => Promise<string>,
  markUsed: () => void,
  guestEnv?: () => Promise<Record<string, string> | undefined>,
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
        if (property === "exec" && guestEnv) args[1] = await withGuestEnv(args[1], guestEnv);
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
  let ready: Promise<string> | undefined;
  const provision =
    options.ensureReady ??
    (() => ensureContainerRunning(options.container, options.engine ?? containerEngine()));
  const ensureReady = async () => {
    options.lease?.throwIfAborted();
    ready ??= provision().catch((error: unknown) => {
      ready = undefined;
      throw error;
    });
    const id = await ready;
    options.lease?.throwIfAborted();
    return id;
  };

  const connection = new Connection({
    transport: async (token, events) => {
      const id = await ensureReady();
      return instanceTransport(
        () => options.engine ?? containerEngine(),
        id,
        options.lease,
      )(token, events);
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
  return readiedEnv(
    env,
    ensureReady,
    () => {
      options.lease?.throwIfAborted();
      options.markUsed?.();
    },
    options.guestEnv,
  );
}

async function ensureContainerRunning(container: string, engine: string): Promise<string> {
  try {
    const info = await execSimple(engine, [
      "inspect",
      "-f",
      "{{.Id}} {{.State.Running}}",
      container,
    ]);
    const [id, running] = info.trim().split(" ");
    if (!id || !/^[a-f0-9]{64}$/.test(id)) throw Error("Invalid OCI instance");
    if (running !== "true") await execSimple(engine, ["start", id]);
    return id;
  } catch (error) {
    const details = errorMessage(error);
    throw new Error(
      `Container "${container}" is not available. ` +
        `Expected a pre-existing container or image provisioning to keep it running.\n${details}`.trim(),
      { cause: error },
    );
  }
}

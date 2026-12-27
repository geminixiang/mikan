import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  statfsSync,
  writeFileSync,
} from "node:fs";
import { lstat, opendir } from "node:fs/promises";
import { join } from "node:path";
import {
  atomicWritePrivateFile,
  pinDirectoryNoFollow,
  readTextFileNoFollowIfExists,
} from "../file-guards.js";
import { descriptorDirectory } from "../infrastructure/directory-descriptor.js";
import type { PinnedDirectory } from "../infrastructure/types.js";
import * as log from "../log.js";
import { errorCode, isRecord } from "../unknown-values.js";
import { isOfficeKey } from "./index.js";

export type InstallManager = "npm" | "uv";
export const installLayout = {
  npm: { manifest: "package.json", lock: "package-lock.json", output: "node_modules" },
  uv: { manifest: "pyproject.toml", lock: "uv.lock", output: ".venv" },
} as const;
const stageRoot = ".mikan-install";
const stagePrefix = "stage-";
const claimFile = "claim.json";
const manifestBytes = 1024 * 1024;
const lockBytes = 16 * 1024 * 1024;
const guestRoot = "/workspace";
const placeholderMode = 0o300;

export interface InstallInputs {
  manifest: Buffer;
  lock: Buffer;
  manifestDigest: string;
  digest: string;
}
type PublishOutcome = "published" | "project-moved" | "inputs-changed" | "target-exists";

function segments(directory: string) {
  if (directory === ".") return [];
  const parts = directory.split("/");
  return parts.every((part) => /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(part)) ? parts : undefined;
}
function descend(officeDir: string, parts: readonly string[]) {
  let dir = pinDirectoryNoFollow(officeDir);
  for (const part of parts) {
    try {
      const next = pinDirectoryNoFollow(dir.pathOf(part));
      dir.close();
      dir = next;
    } catch (error) {
      dir.close();
      throw error;
    }
  }
  return dir;
}
function readRegular(path: string, maxBytes: number) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.nlink !== 1 || before.size > maxBytes)
      throw Error("Unsafe install input");
    const bytes = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) throw Error("Truncated install input");
      offset += count;
    }
    const after = fstatSync(fd);
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs)
      throw Error("Unstable install input");
    return bytes;
  } finally {
    closeSync(fd);
  }
}
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
function readProject(project: PinnedDirectory, manager: InstallManager): InstallInputs {
  const layout = installLayout[manager];
  const manifest = readRegular(project.pathOf(layout.manifest), manifestBytes);
  const lock = readRegular(project.pathOf(layout.lock), lockBytes);
  return { manifest, lock, manifestDigest: sha256(manifest), digest: sha256(lock) };
}
export function readInstallInputs(officeDir: string, directory: string, manager: InstallManager) {
  const parts = segments(directory);
  if (!parts) return "inputs-unavailable";
  let project: PinnedDirectory;
  try {
    project = descend(officeDir, parts);
  } catch {
    return "inputs-unavailable";
  }
  try {
    if (lstatSync(project.pathOf(installLayout[manager].output), { throwIfNoEntry: false }))
      return "target-exists";
    return readProject(project, manager);
  } catch {
    return "inputs-unavailable";
  } finally {
    project.close();
  }
}

function allowedResolution(resolved: unknown, source: string) {
  const url = typeof resolved === "string" ? URL.parse(resolved) : null;
  return (
    !!url &&
    url.href === resolved &&
    url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    !url.port &&
    !url.search &&
    !url.hash &&
    (url.hostname === "registry.npmjs.org" || url.href.startsWith(source + "/"))
  );
}
export function npmLockAllowed(lock: Buffer, source: string) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(lock.toString("utf8"));
  } catch {
    return false;
  }
  if (!isRecord(parsed) || !isRecord(parsed.packages)) return false;
  return Object.entries(parsed.packages).every(([path, entry]) => {
    if (path === "") return true;
    if (!path.startsWith("node_modules/") || !isRecord(entry) || entry.link) return false;
    if (entry.inBundle === true) return true;
    return typeof entry.integrity === "string" && allowedResolution(entry.resolved, source);
  });
}

function releasePlaceholder(target: string) {
  try {
    const found = lstatSync(target, { throwIfNoEntry: false });
    if (found?.isDirectory() && (found.mode & 0o7777) === placeholderMode) rmdirSync(target);
  } catch {
    return;
  }
}
interface StageOptions {
  root: string;
  office: string;
  directory: string;
  manager: InstallManager;
  inputs: InstallInputs;
}
function publish(dir: string, officeDir: string, options: StageOptions): PublishOutcome {
  const { manager, inputs, directory, office } = options;
  const { output } = installLayout[manager];
  const parts = segments(directory);
  if (!parts) return "project-moved";
  let project: PinnedDirectory;
  try {
    project = descend(officeDir, parts);
  } catch {
    return "project-moved";
  }
  try {
    let live: InstallInputs;
    try {
      live = readProject(project, manager);
    } catch {
      return "inputs-changed";
    }
    if (live.digest !== inputs.digest || live.manifestDigest !== inputs.manifestDigest)
      return "inputs-changed";
    const target = project.pathOf(output);
    atomicWritePrivateFile(join(dir, claimFile), JSON.stringify({ office, directory, output }));
    try {
      mkdirSync(target, { mode: placeholderMode });
    } catch (error) {
      if (errorCode(error) === "EEXIST") return "target-exists";
      throw error;
    }
    try {
      renameSync(join(dir, "candidate"), target);
    } catch {
      releasePlaceholder(target);
      return "target-exists";
    }
    return "published";
  } finally {
    project.close();
  }
}
export function openInstallStage(options: StageOptions) {
  const { root, directory, manager, inputs } = options;
  if (!segments(directory)) throw Error("Invalid install directory");
  const layout = installLayout[manager];
  const base = join(root, stageRoot);
  mkdirSync(base, { recursive: true, mode: 0o700 });
  if (!lstatSync(base).isDirectory()) throw Error("Unsafe install staging root");
  const dir = mkdtempSync(join(base, stagePrefix));
  const [approved, candidate, scratch] = ["inputs", "candidate", "scratch"].map((name) => {
    mkdirSync(join(dir, name), { mode: 0o755 });
    return join(dir, name);
  }) as [string, string, string];
  writeFileSync(join(approved, layout.manifest), inputs.manifest, { mode: 0o444, flag: "wx" });
  writeFileSync(join(approved, layout.lock), inputs.lock, { mode: 0o444, flag: "wx" });
  mkdirSync(join(approved, layout.output));
  const workdir = directory === "." ? guestRoot : `${guestRoot}/${directory}`;
  return {
    candidate,
    scratch,
    workdir,
    mounts: [
      { source: approved, target: workdir, readOnly: true },
      { source: candidate, target: `${workdir}/${layout.output}` },
      { source: scratch, target: "/scratch" },
    ],
    publish: (officeDir: string) => publish(dir, officeDir, options),
    discard: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function releaseInterruptedClaim(root: string, dir: string) {
  const text = readTextFileNoFollowIfExists(join(dir, claimFile));
  if (!text || !lstatSync(join(dir, "candidate"), { throwIfNoEntry: false })) return;
  const claim: unknown = JSON.parse(text);
  if (!isRecord(claim) || !isOfficeKey(claim.office) || typeof claim.directory !== "string") return;
  const parts = segments(claim.directory);
  const output = Object.values(installLayout).find((layout) => layout.output === claim.output);
  if (!parts || !output) return;
  const project = descend(join(root, claim.office), parts);
  try {
    releasePlaceholder(project.pathOf(output.output));
  } finally {
    project.close();
  }
}
export function sweepInstallStages(root: string) {
  const base = join(root, stageRoot);
  let stages: string[];
  try {
    if (!lstatSync(base, { throwIfNoEntry: false })?.isDirectory()) return 0;
    stages = readdirSync(base, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith(stagePrefix))
      .map((entry) => entry.name);
  } catch (error) {
    log.logWarning("Install stages could not be listed", errorCode(error) ?? "unknown error");
    return 0;
  }
  let removed = 0;
  for (const name of stages) {
    const dir = join(base, name);
    try {
      releaseInterruptedClaim(root, dir);
    } catch (error) {
      const reason = errorCode(error) ?? "unreadable claim";
      log.logWarning("Interrupted install claim was not released", `${name}: ${reason}`);
    }
    try {
      rmSync(dir, { recursive: true, force: true });
      removed++;
    } catch (error) {
      const reason = errorCode(error) ?? "unknown error";
      log.logWarning("Install stage could not be removed", `${name}: ${reason}`);
    }
  }
  return removed;
}

interface InstallLimit {
  bytes: number;
  entries: number;
}
const skipped = new Set(["ENOENT", "ENOTDIR", "ELOOP"]);
async function overLimit(dir: string, limit: InstallLimit, seen: InstallLimit): Promise<boolean> {
  let fd: number;
  try {
    fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  } catch (error) {
    if (skipped.has(errorCode(error) ?? "")) return false;
    throw error;
  }
  try {
    const pinned = descriptorDirectory(fd);
    for await (const entry of await opendir(pinned)) {
      const child = join(pinned, entry.name);
      if (++seen.entries > limit.entries) return true;
      if (entry.isDirectory()) {
        if (await overLimit(child, limit, seen)) return true;
      } else if ((seen.bytes += (await lstat(child)).size) > limit.bytes) return true;
    }
    return false;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
    throw error;
  } finally {
    closeSync(fd);
  }
}
export function exceedsInstallLimit(path: string, limit: InstallLimit) {
  return overLimit(path, limit, { bytes: 0, entries: 0 });
}
export function freeInstallBytes(path: string) {
  const { bavail, bsize } = statfsSync(path);
  return bavail * bsize;
}

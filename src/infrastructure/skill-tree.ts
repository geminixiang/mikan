import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  rmdirSync,
  unlinkSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { atomicWritePrivateFile } from "../file-guards.js";

type Change = { action: "save"; content: string } | { action: "delete" };
const READ_DIR = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
function hasCode(error: unknown, code: string) {
  return error instanceof Error && "code" in error && error.code === code;
}
function openDirectory<T>(path: string, system: boolean, consume: (pinned: string) => T): T {
  const fd = openSync(path, READ_DIR);
  try {
    const stat = fstatSync(fd, { bigint: true });
    const owner = Number(stat.uid);
    if ((owner !== process.getuid?.() && !(system && owner === 0)) || (stat.mode & 0o022n) !== 0n)
      throw new Error("Unsafe skill directory ownership or permissions");
    const pinned =
      process.platform === "linux"
        ? `/proc/self/fd/${fd}`
        : process.platform === "darwin"
          ? `/.vol/${stat.dev}/${stat.ino}`
          : undefined;
    if (!pinned) throw new Error("Descriptor-relative skill operations unavailable");
    return consume(pinned);
  } finally {
    closeSync(fd);
  }
}
function createDirectory(path: string) {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if (!hasCode(error, "EEXIST")) throw error;
  }
}
function removeContents(pinned: string) {
  for (const entry of readdirSync(pinned, { withFileTypes: true })) {
    const path = join(pinned, entry.name);
    if (entry.isDirectory()) {
      openDirectory(path, false, removeContents);
      rmdirSync(path);
    } else unlinkSync(path);
  }
}
function mutate(root: string, directory: string, change: Change) {
  const target = join(root, directory);
  if (change.action === "save") createDirectory(target);
  return openDirectory(target, false, (pinned) => {
    const file = join(pinned, "SKILL.md");
    let exists = true;
    try {
      const stat = lstatSync(file);
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        stat.uid !== process.getuid?.() ||
        (stat.mode & 0o022) !== 0
      )
        throw new Error("Unsafe skill file");
    } catch (error) {
      if (!hasCode(error, "ENOENT")) throw error;
      exists = false;
    }
    if (change.action === "delete") {
      if (!exists) return false;
      removeContents(pinned);
      rmdirSync(target);
    } else atomicWritePrivateFile(file, change.content);
    return true;
  });
}
export function mutateOfficeSkill(skillsRoot: string, directory: string, change: Change) {
  if (
    !/^[a-z0-9-]+$/.test(directory) ||
    resolve(skillsRoot) !== skillsRoot ||
    basename(skillsRoot) !== "skills"
  )
    throw new Error("Invalid skill target");
  const components = skillsRoot.split("/").filter(Boolean);
  if (components.length < 3) throw new Error("Invalid office skills root");
  function descend(pinned: string, index: number): boolean {
    if (index === components.length) return mutate(pinned, directory, change);
    const path = join(pinned, components[index]!);
    if (index === components.length - 1 && change.action === "save") createDirectory(path);
    return openDirectory(path, index < components.length - 3, (child) => descend(child, index + 1));
  }
  try {
    return openDirectory("/", true, (root) => descend(root, 0));
  } catch (error) {
    if (change.action === "delete" && hasCode(error, "ENOENT")) return false;
    throw error;
  }
}

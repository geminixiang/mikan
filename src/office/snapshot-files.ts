import { constants } from "node:fs";
import { lstat, mkdir, open, opendir, writeFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { isOfficeKey, OFFICE_LOG_FILENAME } from "./index.js";

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_ENTRIES = 1024;
const READ = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
interface CaptureBudget {
  bytes: number;
  entries: number;
  device: number;
}

async function pinnedDirectoryPath(handle: FileHandle) {
  if (process.platform === "linux") return `/proc/self/fd/${handle.fd}`;
  if (process.platform !== "darwin") throw new Error("No pinned snapshot directory support");
  const inode = await handle.stat({ bigint: true });
  const path = `/.vol/${inode.dev}/${inode.ino}`;
  const actual = await lstat(path, { bigint: true });
  if (!actual.isDirectory() || actual.dev !== inode.dev || actual.ino !== inode.ino)
    throw new Error("Snapshot directory identity changed");
  return path;
}

async function copyFileBytes(handle: FileHandle, target: string, size: number) {
  const data = Buffer.alloc(size);
  let offset = 0;
  while (offset < size) {
    const { bytesRead } = await handle.read(data, offset, size - offset, offset);
    if (!bytesRead) throw new Error("Snapshot truncated");
    offset += bytesRead;
  }
  await writeFile(target, data, { mode: 0o400, flag: "wx" });
}

async function copyDirectory(
  parent: FileHandle,
  destination: string,
  budget: CaptureBudget,
  reserved?: string,
) {
  await mkdir(destination, { mode: 0o700 });
  const pinned = await pinnedDirectoryPath(parent);
  const directory = await opendir(pinned);
  for await (const entry of directory) {
    if (entry.name === reserved) continue;
    if (++budget.entries > MAX_ENTRIES) throw new Error("Snapshot entry limit exceeded");
    const named = join(pinned, entry.name);
    const expected = await lstat(named);
    if (
      expected.dev !== budget.device ||
      !(expected.isDirectory() || (expected.isFile() && expected.nlink === 1))
    )
      throw new Error("Unsafe snapshot entry");
    const handle = await open(named, READ | (expected.isDirectory() ? constants.O_DIRECTORY : 0));
    try {
      const stat = await handle.stat();
      if (stat.ino !== expected.ino || stat.dev !== expected.dev || stat.mode !== expected.mode)
        throw new Error("Snapshot entry changed");
      const target = join(destination, entry.name);
      if (stat.isDirectory()) await copyDirectory(handle, target, budget);
      else {
        if (stat.size > MAX_BYTES - budget.bytes || stat.nlink !== 1)
          throw new Error("Snapshot file limit exceeded");
        budget.bytes += stat.size;
        await copyFileBytes(handle, target, stat.size);
      }
      const after = await handle.stat();
      if (after.ctimeMs !== stat.ctimeMs || after.nlink !== stat.nlink)
        throw new Error("Snapshot source changed");
    } finally {
      await handle.close();
    }
  }
}

export async function copySnapshotFiles(
  workspaceRoot: string,
  officeKey: string,
  destination: string,
  allowance = { bytes: 0, entries: 0 },
) {
  if (!isOfficeKey(officeKey)) throw new Error("Invalid snapshot source");
  const workspace = await open(workspaceRoot, READ | constants.O_DIRECTORY);
  try {
    const path = join(await pinnedDirectoryPath(workspace), officeKey);
    const source = await open(path, READ | constants.O_DIRECTORY);
    try {
      const before = await source.stat();
      const budget = { ...allowance, device: before.dev };
      try {
        await copyDirectory(source, destination, budget, OFFICE_LOG_FILENAME);
      } finally {
        allowance.entries = budget.entries;
        allowance.bytes = budget.bytes;
      }
      const after = await lstat(path);
      if (after.ino !== before.ino || after.dev !== before.dev || after.ctimeMs !== before.ctimeMs)
        throw new Error("Snapshot root changed");
    } finally {
      await source.close();
    }
  } finally {
    await workspace.close();
  }
}

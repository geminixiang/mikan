import { constants, closeSync, openSync, fstatSync } from "node:fs";
import { resolve } from "node:path";

const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
export function descriptorDirectory(fd: number) {
  if (process.platform === "linux") return `/proc/self/fd/${fd}`;
  if (process.platform === "darwin") {
    const st = fstatSync(fd, { bigint: true });
    return `/.vol/${st.dev}/${st.ino}`;
  }
  throw new Error("Descriptor-relative directories unavailable");
}

export function openDirectoryNoLinks(path: string) {
  if (path !== resolve(path)) throw new Error("Expected an absolute canonical directory");
  let parent = openSync("/", flags);
  try {
    for (const leaf of path.slice(1).split("/").filter(Boolean)) {
      const child = openSync(`${descriptorDirectory(parent)}/${leaf}`, flags);
      closeSync(parent);
      parent = child;
    }
    return parent;
  } catch (error) {
    closeSync(parent);
    throw error;
  }
}

export function checkDirectoryBinding(path: string, fd: number) {
  const current = openDirectoryNoLinks(path);
  try {
    const actual = fstatSync(current, { bigint: true });
    const expected = fstatSync(fd, { bigint: true });
    if (actual.dev !== expected.dev || actual.ino !== expected.ino)
      throw new Error("Owned file root changed");
  } finally {
    closeSync(current);
  }
}

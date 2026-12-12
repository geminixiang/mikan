import {
  closeSync,
  constants as C,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { OFFICE_LOG_FILENAME, officeKey, writeHistoryLine } from "./index.js";
import type { OfficeAddress, Workspace } from "./types.js";

function descriptorDirectory(fd: number) {
  if (process.platform === "linux") return `/proc/self/fd/${fd}`;
  if (process.platform !== "darwin") throw new Error("No pinned directory support");
  const stat = fstatSync(fd, { bigint: true });
  return `/.vol/${stat.dev}/${stat.ino}`;
}

export function pinOfficeChat(workspace: Workspace, address: OfficeAddress) {
  const { root } = workspace;
  const held: number[] = [];
  const close = () => {
    for (const fd of held.splice(0)) closeSync(fd);
  };
  function pin(path: string, flags: number) {
    const fd = openSync(path, flags | C.O_NOFOLLOW | C.O_NONBLOCK, 0o600);
    held.push(fd);
    const st = fstatSync(fd);
    if (st.uid !== process.getuid?.() || st.mode & 0o022)
      throw new Error("Unsafe chat storage owner or permissions");
    return fd;
  }
  try {
    const parent = pin(root, C.O_RDONLY | C.O_DIRECTORY);
    const key = officeKey(address);
    const dir = pin(join(descriptorDirectory(parent), key), C.O_RDONLY | C.O_DIRECTORY);
    const leaf = join(descriptorDirectory(dir), OFFICE_LOG_FILENAME);
    const log = pin(leaf, C.O_RDWR | C.O_APPEND | C.O_CREAT);
    const check = () => {
      if (!held.length) throw new Error("Closed office chat");
      for (const [path, fd] of [
        [root, parent],
        [join(root, key), dir],
        [leaf, log],
      ] as const) {
        const stat = fstatSync(fd);
        const actual = lstatSync(path);
        if (
          stat.uid !== process.getuid?.() ||
          stat.mode & 0o022 ||
          actual.dev !== stat.dev ||
          actual.ino !== stat.ino ||
          (fd === log && (!stat.isFile() || stat.nlink !== 1))
        )
          throw new Error("Unsafe office chat");
      }
    };
    check();
    return {
      close,
      check,
      identity: held
        .map((fd) => {
          const { dev, ino } = fstatSync(fd, { bigint: true });
          return `${dev}:${ino}`;
        })
        .join("/"),
      read() {
        check();
        const reader = openSync(leaf, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
        try {
          const opened = fstatSync(reader);
          const expected = fstatSync(log);
          if (opened.dev !== expected.dev || opened.ino !== expected.ino)
            throw new Error("Office chat changed");
          return readFileSync(reader, "utf8");
        } finally {
          closeSync(reader);
        }
      },
      append(line: string) {
        check();
        writeHistoryLine(workspace, line, (safe) => writeFileSync(log, safe));
      },
    };
  } catch (err) {
    close();
    throw err;
  }
}

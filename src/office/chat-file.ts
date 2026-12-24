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
import { OFFICE_LOG_FILENAME, writeHistoryLine } from "./index.js";
import { pinSessionRoot } from "./session-root.js";
import type { OfficeAddress, Workspace } from "./types.js";

export function pinOfficeChat(workspace: Workspace, address: OfficeAddress) {
  const root = pinSessionRoot(workspace.stateDir, address);
  let fd: number | undefined;
  const close = () => {
    if (fd !== undefined) {
      closeSync(fd);
      fd = undefined;
    }
    root.close();
  };
  try {
    const leaf = join(root.directory, OFFICE_LOG_FILENAME);
    const log = openSync(
      leaf,
      C.O_RDWR | C.O_APPEND | C.O_CREAT | C.O_NOFOLLOW | C.O_NONBLOCK,
      0o600,
    );
    fd = log;
    const check = () => {
      if (fd === undefined) throw new Error("Closed office chat");
      root.check();
      const stat = fstatSync(log);
      const actual = lstatSync(leaf);
      if (
        stat.uid !== process.getuid?.() ||
        stat.mode & 0o022 ||
        actual.dev !== stat.dev ||
        actual.ino !== stat.ino ||
        !stat.isFile() ||
        stat.nlink !== 1
      )
        throw new Error("Unsafe office chat");
    };
    check();
    const { dev, ino } = fstatSync(log, { bigint: true });
    return {
      close,
      check,
      identity: `${root.identity}/${dev}:${ino}`,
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

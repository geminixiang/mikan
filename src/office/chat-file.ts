import { isRecord } from "../unknown-values.js";
import * as disk from "../infrastructure/directory-descriptor.js";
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

export function openIntakeChat(workspace: Workspace, address: OfficeAddress) {
  const office = workspace.office(address);
  office.ensure();
  const file = pinOfficeChat(workspace, address);
  return { office, file, target: { workspace, address, identity: file.identity } };
}

export function pinOfficeChat(
  workspace: Workspace,
  address: OfficeAddress,
  view: "live" | "at-admission" = "live",
) {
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
      if (!disk.safeStateFile(stat) || !disk.sameInode(actual, stat))
        throw new Error("Unsafe office chat");
    };
    check();
    const pinned = fstatSync(log, { bigint: true });
    const end = view === "at-admission" ? Number(pinned.size) : undefined;
    const identity = disk.inodeId(pinned);
    return {
      close,
      check,
      identity: `${root.identity}/${identity}`,
      read() {
        check();
        return disk.withReader(leaf, (reader) => {
          const stat = fstatSync(reader);
          if (!disk.sameInode(stat, fstatSync(log))) throw new Error("Office chat changed");
          if (end === undefined) return readFileSync(reader, "utf8");
          if (stat.size < end) throw new Error("Office history truncated");
          return disk.readExact(reader, end, "Office history truncated").toString("utf8");
        });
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

export function* chatRows(file: ReturnType<typeof pinOfficeChat>) {
  for (const line of file.read().split("\n")) {
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (isRecord(row)) yield row;
  }
}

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
    function withHistory<T>(read: (reader: number, size: number) => T) {
      check();
      return disk.withReader(leaf, (reader) => {
        const stat = fstatSync(reader);
        if (!disk.sameInode(stat, fstatSync(log))) throw new Error("Office chat changed");
        if (end !== undefined && stat.size < end) throw new Error("Office history truncated");
        return read(reader, end ?? stat.size);
      });
    }
    return {
      close,
      check,
      identity: `${root.identity}/${identity}`,
      read() {
        return withHistory((reader) =>
          end === undefined
            ? readFileSync(reader, "utf8")
            : disk.readExact(reader, end, "Office history truncated").toString("utf8"),
        );
      },
      visitNewest(visit: (row: Record<string, unknown>) => boolean, requiredString?: string) {
        withHistory((reader, size) => {
          for (const row of parsedRows(linesFromEnd(reader, size), requiredString)) {
            if (!visit(row)) break;
          }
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

function* linesFromEnd(reader: number, end: number) {
  const suffix: Buffer[] = [];
  while (end > 0) {
    const length = Math.min(end, 64 * 1024);
    end -= length;
    const chunk = disk.readExact(reader, length, "Office history truncated", end);
    const firstLine = end === 0 ? 0 : chunk.indexOf("\n") + 1;
    if (end > 0 && !firstLine) {
      suffix.push(chunk);
      continue;
    }
    const complete = chunk.subarray(firstLine);
    const bytes = suffix.length ? Buffer.concat([complete, ...suffix.toReversed()]) : complete;
    yield* bytes.toString("utf8").split("\n").toReversed();
    suffix.length = 0;
    if (firstLine) suffix.push(chunk.subarray(0, firstLine - 1));
  }
}

export function chatRows(file: ReturnType<typeof pinOfficeChat>) {
  return parsedRows(file.read().split("\n"));
}

function* parsedRows(lines: Iterable<string>, requiredString?: string) {
  const literal =
    requiredString && /^[A-Za-z0-9._-]+$/.test(requiredString) ? `"${requiredString}"` : undefined;
  for (const line of lines) {
    if (literal && !line.includes(literal) && !line.includes("\\")) continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (isRecord(row)) yield row;
  }
}

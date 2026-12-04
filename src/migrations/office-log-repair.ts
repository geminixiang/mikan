import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fchownSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { ensurePrivateDirExists, pinDirectoryNoFollow } from "../file-guards.js";
import {
  createWorkspace,
  isOfficeKey,
  listRegisteredOffices,
  OFFICE_LOG_FILENAME,
} from "../office/index.js";
import type { Office } from "../office/types.js";
import { DockerContainerManager } from "../sandbox/provisioner.js";
import { repairLogLines } from "./repair-log-lines.js";
import type { Migration, MigrationContext } from "./types.js";

const id = "0014-office-log-repair";

function syncDirectory(dir: string) {
  const fd = openSync(dir, constants.O_DIRECTORY | constants.O_RDONLY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function stage(dir: string, bytes: Buffer, publish: (path: string, fd: number) => void) {
  const path = join(dir, `.log-repair-${randomUUID()}.tmp`);
  const fd = openSync(
    path,
    constants.O_EXCL | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_RDWR,
    0o600,
  );
  try {
    writeFileSync(fd, bytes);
    const check = Buffer.allocUnsafe(64 * 1024);
    for (let offset = 0; offset < bytes.length;) {
      const count = readSync(fd, check, 0, Math.min(check.length, bytes.length - offset), offset);
      if (!count || !check.subarray(0, count).equals(bytes.subarray(offset, offset + count)))
        throw new Error(`Staging verification failed: ${path}`);
      offset += count;
    }
    fsyncSync(fd);
    publish(path, fd);
    syncDirectory(dir);
  } finally {
    closeSync(fd);
    if (lstatSync(path, { throwIfNoEntry: false })) unlinkSync(path);
  }
}

function backup(office: Office, input: Buffer) {
  ensurePrivateDirExists(office.stateDir);
  const dest = join(office.stateDir, `${id}.bak`);
  if (lstatSync(dest, { throwIfNoEntry: false })) {
    if (!readFileSync(dest).equals(input))
      throw new Error(`Original backup differs; reconcile ${dest} before retrying`);
    return;
  }
  stage(office.stateDir, input, (path) => {
    linkSync(path, dest);
  });
}

function summary(
  before: number,
  after: number,
  bytesBefore: number,
  bytesAfter: number,
  ambiguous: number,
) {
  return `${before} -> ${after} lines; ${bytesBefore} -> ${bytesAfter} bytes; ${ambiguous} ambiguous groups`;
}

export async function repairOfficeLogs(context: MigrationContext, uid = process.geteuid?.()) {
  const workspace = createWorkspace({ root: context.workspaceRoot, stateDir: context.stateDir });
  const offices = listRegisteredOffices(context.stateDir).map((address) =>
    workspace.office(address),
  );
  const known = new Set<string>(offices.map((office) => office.key));
  for (const name of readdirSync(workspace.root)) {
    if (isOfficeKey(name) && !known.has(name))
      throw new Error(`Restore the missing office registry entry for ${name}`);
  }
  let running: Set<string> | undefined;
  let before = 0,
    after = 0,
    bytesBefore = 0,
    bytesAfter = 0,
    ambiguous = 0;
  for (const office of offices) {
    const stat = lstatSync(office.dir, { throwIfNoEntry: false });
    if (!stat) continue;
    if (!stat.isDirectory())
      throw new Error(`Expected an office directory, not a link: ${office.dir}`);
    const pinned = pinDirectoryNoFollow(office.dir);
    try {
      const path = pinned.pathOf(OFFICE_LOG_FILENAME);
      const entry = lstatSync(path, { throwIfNoEntry: false });
      if (!entry) continue;
      if (entry.isSymbolicLink()) {
        context.report(`  skip symlink ${office.logPath}`);
        continue;
      }
      if (stat.uid !== uid)
        throw new Error(
          `Run as the office directory owner or correct its ownership: ${office.dir}`,
        );
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const source = fstatSync(fd, { bigint: true });
        if (!source.isFile() || source.nlink !== 1n)
          throw new Error(`Expected a regular single-link log: ${office.logPath}`);
        const input = readFileSync(fd);
        const result = repairLogLines(input, (detail) =>
          context.report(`  ${office.logPath}: ${detail}`),
        );
        context.report(
          `  ${office.logPath}: ${summary(result.before, result.after, input.length, result.bytes.length, result.ambiguous)}`,
        );
        before += result.before;
        after += result.after;
        bytesBefore += input.length;
        bytesAfter += result.bytes.length;
        ambiguous += result.ambiguous;
        if (context.dryRun || result.bytes.equals(input)) continue;
        running ??= new Set(
          (await context.docker(["ps", "--format", "{{.Names}}"])).trim().split("\n"),
        );
        if (running.has(DockerContainerManager.containerName(office.key)))
          throw new Error(`Stop the office sandbox before repairing ${office.logPath}`);
        backup(office, input);
        stage(dirname(path), result.bytes, (temp, out) => {
          const metadata = fstatSync(out, { bigint: true });
          if (metadata.uid !== source.uid || metadata.gid !== source.gid)
            fchownSync(out, Number(source.uid), Number(source.gid));
          fchmodSync(out, Number(source.mode & 0o7777n));
          fsyncSync(out);
          const current = lstatSync(path, { bigint: true });
          if (
            current.ino !== source.ino ||
            current.dev !== source.dev ||
            current.ctimeNs !== source.ctimeNs
          )
            throw new Error(`Log changed during repair; stop all writers: ${office.logPath}`);
          renameSync(temp, path);
        });
      } finally {
        closeSync(fd);
      }
    } finally {
      pinned.close();
    }
  }
  context.report(`  total: ${summary(before, after, bytesBefore, bytesAfter, ambiguous)}`);
}

export const officeLogRepair: Migration = {
  id,
  summary: "repair office chat transcripts without reordering messages",
  run: repairOfficeLogs,
};

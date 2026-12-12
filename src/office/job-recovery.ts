import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { OfficeAddress, OfficeRecord } from "./types.js";

function pinnedDirectory<T>(path: string, use: (directory: string, identity: string) => T): T {
  const fd = openSync(path, constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_RDONLY);
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (process.getuid?.() !== Number(stat.uid) || (stat.mode & 0o022n) !== 0n)
      throw new Error("Unsafe job recovery directory");
    const identity = `${stat.dev}:${stat.ino}`;
    if (process.platform === "linux") return use(`/proc/self/fd/${fd}`, identity);
    if (process.platform === "darwin") return use(`/.vol/${stat.dev}/${stat.ino}`, identity);
    throw new Error("Cannot pin job recovery directory");
  } finally {
    closeSync(fd);
  }
}

function privateRecord(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (
      !stat.isFile() ||
      stat.nlink !== 1n ||
      Number(stat.uid) !== process.getuid?.() ||
      (stat.mode & 0o022n) !== 0n
    )
      throw new Error("Unsafe job recovery record");
    const content = readFileSync(fd, "utf8");
    if (fstatSync(fd, { bigint: true }).ctimeNs !== stat.ctimeNs)
      throw new Error("Job recovery record changed");
    return { content, version: `${stat.dev}:${stat.ino}:${stat.ctimeNs}` };
  } finally {
    closeSync(fd);
  }
}

export const JOB_JOURNAL_FILENAME = "jobs.json";

interface JournalStorageOptions {
  state: string;
  recoveryRegistry(root: string): readonly OfficeRecord[];
  officeKey(address: OfficeAddress): string;
  replaceJournal(officeKey: string, content: string): void;
}

interface RegisteredJobJournal {
  readonly address: OfficeAddress;
  readonly content: string;
  current(): boolean;
  replace(content: string): void;
}

export function registeredJobJournals({
  state,
  recoveryRegistry,
  officeKey,
  replaceJournal,
}: JournalStorageOptions): () => readonly RegisteredJobJournal[] {
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const installation = pinnedDirectory(state, (_, id) => id);
  function underInstallation<T>(read: (root: string) => T) {
    return pinnedDirectory(state, (root, id) => {
      if (id !== installation) throw new Error("Job recovery installation changed");
      return read(root);
    });
  }
  return function recover() {
    if (arguments.length) throw new Error("Job recovery takes no selector");
    return underInstallation((root) => {
      return recoveryRegistry(root).flatMap((address) => {
        const key = officeKey(address);
        function withRegistration<T>(consume: (base: string) => T) {
          return underInstallation((base) => {
            if (
              !recoveryRegistry(base).some(
                (row) =>
                  row.platform === address.platform &&
                  row.conversationId === address.conversationId &&
                  row.recordedAt === address.recordedAt &&
                  row.installation === address.installation,
              )
            )
              throw new Error("Job office registration changed");
            return consume(base);
          });
        }
        function read(base: string, update?: { version: string; content: string }) {
          return pinnedDirectory(join(base, "conversations"), (family, familyId) =>
            pinnedDirectory(join(family, key), (directory, officeId) => {
              const path = join(directory, JOB_JOURNAL_FILENAME);
              let record = privateRecord(path);
              if (update) {
                if (`${familyId}/${officeId}/${record.version}` !== update.version)
                  throw new Error("Job journal changed");
                replaceJournal(key, update.content);
                record = privateRecord(path);
              }
              return {
                content: record.content,
                version: `${familyId}/${officeId}/${record.version}`,
              };
            }),
          );
        }
        try {
          let record = read(root);
          return [
            Object.freeze({
              address,
              get content() {
                return record.content;
              },
              replace(content: string) {
                record = withRegistration((base) =>
                  read(base, { version: record.version, content }),
                );
              },
              current() {
                try {
                  return withRegistration(read).version === record.version;
                } catch {
                  return false;
                }
              },
            }),
          ];
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
          throw error;
        }
      });
    });
  };
}

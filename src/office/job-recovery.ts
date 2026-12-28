import * as disk from "../infrastructure/directory-descriptor.js";
import { fstatSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { OfficeAddress, OfficeKey, OfficeRecord } from "./types.js";

function pinnedDirectory<T>(path: string, use: (directory: string, identity: string) => T): T {
  return disk.withDirectory(path, (fd, stat) => {
    if (!disk.safeStateDirectory(stat)) throw new Error("Unsafe job recovery directory");
    return use(disk.descriptorDirectory(fd), disk.inodeId(stat));
  });
}

function privateRecord(path: string) {
  return disk.withReader(path, (fd) => {
    const stat = fstatSync(fd, { bigint: true });
    if (!disk.safeStateFile(stat)) throw new Error("Unsafe job recovery record");
    const content = readFileSync(fd, "utf8");
    if (fstatSync(fd, { bigint: true }).ctimeNs !== stat.ctimeNs)
      throw new Error("Job recovery record changed");
    return { content, version: disk.fileVersion(stat) };
  });
}

export const JOB_JOURNAL_FILENAME = "jobs.json";

interface RegisteredJobJournal {
  readonly address: OfficeAddress;
  readonly content: string;
  current(): boolean;
  replace(content: string): void;
}

interface JobRecoveryOptions {
  readonly stateDir: string;
  readOfficeRecords(directory: string): readonly OfficeRecord[];
  officeKey(address: OfficeAddress): OfficeKey;
  replaceJournal(key: OfficeKey, content: string): void;
}

export function registeredJobJournals(
  options: JobRecoveryOptions,
): () => readonly RegisteredJobJournal[] {
  const { stateDir, readOfficeRecords, officeKey, replaceJournal } = options;
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const installation = pinnedDirectory(stateDir, (_, id) => id);
  function underInstallation<T>(read: (root: string) => T) {
    return pinnedDirectory(stateDir, (root, id) => {
      if (id !== installation) throw new Error("Job recovery installation changed");
      return read(root);
    });
  }
  return function recover() {
    if (arguments.length) throw new Error("Job recovery takes no selector");
    return underInstallation((root) => {
      return readOfficeRecords(root).flatMap((address) => {
        const key = officeKey(address);
        function withRegistration<T>(consume: (base: string) => T) {
          return underInstallation((base) => {
            if (
              !readOfficeRecords(base).some(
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

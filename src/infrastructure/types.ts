import type { Dirent } from "node:fs";

export interface OwnedFileRead {
  read(relativeRef: string): Uint8Array | undefined;
}
export interface OwnedFileWrite {
  create(relativeRef: string, bytes: Uint8Array): void;
  writeAtomic(relativeRef: string, bytes: Uint8Array): void;
}
export interface OwnedFileAppend {
  append(relativeRef: string, bytes: Uint8Array): void;
}

export interface PinnedDirectory {
  pathOf(name: string): string;
  entries(): Dirent[];
  close(): void;
}

import type { Dirent } from "node:fs";

export interface OwnedFileRead {
  read(relativeRef: string): Uint8Array | undefined;
}
export interface OwnedFileWrite {
  writeAtomic(relativeRef: string, bytes: Uint8Array, exclusive?: boolean): void;
}
export interface OwnedFileAppend {
  append(relativeRef: string, bytes: Uint8Array): void;
}

export interface PinnedDirectory {
  pathOf(name: string): string;
  entries(): Dirent[];
  close(): void;
}

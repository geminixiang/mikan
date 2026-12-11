import type { Dirent } from "node:fs";

export interface PinnedDirectory {
  pathOf(name: string): string;
  entries(): Dirent[];
  close(): void;
}

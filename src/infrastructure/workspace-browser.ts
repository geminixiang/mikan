import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
} from "node:fs";
import {
  descriptorDirectory,
  openDirectoryNoLinks,
  checkDirectoryBinding,
} from "./directory-descriptor.js";

const DIRECTORY = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const LIMIT = 256 * 1024;
interface Entry {
  name: string;
  kind: "dir" | "file";
  size: number;
  mtime: number;
}
interface Browser {
  list(relativeDir: string): readonly Entry[];
  preview(relativePath: string): { bytes: Buffer; contentType: string; mtime: number };
}
function parts(ref: string) {
  if (ref === "") return [];
  const names = ref.split("/");
  if (names.some((name) => !name || name === "." || name === ".." || /[\\\0]/.test(name)))
    throw new Error("Invalid workspace reference");
  return names;
}
function contentType(bytes: Buffer) {
  return bytes
    .subarray(0, 4096)
    .some((byte) => byte < 9 || byte === 11 || byte === 12 || (byte > 13 && byte < 32))
    ? "application/octet-stream"
    : "text/plain; charset=utf-8";
}
export function withWorkspaceBrowser<T>(
  root: string,
  current: () => boolean,
  consume: (browser: Browser) => T,
): T {
  const fd = openDirectoryNoLinks(root);
  let active = true;
  function within<R>(
    ref: string,
    preview: boolean,
    use: (dir: number, leaf: string | undefined) => R,
  ) {
    if (!active || !current()) throw new Error("Workspace scope expired");
    const names = parts(ref);
    const leaf = preview ? names.pop() : undefined;
    if (preview && !leaf) throw new Error("Missing workspace file");
    const held: number[] = [];
    try {
      checkDirectoryBinding(root, fd);
      let dir = fd;
      for (const name of names) {
        dir = openSync(`${descriptorDirectory(dir)}/${name}`, DIRECTORY);
        held.push(dir);
      }
      return use(dir, leaf);
    } finally {
      for (const child of held) closeSync(child);
    }
  }
  try {
    return consume(
      Object.freeze({
        list(ref: string) {
          return within(ref, false, (dir) => {
            const pinned = descriptorDirectory(dir);
            const entries: Entry[] = [];
            for (const name of readdirSync(pinned)) {
              const stat = lstatSync(`${pinned}/${name}`, { throwIfNoEntry: false });
              if (!stat || (!stat.isDirectory() && !(stat.isFile() && stat.nlink === 1))) continue;
              entries.push({
                name,
                kind: stat.isDirectory() ? "dir" : "file",
                size: stat.size,
                mtime: stat.mtimeMs,
              });
            }
            return entries;
          });
        },
        preview(ref: string) {
          return within(ref, true, (dir, leaf) => {
            const file = openSync(
              `${descriptorDirectory(dir)}/${leaf}`,
              constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
            );
            try {
              const stat = fstatSync(file);
              if (!stat.isFile() || stat.nlink !== 1) throw new Error("Invalid workspace file");
              if (stat.size > LIMIT) throw new RangeError("Preview too large");
              const data = Buffer.alloc(stat.size + 1);
              let total = 0;
              while (total < data.length) {
                const n = readSync(file, data, total, data.length - total, null);
                if (!n) break;
                total += n;
              }
              if (total > stat.size) throw new RangeError("File changed during preview");
              const bytes = data.subarray(0, total);
              return { bytes, mtime: stat.mtimeMs, contentType: contentType(bytes) };
            } finally {
              closeSync(file);
            }
          });
        },
      }),
    );
  } finally {
    active = false;
    closeSync(fd);
  }
}

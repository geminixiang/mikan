import { withReader } from "../infrastructure/directory-descriptor.js";
import { fstatSync, lstatSync, readSync } from "node:fs";
import { resolve } from "node:path";
import { assertStateMigrated } from "../env-manifest.js";
import { assertStateDirOutsideWorkspace, pinDirectoryNoFollow } from "../file-guards.js";
import type { PinnedDirectory } from "../infrastructure/types.js";
import { isOfficeKey, OFFICE_LOG_FILENAME } from "./index.js";

const inspectionBytes = 1024 * 1024;
function text(path: string) {
  return withReader(path, (fd) => {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > inspectionBytes)
      throw Error("Unsafe or oversized input");
    const buf = Buffer.alloc(stat.size);
    if (
      readSync(fd, buf, 0, buf.length, 0) !== buf.length ||
      fstatSync(fd).ctimeMs !== stat.ctimeMs
    )
      throw Error("Unstable input");
    return new TextDecoder("utf8", { fatal: true }).decode(buf);
  });
}
function inside<T>(path: string, read: (dir: PinnedDirectory) => T) {
  const dir = pinDirectoryNoFollow(path);
  try {
    return read(dir);
  } finally {
    dir.close();
  }
}
function regular(path: string) {
  const s = lstatSync(path, { throwIfNoEntry: false });
  return s?.isFile() && s.nlink === 1;
}
function scratchPath(path: string, key: string) {
  const current = path.startsWith("/workspace/scratch/");
  const prefix = current ? "/workspace/scratch/" : `/workspace/${key}/scratch/`;
  if (!path.startsWith(prefix)) return undefined;
  const parts = path
    .slice(prefix.length)
    .replace(/\r?\n$/, "")
    .split("/");
  if (parts.some((p) => !p || p === "." || p === ".." || /[\0\r\n]/.test(p))) return undefined;
  return { current, prefix, parts };
}
function worktree(scratch: PinnedDirectory, folder: string, key: string, raw: string) {
  const marker = "gitdir: ";
  const path = raw.startsWith(marker) ? scratchPath(raw.slice(marker.length), key) : undefined;
  if (!path || path.parts.length !== 4 || path.parts[1] !== ".git" || path.parts[2] !== "worktrees")
    return "other-link";
  const { current, prefix, parts } = path;
  function descend(dir: PinnedDirectory, segments: string[]): boolean {
    const [part, ...rest] = segments;
    if (part) return inside(dir.pathOf(part), (child) => descend(child, rest));
    return (
      !!regular(dir.pathOf("HEAD")) &&
      !!regular(dir.pathOf("index")) &&
      text(dir.pathOf("gitdir")).replace(/\r?\n$/, "") === prefix + folder + "/.git"
    );
  }
  try {
    if (!descend(scratch, parts)) return "incomplete-link";
    return current ? undefined : "old-link";
  } catch {
    return "incomplete-link";
  }
}
export function mountPreflight(stateDir: string, workspace: string, keys: ReadonlySet<string>) {
  const root = resolve(workspace);
  assertStateDirOutsideWorkspace(stateDir, root);
  const fence = assertStateMigrated(stateDir, root, () => [...keys]);
  const { issues, note, instructions, inspectDirectory, scratchFolders } = checks();
  try {
    inside(root, (dir) => {
      instructions(dir, "");
      const seen = new Set<string>();
      for (const e of dir.entries()) {
        const key = e.name;
        if (!isOfficeKey(key)) continue;
        if (!keys.has(key)) {
          note(key, "unregistered");
          continue;
        }
        inspectDirectory(dir, "", key, (office, base) => {
          seen.add(key);
          instructions(office, base);
          for (const reserved of [key, "public"])
            if (lstatSync(office.pathOf(reserved), { throwIfNoEntry: false }))
              note(base + reserved, "shadowed-path");
          if (lstatSync(office.pathOf(OFFICE_LOG_FILENAME), { throwIfNoEntry: false }))
            note(base + OFFICE_LOG_FILENAME, "legacy-chat");
          inspectDirectory(office, base, "scratch", (scratch) => scratchFolders(scratch, key));
        });
      }
      for (const key of keys) if (!seen.has(key)) note(key, "missing-office");
    });
    fence.assertUnchanged();
    return issues;
  } finally {
    fence.close();
  }
}

function checks() {
  const issues: { path: string; reason: string }[] = [];
  const note = (path: string, reason: string) => issues.push({ path, reason });
  function inspect(
    dir: PinnedDirectory,
    base: string,
    name: string,
    visit: (path: string, label: string) => void,
  ) {
    const path = dir.pathOf(name);
    try {
      const s = lstatSync(path, { throwIfNoEntry: false });
      if (!s) return;
      if (s.isSymbolicLink()) throw Error();
      visit(path, base + name);
    } catch {
      note(base + name, "unavailable");
    }
  }
  function inspectDirectory(
    dir: PinnedDirectory,
    base: string,
    name: string,
    visit: (dir: PinnedDirectory, base: string) => void,
  ) {
    inspect(dir, base, name, (path, label) => inside(path, (child) => visit(child, label + "/")));
  }
  const review = (path: string, label: string) => {
    const content = text(path);
    if (
      /\/workspace\/(?:MEMORY\.md|skills\b|public\b)|\.\.\/(?:MEMORY\.md|skills\b|public\b)/.test(
        content,
      )
    )
      note(label, "shared-path");
    if (content.includes("/workspace/v1-")) note(label, "office-path");
  };
  function instructions(dir: PinnedDirectory, base: string) {
    inspect(dir, base, "MEMORY.md", review);
    inspectDirectory(dir, base, "skills", (skills, prefix) => {
      for (const item of skills.entries()) {
        const { name } = item;
        if (item.isSymbolicLink()) note(prefix + name, "unavailable");
        else if (item.isDirectory())
          inspectDirectory(skills, prefix, name, (child, label) =>
            inspect(child, label, "SKILL.md", review),
          );
        else if (name.endsWith(".md")) inspect(skills, prefix, name, review);
      }
    });
  }
  function inspectBacklinks(
    scratch: PinnedDirectory,
    git: PinnedDirectory,
    base: string,
    key: string,
  ) {
    inspectDirectory(git, base, "worktrees", (records, prefix) => {
      for (const { name } of records.entries())
        inspectDirectory(records, prefix, name, (record, label) =>
          inspect(record, label, "gitdir", (backlink) => {
            const parts = scratchPath(text(backlink), key)?.parts ?? [];
            const [folder, leaf] = parts;
            if (!folder || parts.length !== 2 || leaf !== ".git") return;
            const target = scratch.pathOf(folder);
            if (!lstatSync(target, { throwIfNoEntry: false })?.isDirectory()) return;
            if (
              inside(
                target,
                (dir) =>
                  !lstatSync(dir.pathOf(".git"), { throwIfNoEntry: false }) &&
                  dir.entries().length > 0,
              )
            )
              note(prefix + name, "incomplete-link");
          }),
        );
    });
  }
  function scratchFolders(scratch: PinnedDirectory, key: string) {
    const prefix = key + "/scratch/";
    for (const e of scratch.entries()) {
      const label = prefix + e.name;
      if (e.isSymbolicLink()) note(label, "unavailable");
      else if (e.isDirectory())
        inspectDirectory(scratch, prefix, e.name, (dir, base) =>
          inspect(dir, base, ".git", (f, gitPath) => {
            if (lstatSync(f).isDirectory()) {
              inside(f, (git) => inspectBacklinks(scratch, git, gitPath + "/", key));
              return;
            }
            const reason = worktree(scratch, e.name, key, text(f));
            if (reason) note(label, reason);
          }),
        );
    }
  }
  return { issues, note, instructions, inspectDirectory, scratchFolders };
}

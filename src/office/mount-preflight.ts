import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { resolve } from "node:path";
import { assertStateMigrated } from "../env-manifest.js";
import { assertStateDirOutsideWorkspace, pinDirectoryNoFollow } from "../file-guards.js";
import type { PinnedDirectory } from "../infrastructure/types.js";
import { isOfficeKey, OFFICE_LOG_FILENAME } from "./index.js";

const inspectionBytes = 1024 * 1024;
function text(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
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
  } finally {
    closeSync(fd);
  }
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
function worktree(scratch: PinnedDirectory, folder: string, key: string, raw: string) {
  const current = raw.startsWith("gitdir: /workspace/scratch/");
  const prefix = current ? "/workspace/scratch/" : `/workspace/${key}/scratch/`;
  const marker = `gitdir: ${prefix}`;
  if (!raw.startsWith(marker)) return "other-link";
  const parts = raw
    .slice(marker.length)
    .replace(/\r?\n$/, "")
    .split("/");
  if (
    parts.length !== 4 ||
    parts[1] !== ".git" ||
    parts[2] !== "worktrees" ||
    parts.some((p) => !p || p === "." || p === ".." || /[\0\r\n]/.test(p))
  )
    return "other-link";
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
  const { issues, note, instructions, inspect, scratchFolders } = checks();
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
        inspect(dir, "", key, (p) =>
          inside(p, (office) => {
            seen.add(key);
            const base = key + "/";
            instructions(office, base);
            for (const reserved of [key, "public"])
              if (lstatSync(office.pathOf(reserved), { throwIfNoEntry: false }))
                note(base + reserved, "shadowed-path");
            if (lstatSync(office.pathOf(OFFICE_LOG_FILENAME), { throwIfNoEntry: false }))
              note(base + OFFICE_LOG_FILENAME, "legacy-chat");
            inspect(office, base, "scratch", (folder) =>
              inside(folder, (scratch) => scratchFolders(scratch, key)),
            );
          }),
        );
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
    visit: (path: string) => void,
  ) {
    const path = dir.pathOf(name);
    try {
      const s = lstatSync(path, { throwIfNoEntry: false });
      if (!s) return;
      if (s.isSymbolicLink()) throw Error();
      visit(path);
    } catch {
      note(base + name, "unavailable");
    }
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
    inspect(dir, base, "MEMORY.md", (p) => review(p, base + "MEMORY.md"));
    inspect(dir, base, "skills", (p) =>
      inside(p, (skills) => {
        for (const item of skills.entries()) {
          const name = item.name;
          const label = base + "skills/" + name;
          if (item.isSymbolicLink()) note(label, "unavailable");
          else if (item.isDirectory())
            inspect(skills, base + "skills/", name, (d) =>
              inside(d, (child) =>
                inspect(child, label + "/", "SKILL.md", (f) => review(f, label + "/SKILL.md")),
              ),
            );
          else if (name.endsWith(".md"))
            inspect(skills, base + "skills/", name, (f) => review(f, label));
        }
      }),
    );
  }
  function scratchFolders(scratch: PinnedDirectory, key: string) {
    for (const e of scratch.entries()) {
      const label = key + "/scratch/" + e.name;
      if (e.isSymbolicLink()) {
        note(label, "unavailable");
        continue;
      }
      if (!e.isDirectory()) continue;
      inspect(scratch, key + "/scratch/", e.name, (p) =>
        inside(p, (dir) =>
          inspect(dir, label + "/", ".git", (f) => {
            if (lstatSync(f).isDirectory()) return;
            const reason = worktree(scratch, e.name, key, text(f));
            if (reason) note(label, reason);
          }),
        ),
      );
    }
  }
  return { issues, note, instructions, inspect, scratchFolders };
}

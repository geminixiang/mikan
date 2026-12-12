import {
  mkdtempSync,
  realpathSync,
  rmSync,
  readFileSync,
  writeFileSync,
  linkSync,
  symlinkSync,
  renameSync,
  mkdirSync,
  statSync,
  chmodSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, expect, onTestFinished } from "vitest";
import { bindOwnedFiles } from "../infrastructure/owned-files.js";
function fixture() {
  const base = mkdtempSync(join(realpathSync(tmpdir()), "mikan-files-"));
  onTestFinished(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "vault");
  mkdirSync(root, { mode: 0o700 });
  const ref = "journal";
  const pin = bindOwnedFiles(root, [
    { ref, modes: ["read", "writeAtomic", "append"], maxBytes: 32 },
    { ref: "status", modes: ["read"], maxBytes: 8 },
  ]);
  onTestFinished(pin.close);
  return { base, root, ref, files: pin.files, close: pin.close };
}
test("pins relative references, byte limits and modes before handoff", () => {
  const { root, ref, files } = fixture();
  expect(files.read(ref)).toBeUndefined();
  files.writeAtomic(ref, Buffer.from([255, 0]));
  files.append(ref, Buffer.from([2]));
  expect(Array.from(files.read(ref)!)).toEqual([255, 0, 2]);
  expect(statSync(join(root, ref)).mode & 0o777).toBe(0o600);
  for (const name of ["status", "../journal", "/journal", "other", "nested/journal"])
    expect(() => files.writeAtomic(name, Buffer.alloc(1))).toThrow();
  expect(() => files.append(ref, Buffer.alloc(32))).toThrow();
  expect(files.read(ref)).toHaveLength(3);
});
test.each(["symbolic", "hard"])("never reads through or writes to a %s link", (kind) => {
  const { root, base, ref, files } = fixture();
  const other = join(base, "outside");
  writeFileSync(other, "secret", { mode: 0o600 });
  (kind === "symbolic" ? symlinkSync : linkSync)(other, join(root, ref));
  expect(() => files.read(ref)).toThrow();
  expect(() => files.append(ref, Buffer.from("x"))).toThrow();
  expect(() => files.writeAtomic(ref, Buffer.from("x"))).toThrow();
  expect(readFileSync(other, "utf8")).toBe("secret");
});
test("a JSON leaf rule preserves legacy names without granting sibling or parent writes", () => {
  const { root } = fixture();
  const pin = bindOwnedFiles(root, [
    { ref: "offices/*/events/*.json", modes: ["create", "writeAtomic"], maxBytes: 16 },
  ]);
  onTestFinished(pin.close);
  const name = "offices/acme/events/每週 report.json";
  pin.files.create(name, Buffer.from("first"));
  expect(() => pin.files.create(name, Buffer.from("second"))).toThrow();
  expect(readFileSync(join(root, name), "utf8")).toBe("first");
  for (const invalid of [
    "offices/acme/events/../settings.json",
    "offices/acme/events/data.txt",
    "offices/acme/events/foreign\\\\name.json",
    "offices/../events/test.json",
  ])
    expect(() => pin.files.writeAtomic(invalid, Buffer.from("bad"))).toThrow();
});

test("a create-only receipt leaf cannot replace an existing publication", () => {
  const { root, base } = fixture();
  const staging = join(base, "host-staging");
  mkdirSync(staging, { mode: 0o700 });
  const pin = bindOwnedFiles(root, [{ ref: "attachment", modes: ["create"], maxBytes: 32 }], {
    staging,
  });
  onTestFinished(pin.close);
  pin.files.create("attachment", Buffer.from("original"));
  expect(() => pin.files.create("attachment", Buffer.from("replacement"))).toThrow();
  expect(() => pin.files.writeAtomic("attachment", Buffer.from("replacement"))).toThrow();
  expect(readFileSync(join(root, "attachment"), "utf8")).toBe("original");
});

test("rejects a symlink in the root path even when it leads to the original inode", () => {
  const { base, root, files } = fixture();
  files.writeAtomic("journal", Buffer.from("original"));
  const moved = join(base, "moved");
  renameSync(root, moved);
  symlinkSync(moved, root);
  expect(() => files.read("journal")).toThrow();
  expect(() => files.writeAtomic("journal", Buffer.from("replaced"))).toThrow();
  expect(readFileSync(join(moved, "journal"), "utf8")).toBe("original");
});

test("replacing the root cannot retarget a live port", () => {
  const { base, root, files } = fixture();
  renameSync(root, join(base, "old"));
  mkdirSync(root, { mode: 0o700 });
  writeFileSync(join(root, "journal"), "replacement", { mode: 0o600 });
  expect(() => files.writeAtomic("journal", Buffer.from("changed"))).toThrow();
  expect(readFileSync(join(root, "journal"), "utf8")).toBe("replacement");
});

function tree(options: { readableByOthers?: boolean } = {}) {
  const base = mkdtempSync(join(realpathSync(tmpdir()), "mikan-tree-"));
  onTestFinished(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "root");
  mkdirSync(root, { mode: options.readableByOthers ? 0o755 : 0o700 });
  const pin = bindOwnedFiles(
    root,
    [{ ref: "offices/*/log", modes: ["read", "append", "writeAtomic"], maxBytes: 64 }],
    options,
  );
  onTestFinished(pin.close);
  return { base, root, files: pin.files };
}

test("a pattern grants one safe segment per wildcard and creates private parents", () => {
  const { root, files } = tree();
  files.append("offices/a/log", Buffer.from("one\n"));
  files.append("offices/a/log", Buffer.from("two\n"));
  expect(files.read("offices/a/log")?.toString()).toBe("one\ntwo\n");
  expect(statSync(join(root, "offices", "a")).mode & 0o777).toBe(0o700);
  expect(files.read("offices/b/log")).toBeUndefined();
  for (const ref of [
    "offices/../log",
    "offices/a/../b/log",
    "offices/a/b/log",
    "offices//log",
    "/offices/a/log",
    "offices/.a/log",
    "other/a/log",
  ])
    expect(() => files.append(ref, Buffer.from("x"))).toThrow();
});

test("an intermediate symlink to another office cannot be followed", () => {
  const { root, files } = tree();
  files.append("offices/victim/log", Buffer.from("victim\n"));
  symlinkSync(join(root, "offices", "victim"), join(root, "offices", "attacker"));
  expect(() => files.read("offices/attacker/log")).toThrow();
  expect(() => files.append("offices/attacker/log", Buffer.from("x"))).toThrow();
  expect(readFileSync(join(root, "offices", "victim", "log"), "utf8")).toBe("victim\n");
});

test.each([0o777, 0o775])(
  "an intermediate directory writable by others (%o) is refused",
  (mode) => {
    const { root, files } = tree();
    files.append("offices/a/log", Buffer.from("x"));
    chmodSync(join(root, "offices", "a"), mode);
    expect(() => files.read("offices/a/log")).toThrow();
    expect(() => files.append("offices/a/log", Buffer.from("y"))).toThrow();
  },
);

test("a readable-by-others root accepts 0755 but still refuses group or world write", () => {
  const { root, files } = tree({ readableByOthers: true });
  files.append("offices/a/log", Buffer.from("x"));
  expect(files.read("offices/a/log")?.toString()).toBe("x");
  chmodSync(root, 0o777);
  expect(() => files.read("offices/a/log")).toThrow();
  const writable = join(mkdtempSync(join(realpathSync(tmpdir()), "mikan-open-")), "root");
  onTestFinished(() => rmSync(join(writable, ".."), { recursive: true, force: true }));
  mkdirSync(writable, { mode: 0o777 });
  chmodSync(writable, 0o777);
  expect(() => bindOwnedFiles(writable, [], { readableByOthers: true })).toThrow();
});

test("a trailing wildcard grants only names with that prefix", () => {
  const { root } = fixture();
  const pin = bindOwnedFiles(root, [
    { ref: "*/attachment-*", modes: ["read", "writeAtomic"], maxBytes: 8 },
  ]);
  onTestFinished(pin.close);
  pin.files.writeAtomic("a/attachment-1", Buffer.from("x"));
  expect(pin.files.read("a/attachment-1")?.toString()).toBe("x");
  for (const ref of ["a/log.jsonl", "a/attachment", "a/xattachment-1", "attachment-1"])
    expect(() => pin.files.writeAtomic(ref, Buffer.from("x"))).toThrow();
});

test("a narrowed handle stays inside its pinned sub-root", () => {
  const base = mkdtempSync(join(realpathSync(tmpdir()), "mikan-narrow-"));
  onTestFinished(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "root");
  mkdirSync(root, { mode: 0o700 });
  const pin = bindOwnedFiles(root, [
    { ref: "offices/*/log", modes: ["read", "append"], maxBytes: 64 },
  ]);
  onTestFinished(pin.close);
  const a = pin.narrow("offices/a");
  const b = pin.narrow("offices/b");
  a.append("log", Buffer.from("a"));
  b.append("log", Buffer.from("b"));
  for (const ref of ["../b/log", "offices/b/log", "/log", "x/log"])
    expect(() => a.append(ref, Buffer.from("x"))).toThrow();
  renameSync(join(root, "offices", "a"), join(base, "old-a"));
  renameSync(join(root, "offices", "b"), join(root, "offices", "a"));
  expect(() => a.read("log")).toThrow();
  expect(() => a.append("log", Buffer.from("x"))).toThrow();
  expect(readFileSync(join(root, "offices", "a", "log"), "utf8")).toBe("b");
  expect(() => pin.narrow("../x")).toThrow();
});

test("main fixes each grant's disposition; the first matching grant decides", () => {
  const { root } = fixture();
  const pin = bindOwnedFiles(root, [
    { ref: "events/work-*.json", modes: ["create"], maxBytes: 16 },
    { ref: "events/*.json", modes: ["create", "writeAtomic"], maxBytes: 16 },
  ]);
  onTestFinished(pin.close);
  pin.files.create("events/work-1.json", Buffer.from("run"));
  expect(() => pin.files.create("events/work-1.json", Buffer.from("again"))).toThrow();
  expect(() => pin.files.writeAtomic("events/work-1.json", Buffer.from("replaced"))).toThrow();
  const write = pin.files.writeAtomic as (ref: string, bytes: Uint8Array, mode: unknown) => void;
  expect(() => write("events/work-1.json", Buffer.from("replaced"), true)).toThrow();
  expect(readFileSync(join(root, "events", "work-1.json"), "utf8")).toBe("run");
  pin.files.create("events/note.json", Buffer.from("a"));
  pin.files.writeAtomic("events/note.json", Buffer.from("b"));
  expect(readFileSync(join(root, "events", "note.json"), "utf8")).toBe("b");
  for (const ref of ["events/work-1.txt", "events/work-1.json/x", "events/../work-1.json"])
    expect(() => pin.files.create(ref, Buffer.from("x"))).toThrow();
});

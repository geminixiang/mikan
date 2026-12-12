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
test("a create-only receipt leaf cannot replace an existing publication", () => {
  const { root, base } = fixture();
  const staging = join(base, "host-staging");
  mkdirSync(staging, { mode: 0o700 });
  const pin = bindOwnedFiles(
    root,
    [{ ref: "attachment", modes: ["writeAtomic"], maxBytes: 32, createOnly: true }],
    staging,
  );
  onTestFinished(pin.close);
  pin.files.writeAtomic("attachment", Buffer.from("original"));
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

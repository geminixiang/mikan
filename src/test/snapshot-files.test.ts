import { mkdtemp, mkdir, readFile, writeFile, symlink, link, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, expect, onTestFinished } from "vitest";
import { officeKey } from "../office/index.js";
import { copySnapshotFiles } from "../office/snapshot-files.js";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "snapshot-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const key = officeKey({ platform: "slack", conversationId: "C1" });
  const source = join(root, key),
    dest = join(root, "copy");
  await mkdir(source);
  return { root, key, source, dest, copy: () => copySnapshotFiles(root, key, dest) };
}
test("a snapshot contains the captured bytes, never later private changes", async () => {
  const f = await fixture();
  await writeFile(join(f.source, "note"), "public");
  await f.copy();
  await writeFile(join(f.source, "note"), "now private");
  expect(await readFile(join(f.dest, "note"), "utf8")).toBe("public");
});
test.each(["symlink", "hardlink", "oversize"])(
  "rejects %s instead of publishing a partial snapshot",
  async (kind) => {
    const f = await fixture();
    const outside = join(f.root, "outside"),
      path = join(f.source, "data");
    await writeFile(outside, "secret");
    if (kind === "hardlink") await link(outside, path);
    else if (kind === "symlink") await symlink(outside, path);
    else await writeFile(path, Buffer.alloc(8 * 1024 * 1024 + 1));
    await expect(f.copy()).rejects.toThrow();
  },
);
test("exclude the reserved office log before charging the budget but keep project logs", async () => {
  const f = await fixture();
  await writeFile(join(f.source, "log.jsonl"), Buffer.alloc(9 * 1024 * 1024));
  await mkdir(join(f.source, "project"));
  await writeFile(join(f.source, "project", "log.jsonl"), "work");
  await f.copy();
  await expect(readFile(join(f.dest, "log.jsonl"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFile(join(f.dest, "project", "log.jsonl"), "utf8")).toBe("work");
});

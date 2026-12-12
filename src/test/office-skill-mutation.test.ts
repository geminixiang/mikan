import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { expect, test, onTestFinished } from "vitest";
import { mutateOfficeSkill } from "../infrastructure/skill-tree.js";

test.each(["link", "writable"] as const)(
  "rejects %s ancestors before either skill mutation",
  (kind) => {
    const base = mkdtempSync(join(realpathSync(homedir()), ".mikan-skill-test-"));
    onTestFinished(() => rmSync(base, { recursive: true, force: true }));
    const ancestor = join(base, "workspace"),
      outside = join(base, "outside");
    const target = join(outside, "office", "skills", "sample", "SKILL.md");
    mkdirSync(join(outside, "office", "skills", "sample"), { recursive: true });
    writeFileSync(target, "unchanged");
    if (kind === "link") symlinkSync(outside, ancestor);
    else {
      mkdirSync(ancestor);
      chmodSync(ancestor, 0o777);
    }
    for (const change of [
      { action: "save", content: "updated" } as const,
      { action: "delete" } as const,
    ]) {
      expect(() =>
        mutateOfficeSkill(join(ancestor, "office", "skills"), "sample", change),
      ).toThrow();
      expect(readFileSync(target, "utf8")).toBe("unchanged");
    }
  },
);

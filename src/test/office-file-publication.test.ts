import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, relative } from "node:path";
import { test, expect, onTestFinished } from "vitest";
import { publishReceiptFiles } from "../office/receipt-files.js";
import { createWorkspace } from "./workspace-fixture.js";

test.each(["D1", "C1"])(
  "office %s exposes two same-name PDFs as distinct workspace copies",
  (conversationId) => {
    const root = mkdtempSync(join(tmpdir(), "mikan-publication-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const office = createWorkspace({
      root: join(root, "workspace"),
      stateDir: join(root, "state"),
    }).office({ platform: "slack", conversationId });
    const put = (bytes: string) =>
      publishReceiptFiles(office, [
        { name: "../../report.pdf", nativeId: bytes, bytes: Buffer.from(bytes) },
      ]);
    const a = put("first"),
      b = put("second");
    const pa = a.workspaceFile(a.refs[0]!),
      pb = b.workspaceFile(b.refs[0]!);
    expect(pa).not.toBe(pb);
    expect(relative(office.dir, resolve(office.dir, pa))).toBe(pa);
    expect(pa).toMatch(/report\.pdf$/);
    expect(readFileSync(join(office.dir, pa), "utf8")).toBe("first");
    expect(readFileSync(join(office.dir, pb), "utf8")).toBe("second");
    expect(() => b.workspaceFile(a.refs[0]!)).toThrow();
    writeFileSync(join(office.dir, pa), "guest edits");
    expect(a.bytes(a.refs[0]!).toString()).toBe("first");
  },
);

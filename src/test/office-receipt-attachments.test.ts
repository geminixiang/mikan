import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { captureReceiptFiles } from "../office/receipt-files.js";
import { createWorkspace } from "./workspace-fixture.js";

test("two report.pdf files in one DM retain the bytes of their own receipt", async ({
  onTestFinished,
}) => {
  const privateState = mkdtempSync(join(tmpdir(), "mikan-receipt-files-"));
  onTestFinished(() => rmSync(privateState, { recursive: true, force: true }));
  const office = createWorkspace({
    root: join(privateState, "workspace"),
    stateDir: join(privateState, "state"),
  }).office({ platform: "slack", conversationId: "D1" });
  const a = await captureReceiptFiles(office, [
    { name: "report.pdf", bytes: Buffer.from("report A") },
  ]);
  const b = await captureReceiptFiles(office, [
    { name: "report.pdf", bytes: Buffer.from("report B") },
  ]);
  expect(a.refs[0]!.name).toBe("report.pdf");
  expect(b.refs[0]!.name).toBe("report.pdf");
  expect(a.refs[0]).not.toBe(b.refs[0]);
  expect(a.bytes(a.refs[0]!).toString()).toBe("report A");
  expect(b.bytes(b.refs[0]!).toString()).toBe("report B");
  expect(() => b.bytes(a.refs[0]!)).toThrow();
  expect(() => a.bytes(b.refs[0]!)).toThrow();
  expect(() => a.bytes(structuredClone(a.refs[0]!))).toThrow();
  expect(Object.keys(a.refs[0]!)).toEqual(["name"]);
});

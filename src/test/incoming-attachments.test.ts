import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { createOfficeAddress } from "../office/index.js";
import type { Office } from "../office/types.js";
import { createWorkspace } from "./workspace-fixture.js";

const temporaryDirectories: string[] = [];

function makeOffice(): { office: Office; root: string } {
  const root = join(tmpdir(), `mikan-attachments-${Date.now()}-${Math.random()}`);
  mkdirSync(join(root, "workspace"), { recursive: true });
  mkdirSync(join(root, "state"), { recursive: true });
  temporaryDirectories.push(root);
  const workspace = createWorkspace({
    root: join(root, "workspace"),
    stateDir: join(root, "state"),
  });
  return { office: workspace.office(createOfficeAddress("slack", "C1")), root };
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("saveIncomingAttachments", () => {
  test("owns the attachment convention: sanitized receipt-specific names, office-relative paths", async () => {
    const { office } = makeOffice();

    const { saved, failed } = await office.receiveFiles([
      {
        name: "my report (final).pdf",
        timestampMs: 1234567890123,
        download: (destPath) => writeFile(destPath, "content"),
      },
    ]);

    expect(failed).toEqual([]);
    expect(saved).toEqual([
      {
        name: "my report (final).pdf",
        workspaceFile: expect.stringMatching(/^attachment-.*-my_report__final_\.pdf$/),
      },
    ]);
    const onDisk = join(office.dir, saved[0]!.workspaceFile);
    expect(readFileSync(onDisk, "utf-8")).toBe("content");
  });

  test("partitions failures without losing successful downloads", async () => {
    const { office } = makeOffice();

    const canary = "/host/private/save-path-canary";
    const { saved, failed } = await office.receiveFiles([
      { name: "good.txt", download: (destPath) => writeFile(destPath, "ok") },
      {
        name: "bad.txt",
        download: () => Promise.reject(new Error(`write failed at ${canary}`)),
      },
    ]);

    expect(saved).toEqual([
      { name: "good.txt", workspaceFile: expect.stringMatching(/^attachment-.*-good\.txt$/) },
    ]);
    expect(failed).toStrictEqual([{ name: "bad.txt", error: "SAVE_FAILED" }]);
    expect(JSON.stringify({ saved, failed })).not.toContain(canary);
  });

  test("materializes the office before its first write", async () => {
    const { office } = makeOffice();
    expect(existsSync(office.dir)).toBe(false);

    await office.receiveFiles([
      { name: "first.txt", download: (destPath) => writeFile(destPath, "x") },
    ]);

    expect(lstatSync(office.dir).isDirectory()).toBe(true);
    expect(existsSync(office.stateDir)).toBe(true);
  });

  test("failed downloads leave no durable receipt or published file", async () => {
    const { office } = makeOffice();
    const outcome = await office.receiveFiles([
      {
        name: "missing.txt",
        download: async () => {
          throw Error("offline");
        },
      },
    ]);
    expect(outcome).toEqual({ saved: [], failed: [{ name: "missing.txt", error: "SAVE_FAILED" }] });
    expect(existsSync(join(office.stateDir, "receipts"))).toBe(false);
  });

  test("no items: no office materialization, no directories", async () => {
    const { office } = makeOffice();

    const outcome = await office.receiveFiles([]);

    expect(outcome).toEqual({ saved: [], failed: [] });
    expect(existsSync(office.dir)).toBe(false);
  });
});

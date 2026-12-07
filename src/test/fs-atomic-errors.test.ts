import { beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    constants: actual.constants,
    openSync: vi.fn(),
    closeSync: vi.fn(),
    writeFileSync: vi.fn(),
    renameSync: vi.fn(),
    unlinkSync: vi.fn(),
  };
});

const fs = await import("node:fs");
const { atomicWritePrivateFile } = await import("../file-guards.js");

describe("atomicWritePrivateFile error handling", () => {
  beforeEach(() => {
    vi.mocked(fs.unlinkSync).mockReset();
  });

  test("throws and cleans up temp file when writing fails", () => {
    vi.mocked(fs.openSync).mockReturnValue(42);
    vi.mocked(fs.writeFileSync).mockImplementation(() => {
      throw new Error("disk full");
    });

    expect(() => atomicWritePrivateFile("/tmp/target.txt", "hello")).toThrow("disk full");
    expect(fs.writeFileSync).toHaveBeenCalledWith(42, "hello");
    expect(fs.unlinkSync).toHaveBeenCalledWith(
      expect.stringMatching(/\/tmp\/\.target\.txt\..+\.tmp$/),
    );
    expect(fs.unlinkSync).not.toHaveBeenCalledWith("/tmp/target.txt");
    expect(fs.closeSync).toHaveBeenCalledWith(42);
  });

  test("throws and cleans up temp file when renameSync fails", () => {
    vi.mocked(fs.openSync).mockReturnValue(42);
    vi.mocked(fs.writeFileSync).mockReturnValue(undefined);
    vi.mocked(fs.renameSync).mockImplementation(() => {
      throw new Error("cross device");
    });

    expect(() => atomicWritePrivateFile("/tmp/target.txt", "hello")).toThrow("cross device");
    expect(fs.renameSync).toHaveBeenCalled();
    expect(fs.unlinkSync).toHaveBeenCalledWith(
      expect.stringMatching(/\/tmp\/\.target\.txt\..+\.tmp$/),
    );
    expect(fs.unlinkSync).not.toHaveBeenCalledWith("/tmp/target.txt");
  });
});

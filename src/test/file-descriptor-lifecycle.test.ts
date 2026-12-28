import { closeSync, fstatSync, openSync, statSync } from "node:fs";
import { beforeEach, describe, expect, test, vi } from "vitest";
import {
  appendFileNoFollow,
  readSmallTextFileNoFollowIfExists,
  readTextFileNoFollowIfExists,
} from "../file-guards.js";

vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs")>()),
  openSync: vi.fn(),
  fstatSync: vi.fn(),
  closeSync: vi.fn(),
  readFileSync: vi.fn(),
  readSync: vi.fn(),
  writeSync: vi.fn(),
}));

const fixturePath = "/example/file.txt";
const fd = 42;
const directoryStat = statSync(new URL(".", import.meta.url));

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(openSync).mockReturnValue(fd);
});

describe.each([
  { name: "text read", operation: readTextFileNoFollowIfExists },
  {
    name: "small text read",
    operation: (path: string) => readSmallTextFileNoFollowIfExists(path, 16),
  },
  { name: "append", operation: (path: string) => appendFileNoFollow(path, "line\n") },
])("$name", ({ operation }) => {
  test("propagates ENOENT from fstat and closes the acquired descriptor exactly once", () => {
    const statFailure = Object.assign(new Error("fstat failed"), { code: "ENOENT" });
    vi.mocked(fstatSync).mockImplementation(() => {
      throw statFailure;
    });

    expect.soft(() => operation(fixturePath)).toThrow(statFailure);
    expect(closeSync).toHaveBeenCalledExactlyOnceWith(fd);
  });

  test("refuses a non-regular file and closes its descriptor exactly once", () => {
    vi.mocked(fstatSync).mockReturnValue(directoryStat);

    expect(() => operation(fixturePath)).toThrow(`Expected a regular file: ${fixturePath}`);
    expect(closeSync).toHaveBeenCalledExactlyOnceWith(fd);
  });
});

test("a missing file at open is not an error for a read and has no descriptor to close", () => {
  vi.mocked(openSync).mockImplementation(() => {
    throw Object.assign(new Error("open failed"), { code: "ENOENT" });
  });

  expect(readTextFileNoFollowIfExists(fixturePath)).toBeUndefined();
  expect(closeSync).not.toHaveBeenCalled();
});

test("a failed close on a rejected read is surfaced and never retried", () => {
  const closeFailure = Object.assign(new Error("close failed"), { code: "ENOENT" });
  vi.mocked(fstatSync).mockReturnValue(directoryStat);
  vi.mocked(closeSync).mockImplementation(() => {
    throw closeFailure;
  });

  expect(() => readTextFileNoFollowIfExists(fixturePath)).toThrow(closeFailure);
  expect(closeSync).toHaveBeenCalledExactlyOnceWith(fd);
});

import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { Type } from "typebox";
import {
  appendFileNoFollow,
  assertStateDirOutsideWorkspace,
  ensureDirExists,
  parseJsonSchemaValue,
  parseJsonValue,
  readJsonFileIfExists,
  readSmallTextFileNoFollowIfExists,
  readJsonSchemaFileIfExists,
  readTextFileIfExists,
  readTextFileNoFollowIfExists,
} from "../file-guards.js";
import { isRecord } from "../unknown-values.js";

describe("ensureDirExists", () => {
  let dir: string;

  afterEach(() => {
    if (dir && existsSync(dir)) rmSync(dir, { recursive: true });
  });

  test("creates directory recursively", () => {
    dir = join(tmpdir(), `mikan-test-${Date.now()}-${Math.random()}`, "a", "b", "c");
    expect(() => ensureDirExists(dir)).not.toThrow();
    expect(existsSync(dir)).toBe(true);
  });

  test("does not throw if directory already exists", () => {
    dir = join(tmpdir(), `mikan-test-${Date.now()}-${Math.random()}`);
    mkdirSync(dir, { recursive: true });
    expect(() => ensureDirExists(dir)).not.toThrow();
  });
});

describe("readTextFileIfExists", () => {
  let dir: string;
  let filePath: string;

  beforeEach(() => {
    dir = join(tmpdir(), `mikan-test-${Date.now()}-${Math.random()}`);
    mkdirSync(dir, { recursive: true });
    filePath = join(dir, "test.txt");
  });

  afterEach(() => {
    if (existsSync(dir)) rmSync(dir, { recursive: true });
  });

  test("reads existing file", () => {
    writeFileSync(filePath, "content", "utf-8");
    expect(readTextFileIfExists(filePath)).toBe("content");
  });

  test("returns undefined for missing file", () => {
    expect(readTextFileIfExists(join(dir, "nonexistent"))).toBeUndefined();
  });

  test("throws for non-ENOENT error", () => {
    expect(() => readTextFileIfExists("/tmp/")).toThrow();
  });
});

describe("files inside agent-writable directories", () => {
  let dir: string;
  let outside: string;
  let link: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "mikan-nofollow-"));
    outside = join(dir, "host-only.txt");
    writeFileSync(outside, "host secret\n");
    mkdirSync(join(dir, "office"));
    link = join(dir, "office", "log.jsonl");
    symlinkSync(outside, link);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("reading refuses a symbolic link instead of reading its target", () => {
    expect(() => readTextFileNoFollowIfExists(link)).toThrow(/symbolic link.*log\.jsonl/);
  });

  test("reading refuses a directory", () => {
    expect(() => readTextFileNoFollowIfExists(join(dir, "office"))).toThrow(/regular file/);
  });

  test("reading returns a regular file and undefined when missing", () => {
    const file = join(dir, "office", "MEMORY.md");
    writeFileSync(file, "remember\n");
    expect(readTextFileNoFollowIfExists(file)).toBe("remember\n");
    expect(readTextFileNoFollowIfExists(join(dir, "office", "missing"))).toBeUndefined();
  });

  test("reading a small file returns its text and time, and refuses a larger one", () => {
    const file = join(dir, "office", "exit");
    writeFileSync(file, "143\n");
    expect(readSmallTextFileNoFollowIfExists(file, 16)).toEqual({
      text: "143\n",
      mtimeMs: lstatSync(file).mtimeMs,
    });
    expect(() => readSmallTextFileNoFollowIfExists(file, 3)).toThrow(/at most 3 bytes/);
    expect(readSmallTextFileNoFollowIfExists(join(dir, "office", "missing"), 16)).toBeUndefined();
  });

  test("reading a small file refuses a symbolic link and a directory", () => {
    expect(() => readSmallTextFileNoFollowIfExists(link, 16)).toThrow(/symbolic link.*log\.jsonl/);
    expect(() => readSmallTextFileNoFollowIfExists(join(dir, "office"), 16)).toThrow(
      /regular file/,
    );
  });

  test("appending refuses a symbolic link and leaves its target untouched", () => {
    expect(() => appendFileNoFollow(link, "line\n")).toThrow(/symbolic link.*log\.jsonl/);
    expect(readFileSync(outside, "utf-8")).toBe("host secret\n");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
  });

  test("appending creates and extends a regular file", () => {
    const file = join(dir, "office", "new.jsonl");
    appendFileNoFollow(file, "a\n");
    appendFileNoFollow(file, "b\n");
    expect(readFileSync(file, "utf-8")).toBe("a\nb\n");
  });
});

describe("readJsonFileIfExists", () => {
  let dir: string;
  let filePath: string;

  beforeEach(() => {
    dir = join(tmpdir(), `mikan-test-${Date.now()}-${Math.random()}`);
    mkdirSync(dir, { recursive: true });
    filePath = join(dir, "config.json");
  });

  afterEach(() => {
    if (existsSync(dir)) rmSync(dir, { recursive: true });
  });

  test("reads and validates JSON", () => {
    writeFileSync(filePath, '{"key": "value"}', "utf-8");
    const result = readJsonFileIfExists(
      filePath,
      (v): v is Record<string, string> => isRecord(v),
      (d) => `Invalid config: ${d}`,
    );
    expect(result).toEqual({ key: "value" });
  });

  test("returns undefined for missing file", () => {
    expect(
      readJsonFileIfExists(
        join(dir, "nonexistent.json"),
        (v): v is Record<string, string> => isRecord(v),
        (d) => `Invalid: ${d}`,
      ),
    ).toBeUndefined();
  });

  test("throws for malformed JSON", () => {
    writeFileSync(filePath, "not json", "utf-8");
    expect(() =>
      readJsonFileIfExists(
        filePath,
        (v): v is Record<string, string> => isRecord(v),
        (d) => `Invalid config: ${d}`,
      ),
    ).toThrow(/Invalid config/);
  });

  test("throws for unexpected shape", () => {
    writeFileSync(filePath, '"just a string"', "utf-8");
    expect(() =>
      readJsonFileIfExists(
        filePath,
        (v): v is Record<string, string> => isRecord(v),
        (d) => `Invalid config: ${d}`,
      ),
    ).toThrow(/Invalid config/);
  });
});

describe("readJsonSchemaFileIfExists", () => {
  let dir: string;
  let filePath: string;

  beforeEach(() => {
    dir = join(tmpdir(), `mikan-test-${Date.now()}-${Math.random()}`);
    mkdirSync(dir, { recursive: true });
    filePath = join(dir, "schema.json");
  });

  afterEach(() => {
    if (existsSync(dir)) rmSync(dir, { recursive: true });
  });

  test("reads and validates against schema", () => {
    writeFileSync(filePath, '{"name": "test"}', "utf-8");
    const schema = Type.Object({ name: Type.String() });
    const result = readJsonSchemaFileIfExists(
      filePath,
      schema,
      (d) => `Schema validation failed: ${d}`,
    );
    expect(result).toEqual({ name: "test" });
  });

  test("returns undefined for missing file", () => {
    const schema = Type.Object({ name: Type.String() });
    expect(
      readJsonSchemaFileIfExists(join(dir, "nonexistent.json"), schema, (d) => `Failed: ${d}`),
    ).toBeUndefined();
  });

  test("throws for schema mismatch", () => {
    writeFileSync(filePath, '{"age": 25}', "utf-8");
    const schema = Type.Object({ name: Type.String() });
    expect(() =>
      readJsonSchemaFileIfExists(filePath, schema, (d) => `Schema validation failed: ${d}`),
    ).toThrow(/Schema validation failed/);
  });
});

describe("parseJsonSchemaValue", () => {
  test("parses valid JSON matching schema", () => {
    const schema = Type.Object({ x: Type.Number() });
    const result = parseJsonSchemaValue('{"x": 1}', schema, (d) => `bad: ${d}`);
    expect(result).toEqual({ x: 1 });
  });

  test("throws for malformed JSON", () => {
    const schema = Type.Object({ x: Type.Number() });
    expect(() => parseJsonSchemaValue("not json", schema, (d) => `bad: ${d}`)).toThrow(/bad/);
  });

  test("throws for schema mismatch", () => {
    const schema = Type.Object({ x: Type.Number() });
    expect(() => parseJsonSchemaValue('{"x": "string"}', schema, (d) => `bad: ${d}`)).toThrow(
      /bad/,
    );
  });
});

describe("parseJsonValue", () => {
  test("parses valid JSON with custom validator", () => {
    const result = parseJsonValue(
      '{"valid": true}',
      (v): v is Record<string, boolean> => isRecord(v) && "valid" in v,
      (d) => `bad: ${d}`,
    );
    expect(result).toEqual({ valid: true });
  });

  test("throws for malformed JSON", () => {
    expect(() =>
      parseJsonValue(
        "broken",
        (v): v is Record<string, unknown> => isRecord(v),
        (d) => `bad: ${d}`,
      ),
    ).toThrow(/bad/);
  });

  test("throws for unexpected shape", () => {
    expect(() =>
      parseJsonValue(
        "42",
        (v): v is Record<string, unknown> => isRecord(v),
        (d) => `bad: ${d}`,
      ),
    ).toThrow(/bad/);
  });
});

function describeFailure(detail: string, kind: string): string {
  return `${kind}|${detail}`;
}

describe("malformed JSON failure kinds", () => {
  test("reports syntax failures", () => {
    expect(() => parseJsonValue("not json", isRecord, describeFailure)).toThrow(/^syntax\|/);
  });

  test("reports top-level shape failures from a validator", () => {
    expect(() => parseJsonValue("[]", isRecord, describeFailure)).toThrow(
      "shape|unexpected JSON shape",
    );
  });

  test("reports top-level shape failures from a schema", () => {
    const schema = Type.Object({ x: Type.Number() });
    expect(() => parseJsonSchemaValue("[]", schema, describeFailure)).toThrow(
      "shape|unexpected JSON shape",
    );
  });

  test("reports nested field failures with their path", () => {
    const schema = Type.Object({ x: Type.Number() });
    expect(() => parseJsonSchemaValue('{"x": "string"}', schema, describeFailure)).toThrow(
      /^field\|\/x: /,
    );
  });
});

describe("isRecord", () => {
  test("returns true for plain object", () => {
    expect(isRecord({})).toBe(true);
    expect(isRecord({ key: "value" })).toBe(true);
  });

  test("returns false for null", () => {
    expect(isRecord(null)).toBe(false);
  });

  test("returns false for array", () => {
    expect(isRecord([1, 2, 3])).toBe(false);
  });

  test("returns false for primitives", () => {
    expect(isRecord("string")).toBe(false);
    expect(isRecord(42)).toBe(false);
    expect(isRecord(true)).toBe(false);
    expect(isRecord(undefined)).toBe(false);
  });
});

describe("assertStateDirOutsideWorkspace", () => {
  test("throws under sandboxed modes when state dir is inside the working dir", () => {
    expect(() => assertStateDirOutsideWorkspace("/work/.mikan", "/work")).toThrow(
      /must not be inside the working directory/,
    );
    expect(() => assertStateDirOutsideWorkspace("/work", "/work")).toThrow();
  });

  test("the filesystem root contains every state directory", () => {
    expect(() => assertStateDirOutsideWorkspace("/work/.mikan", "/")).toThrow(/must not be inside/);
  });

  test("resolves aliases of existing parents even before state exists", () => {
    const dir = mkdtempSync(join(tmpdir(), "mikan-alias-"));
    try {
      const alias = join(dir, "alias");
      symlinkSync(dir, alias);
      const state = join(dir, "future", "state");
      expect(() => assertStateDirOutsideWorkspace(state, join(alias, "future"))).toThrow(
        /must not be inside/,
      );
      expect(() =>
        assertStateDirOutsideWorkspace(join(alias, "future", "state"), join(dir, "future")),
      ).toThrow(/must not be inside/);
      expect(() => assertStateDirOutsideWorkspace(state, join(alias, "other"))).not.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("uses the actual filesystem for case aliases of existing parents", () => {
    const dir = mkdtempSync(join(tmpdir(), "mikan-case-"));
    try {
      const state = join(dir, "Project", ".mikan");
      expect(() => assertStateDirOutsideWorkspace(state, join(dir, "PROJECT"))).toThrow(
        /must not be inside/,
      );
      mkdirSync(state, { recursive: true });
      const alias = join(dir, "PROJECT");
      const check = () => assertStateDirOutsideWorkspace(state, alias);
      if (existsSync(alias)) expect(check).toThrow(/must not be inside/);
      else {
        mkdirSync(alias);
        expect(check).not.toThrow();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("containment respects path boundaries", () => {
    expect(() => assertStateDirOutsideWorkspace("/work-state", "/work")).not.toThrow();
    expect(() => assertStateDirOutsideWorkspace("/elsewhere", "/work")).not.toThrow();
  });
});

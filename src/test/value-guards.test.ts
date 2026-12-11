import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { packageVersion } from "../package-version.js";
import { errorMessage, isRecord, toJsonValue } from "../unknown-values.js";

describe("value guards", () => {
  test("isRecord accepts plain objects only", () => {
    expect([{}, { a: 1 }].every(isRecord)).toBe(true);
    expect([null, [], "x", 1, undefined].some(isRecord)).toBe(false);
  });

  test("errorMessage reads an Error's message and stringifies anything else", () => {
    expect(errorMessage(new Error("boom"))).toBe("boom");
    expect(errorMessage("plain")).toBe("plain");
    expect(errorMessage(42)).toBe("42");
  });

  test("toJsonValue copies through JSON and maps undefined to null", () => {
    const input = { a: [1, { b: "c" }], d: undefined };
    const copy = toJsonValue(input);
    expect(copy).toEqual({ a: [1, { b: "c" }] });
    expect(copy).not.toBe(input);
    expect(toJsonValue(undefined)).toBeNull();
  });

  test("packageVersion reports the version in package.json", () => {
    const { version } = JSON.parse(readFileSync("package.json", "utf8")) as { version: string };
    expect(packageVersion()).toBe(version);
  });
});

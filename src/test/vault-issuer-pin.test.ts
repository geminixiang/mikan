import {
  mkdtempSync,
  realpathSync,
  symlinkSync,
  chmodSync,
  writeFileSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, expect, onTestFinished, vi } from "vitest";
import { issuerRefusal } from "../cli/doctor.js";
import { verifyIssuerPin, pinCleanIssuer } from "../infrastructure/issuer-pin.js";
const origin = "https://oc.example",
  endpoint = origin + "/mcp",
  storeId = "40f55df5-5bc9-47d1-a276-af28fdef57e0",
  pin = JSON.stringify({ v: 1, origin, storeId });
function state() {
  const dir = mkdtempSync(join(tmpdir(), "issuer-pin-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return realpathSync(dir);
}
test("only explicit clean setup creates a pin; reads and failed re-pins do not change it", () => {
  const dir = state();
  expect(() => verifyIssuerPin(dir, endpoint, pin)).toThrow();
  pinCleanIssuer(dir, endpoint, pin);
  expect(verifyIssuerPin(dir, endpoint, pin)).toBe(
    JSON.stringify(["oc-issuer-v1", origin, storeId]),
  );
  expect(() => pinCleanIssuer(dir, endpoint, pin)).toThrow();
  expect(() => verifyIssuerPin(dir, "http://oc.example/mcp", pin)).toThrow();
  chmodSync(join(dir, "issuer-pin.json"), 0o644);
  expect(() => verifyIssuerPin(dir, endpoint, pin)).toThrow();
});
test("a malformed saved pin is not attributed to a valid fresh observation", () => {
  const dir = state();
  writeFileSync(join(dir, "issuer-pin.json"), "{", { mode: 0o600 });
  let failure: unknown;
  try {
    verifyIssuerPin(dir, endpoint, pin);
  } catch (error) {
    failure = error;
  }
  expect(issuerRefusal(failure)).toBe("pin");
});
test("a symlink pin cannot authorize a boot", () => {
  const dir = state();
  writeFileSync(join(dir, "other"), pin, { mode: 0o600 });
  symlinkSync("other", join(dir, "issuer-pin.json"));
  expect(() => verifyIssuerPin(dir, endpoint, pin)).toThrow();
});
test.each([
  "",
  JSON.stringify({ v: 1, origin, storeId: "9e14e326-9a1d-4ed7-a7cf-03cb6242caab" }),
  JSON.stringify({ v: 1, origin: "https://replacement.example", storeId }),
  JSON.stringify({ v: 1, origin, storeId, extra: true }),
])("a missing or changed observation cannot start reconciliation", (observation) => {
  const root = state(),
    file = join(root, "issuer-pin.json");
  writeFileSync(file, pin, { mode: 0o600 });
  const reconcile = vi.fn();
  expect(() => reconcile(verifyIssuerPin(root, endpoint, observation))).toThrow();
  expect(reconcile).not.toHaveBeenCalled();
  expect(readFileSync(file, "utf8")).toBe(pin);
});

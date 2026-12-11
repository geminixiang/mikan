import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { readArchitectureMap, scanArchitecture, type ScanResult } from "./architecture-graph.js";

const map = readArchitectureMap(`
schema_version = "2"
system = "mikan"
composition_root = "src/main.ts"
config_reader = "src/env-manifest.ts"

[[blocks]]
id = "edge"
name = "Edge"
owns = "transport"
consumes = ["run", "office"]
files = ["src/adapters/", "src/main.ts"]

[[blocks]]
id = "run"
name = "Run"
owns = "turns"
consumes = ["office", "pi"]
files = ["src/runtime/"]

[[blocks]]
id = "office"
name = "Office"
owns = "addresses"
consumes = []
files = ["src/office/"]

[[blocks]]
id = "pi"
name = "Pi driver"
owns = "model calls"
consumes = []
files = ["src/harness/"]

[[blocks]]
id = "infrastructure"
name = "Infrastructure"
owns = "config and logging"
consumes = []
files = ["src/env-manifest.ts", "src/log.ts"]

[[concepts]]
id = "address"
name = "Address"
owner = "office"
meaning = "office keys"
contract = ["src/office/index.ts#officeKey", "src/office/index.ts#Office"]
consumers = ["edge", "run"]
tests = []

[[concepts]]
id = "driver"
name = "Driver"
owner = "pi"
meaning = "turn execution"
contract = ["src/harness/driver.ts#execute", "src/harness/driver.ts#Turn"]
consumers = ["run"]
tests = []

[[concepts]]
id = "helpers"
name = "Helpers"
owner = "infrastructure"
meaning = "pure helpers"
contract = ["src/env-manifest.ts#platformIsActive", "src/log.ts#logInfo"]
consumers = ["edge", "run", "office", "pi"]
tests = []
`);

const modules: Record<string, string> = {
  "package.json": '{ "type": "module" }',
  "src/office/index.ts": [
    "export interface Office { key: string }",
    "export function officeKey(id: string): string { return id; }",
    "export function privateHelper(): string { return 'x'; }",
  ].join("\n"),
  "src/harness/driver.ts": [
    "export interface Turn { text: string }",
    "export function execute(turn: Turn): string { return turn.text; }",
  ].join("\n"),
  "src/runtime/x.ts": "export const loaded = true;",
  "src/adapters/bot.ts": "export const bot = 1;",
  "src/log.ts": "export function logInfo(text: string): void { void text; }",
  "src/env-manifest.ts": [
    "export function readEnv(name: string): string | undefined { return process.env[name]; }",
    "type Lookup = (name: string) => string | undefined;",
    "export function platformIsActive(key: string, env: Lookup = readEnv): boolean { return Boolean(env(key)); }",
  ].join("\n"),
  "src/main.ts": [
    'import { readEnv } from "./env-manifest.js";',
    'import { execute } from "./harness/driver.js";',
    'const { bot } = await import("./adapters/bot.js");',
    "export const wired = [bot, execute, readEnv('X')];",
    "export const proxy = process.env.HTTPS_PROXY;",
  ].join("\n"),
  "src/harness/side-effect.ts": 'import "../runtime/x.js";',
  "src/office/static.ts":
    'import { execute } from "../harness/driver.js";\nexport const a = execute;',
  "src/office/type-only.ts":
    'import type { Turn } from "../harness/driver.js";\nexport type A = Turn;',
  "src/office/import-type.ts": 'export type A = import("../harness/driver.js").Turn;',
  "src/office/lazy-variable.ts":
    'const driver = await import("../harness/driver.js");\nexport const a = driver.execute;',
  "src/office/destructured-dynamic.ts":
    'const { execute } = await import("../harness/driver.js");\nexport const a = execute;',
  "src/runtime/lazy-adapter.ts":
    'const { bot } = await import("../adapters/bot.js");\nexport const a = bot;',
  "src/runtime/named.ts":
    'import { officeKey } from "../office/index.js";\nexport const a = officeKey;',
  "src/runtime/aliased.ts":
    'import { officeKey as key } from "../office/index.js";\nexport const a = key;',
  "src/runtime/namespace.ts":
    'import * as office from "../office/index.js";\nexport const a = office.officeKey("x");\nexport type B = office.Office;',
  "src/runtime/private-named.ts":
    'import { privateHelper } from "../office/index.js";\nexport const a = privateHelper;',
  "src/runtime/private-property.ts":
    'import * as office from "../office/index.js";\nexport const a = office.privateHelper();',
  "src/runtime/private-bracket.ts":
    'import * as office from "../office/index.js";\nexport const a = office["privateHelper"]();',
  "src/runtime/private-destructuring.ts":
    'import * as office from "../office/index.js";\nconst { privateHelper } = office;\nexport const a = privateHelper;',
  "src/runtime/private-re-export.ts": 'export { privateHelper } from "../office/index.js";',
  "src/runtime/escaped-namespace.ts":
    'import * as office from "../office/index.js";\nconst alias = office;\nexport const a = alias.officeKey("x");',
  "src/runtime/reader-alias.ts":
    'import { readEnv as read } from "../env-manifest.js";\nexport const a = read("X");',
  "src/runtime/reader-namespace.ts":
    'import * as env from "../env-manifest.js";\nexport const a = env.readEnv("X");',
  "src/runtime/raw-env.ts": "export const a = process.env.X;",
  "src/runtime/destructured-env.ts": "const { env } = process;\nexport const a = env.X;",
  "src/runtime/bracket-env.ts": 'export const a = process["env"].X;',
  "src/runtime/imported-env.ts": 'import { env } from "node:process";\nexport const a = env.X;',
  "src/runtime/global-env.ts": "export const a = globalThis.process.env.X;",
  "src/runtime/ambient-wrapper.ts":
    'import { platformIsActive } from "../env-manifest.js";\nexport const a = platformIsActive("slack");',
  "src/runtime/explicit-input.ts":
    'import { platformIsActive } from "../env-manifest.js";\nexport const a = platformIsActive("slack", () => "x");',
  "src/runtime/negative-controls.ts":
    '// import "../harness/driver.js"; process.env.X\nexport const a = "process.env.X import(\\"../harness/driver.js\\")";',
};

let root: string;
let result: ScanResult;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "mikan-architecture-scan-"));
  for (const [file, text] of Object.entries(modules)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), `${text}\n`);
  }
  result = scanArchitecture(map, root);
}, 60_000);

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const violationsOf = (file: string) =>
  result.violations.filter((violation) => violation.split(" ")[1] === file);

describe("architecture scanner on real modules", () => {
  test.each([
    [
      "a forbidden side-effect load",
      "src/harness/side-effect.ts",
      ["import src/harness/side-effect.ts -> src/runtime/x.ts#*load"],
    ],
    [
      "a forbidden static import",
      "src/office/static.ts",
      ["import src/office/static.ts -> src/harness/driver.ts#execute"],
    ],
    [
      "a forbidden type-only import",
      "src/office/type-only.ts",
      ["import src/office/type-only.ts -> src/harness/driver.ts#Turn"],
    ],
    [
      "a forbidden import('…').T",
      "src/office/import-type.ts",
      ["import src/office/import-type.ts -> src/harness/driver.ts#Turn"],
    ],
    [
      "a forbidden lazy module variable",
      "src/office/lazy-variable.ts",
      ["import src/office/lazy-variable.ts -> src/harness/driver.ts#execute"],
    ],
    [
      "a forbidden destructured dynamic import",
      "src/office/destructured-dynamic.ts",
      ["import src/office/destructured-dynamic.ts -> src/harness/driver.ts#execute"],
    ],
    [
      "a lazy adapter load outside the composition root",
      "src/runtime/lazy-adapter.ts",
      ["import src/runtime/lazy-adapter.ts -> src/adapters/bot.ts#bot"],
    ],
    [
      "a private symbol by name",
      "src/runtime/private-named.ts",
      ["import src/runtime/private-named.ts -> src/office/index.ts#privateHelper"],
    ],
    [
      "a private symbol through a namespace property",
      "src/runtime/private-property.ts",
      ["import src/runtime/private-property.ts -> src/office/index.ts#privateHelper"],
    ],
    [
      "a private symbol through bracket access",
      "src/runtime/private-bracket.ts",
      ["import src/runtime/private-bracket.ts -> src/office/index.ts#privateHelper"],
    ],
    [
      "a private symbol through namespace destructuring",
      "src/runtime/private-destructuring.ts",
      ["import src/runtime/private-destructuring.ts -> src/office/index.ts#privateHelper"],
    ],
    [
      "a private symbol through a re-export",
      "src/runtime/private-re-export.ts",
      ["import src/runtime/private-re-export.ts -> src/office/index.ts#privateHelper"],
    ],
    [
      "an escaped namespace",
      "src/runtime/escaped-namespace.ts",
      ["import src/runtime/escaped-namespace.ts -> src/office/index.ts#*namespace"],
    ],
    [
      "an aliased env reader",
      "src/runtime/reader-alias.ts",
      ["import src/runtime/reader-alias.ts -> src/env-manifest.ts#readEnv"],
    ],
    [
      "an env reader through a namespace",
      "src/runtime/reader-namespace.ts",
      ["import src/runtime/reader-namespace.ts -> src/env-manifest.ts#readEnv"],
    ],
    [
      "raw process.env",
      "src/runtime/raw-env.ts",
      ["env-read src/runtime/raw-env.ts -> process#env"],
    ],
    [
      "destructured process env",
      "src/runtime/destructured-env.ts",
      ["env-read src/runtime/destructured-env.ts -> process#env"],
    ],
    [
      "bracket process env",
      "src/runtime/bracket-env.ts",
      ["env-read src/runtime/bracket-env.ts -> process#env"],
    ],
    [
      "env imported from node:process",
      "src/runtime/imported-env.ts",
      ["env-read src/runtime/imported-env.ts -> process#env"],
    ],
    [
      "globalThis.process.env",
      "src/runtime/global-env.ts",
      ["env-read src/runtime/global-env.ts -> process#env"],
    ],
    [
      "an ambient default left in place",
      "src/runtime/ambient-wrapper.ts",
      ["env-read src/runtime/ambient-wrapper.ts -> src/env-manifest.ts#platformIsActive"],
    ],
    ["raw env in the composition root", "src/main.ts", ["env-read src/main.ts -> process#env"]],
  ])("rejects %s", (_case, file, expected) => {
    expect(violationsOf(file)).toEqual(expected);
  });

  test.each([
    ["a listed symbol by name", "src/runtime/named.ts"],
    ["a listed symbol under an alias", "src/runtime/aliased.ts"],
    ["listed symbols through a namespace", "src/runtime/namespace.ts"],
    ["an ambient-default helper given its input", "src/runtime/explicit-input.ts"],
    ["strings and comments that only mention imports and env", "src/runtime/negative-controls.ts"],
    ["raw env inside the config reader", "src/env-manifest.ts"],
  ])("accepts %s", (_case, file) => {
    expect(violationsOf(file)).toEqual([]);
  });

  test("finds the config reader's readers and ambient defaults", () => {
    expect(result.ambientReaders).toEqual(["src/env-manifest.ts#readEnv"]);
  });
});

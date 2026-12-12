import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { beforeAll, describe, expect, test } from "vitest";
import {
  blocksOf,
  INFRASTRUCTURE,
  matchesMember,
  mayConsume,
  productionFiles,
  readArchitectureMap,
  repositoryRoot,
  scanArchitecture,
  type ArchitectureMap,
  type ScanResult,
} from "./architecture-graph.js";
import { LEDGER, MILESTONES } from "./architecture-ledger.js";

const map = readArchitectureMap();
const files = productionFiles();
const blockIds = new Set(map.blocks.map((block) => block.id));
const trackedKeys = LEDGER.flatMap((cause) => cause.keys);

describe("architecture.toml", () => {
  test("Sandbox alone can import the Office materializer; Run can only pass the projection", () => {
    const materializers = map.concepts.filter((c) =>
      c.contract.includes("src/office/projection.ts#materializeWorkspace"),
    );
    expect(materializers[0]?.witness).toContain("manager-provisional; owner review pending");
    expect(materializers.map((c) => c.consumers)).toEqual([["sandbox"]]);
    expect(trackedKeys.filter((k) => k.endsWith("#materializeWorkspace"))).toEqual([]);
  });
  test("every block and concept has its fields, and IDs are unique", () => {
    const problems: string[] = [];
    if (map.composition_root !== "src/main.ts")
      problems.push("composition_root must be src/main.ts");
    if (!blocksOf(map, map.config_reader).includes(INFRASTRUCTURE)) {
      problems.push("config_reader must be an Infrastructure file");
    }
    for (const kind of ["blocks", "concepts"] as const) {
      const ids = map[kind].map((record) => record.id);
      if (new Set(ids).size !== ids.length) problems.push(`${kind}: duplicate IDs`);
    }
    for (const block of map.blocks) {
      if (!block.name || !block.owns)
        problems.push(`block ${block.id}: name and owns are required`);
      for (const owner of block.consumes) {
        if (!blockIds.has(owner) || owner === block.id || owner === INFRASTRUCTURE) {
          problems.push(`block ${block.id}: consumes ${owner}, which is not another product block`);
        }
      }
    }
    for (const concept of map.concepts) {
      const where = `concept ${concept.id}`;
      if (!concept.name || !concept.meaning)
        problems.push(`${where}: name and meaning are required`);
      if (!blockIds.has(concept.owner)) problems.push(`${where}: unknown owner ${concept.owner}`);
      const actual = concept.contract.length;
      const planned = concept.planned?.length ?? 0;
      if (actual + planned !== 1) {
        problems.push(`${where}: must name exactly one actual symbol or planned operation`);
      }
      if (!concept.witness?.trim()) problems.push(`${where}: names no source or test witness`);
      if (concept.consumers.length === 0) problems.push(`${where}: names no consumer`);
      for (const consumer of concept.consumers) {
        if (consumer !== map.composition_root && !mayConsume(map, consumer, concept.owner)) {
          problems.push(`${where}: ${consumer} may not consume ${concept.owner}`);
        }
      }
      for (const testFile of concept.tests) {
        if (
          !/^src\/test\/[^/]+\.test\.ts$/.test(testFile) ||
          !existsSync(join(repositoryRoot, testFile))
        ) {
          problems.push(`${where}: test ${testFile} does not exist`);
        }
      }
    }
    expect(problems).toEqual([]);
  });

  test("every production file belongs to exactly one block", () => {
    const problems = files.flatMap((file) => {
      const owners = blocksOf(map, file);
      return owners.length === 1 ? [] : [`${file}: ${owners.join(", ") || "no block"}`];
    });
    const unused = map.blocks.flatMap((block) =>
      block.files
        .filter((member) => !files.some((file) => matchesMember(file, member)))
        .map((member) => `${block.id}: ${member} matches no production file`),
    );
    expect([...problems, ...unused]).toEqual([]);
  });

  test("an empty block is allowed only by a named allowance that expires at a milestone", () => {
    const allowed = new Set(
      (map.allowances ?? [])
        .filter(
          (allowance) => allowance.rule === "empty-block" && MILESTONES.includes(allowance.expires),
        )
        .map((allowance) => allowance.block),
    );
    const empty = map.blocks.filter((block) => block.files.length === 0).map((block) => block.id);
    expect(empty.filter((block) => !allowed.has(block))).toEqual([]);
    expect([...allowed].filter((block) => !empty.includes(block))).toEqual([]);
  });

  test("every contract symbol is an exported declaration in a file of its owner", () => {
    const problems: string[] = [];
    for (const concept of map.concepts) {
      for (const entry of concept.contract) {
        const [file = "", symbol = ""] = entry.split("#");
        if (!blocksOf(map, file).includes(concept.owner)) {
          problems.push(`${concept.id}: ${file} is not in ${concept.owner}`);
          continue;
        }
        const text = readFileSync(join(repositoryRoot, file), "utf8");
        const exported = new RegExp(
          String.raw`^export\s+(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?|class|interface|type|const|let|enum)\s+${symbol}\b`,
          "m",
        );
        if (!exported.test(text)) problems.push(`${concept.id}: ${entry} is not exported`);
      }
    }
    expect(problems).toEqual([]);
  });

  test("docs/architecture.md is generated from architecture.toml", () => {
    const generated = spawnSync(
      process.execPath,
      [join(repositoryRoot, "scripts/architecture-view.mjs"), "--stdout"],
      { encoding: "utf8" },
    );
    expect(generated.status).toBe(0);
    const view = readFileSync(join(repositoryRoot, "docs/architecture.md"), "utf8");
    expect(view, "run npm run architecture").toBe(generated.stdout);
  });
});

describe("cross-block scanner regressions", () => {
  const fixtureMap: ArchitectureMap = {
    schema_version: "2",
    system: "mikan",
    composition_root: "src/main.ts",
    config_reader: "src/env-manifest.ts",
    blocks: [
      {
        id: "edge",
        name: "Edge",
        owns: "intake",
        files: ["src/adapters/"],
        consumes: ["office"],
      },
      { id: "office", name: "Office", owns: "addresses", files: ["src/office/"], consumes: [] },
      { id: "run", name: "Run", owns: "turns", files: ["src/runtime/"], consumes: ["office"] },
      {
        id: INFRASTRUCTURE,
        name: "Infrastructure",
        owns: "config",
        files: ["src/env-manifest.ts"],
        consumes: [],
      },
    ],
    concepts: [
      {
        id: "ready",
        name: "Ready",
        owner: "office",
        meaning: "Inert readiness data",
        contract: ["src/office/index.ts#ready"],
        consumers: ["edge", "run"],
        tests: [],
      },
      {
        id: "lookup",
        name: "Lookup",
        owner: INFRASTRUCTURE,
        meaning: "Config checks with an explicit lookup",
        contract: ["src/env-manifest.ts#platformIsActive"],
        consumers: ["run"],
        tests: [],
      },
    ],
  };
  const cases = [
    {
      name: "rejects a side-effect load on an allowed direction",
      file: "src/runtime/side-effect.ts",
      source: 'import "../office/index.js";',
      expected: ["import src/runtime/side-effect.ts -> src/office/index.ts#*load"],
    },
    {
      name: "rejects an unused namespace load on a forbidden direction",
      file: "src/runtime/unused-namespace.ts",
      source: 'import * as edge from "../adapters/index.js";',
      expected: ["import src/runtime/unused-namespace.ts -> src/adapters/index.ts#*load"],
    },
    {
      name: "rejects an empty named load on an allowed direction",
      file: "src/runtime/empty-import.ts",
      source: 'import {} from "../office/index.js";',
      expected: ["import src/runtime/empty-import.ts -> src/office/index.ts#*load"],
    },
    {
      name: "rejects a forbidden load even when the re-exported symbol is allowed",
      file: "src/runtime/re-export.ts",
      source: 'import { ready } from "../adapters/index.js"; export const value = ready;',
      expected: ["import src/runtime/re-export.ts -> src/adapters/index.ts#*load"],
    },
    {
      name: "accepts a same-block side-effect load",
      file: "src/office/side-effect.ts",
      source: 'import "./index.js";',
      expected: [],
    },
    {
      name: "rejects a dynamic side-effect load on an allowed direction",
      file: "src/runtime/dynamic-side-effect.ts",
      source: 'await import("../office/index.js");',
      expected: ["import src/runtime/dynamic-side-effect.ts -> src/office/index.ts#*load"],
    },
    {
      name: "rejects explicit undefined for an ambient default",
      file: "src/runtime/undefined-default.ts",
      source:
        'import { platformIsActive } from "../env-manifest.js"; platformIsActive("X", undefined);',
      expected: [
        "env-read src/runtime/undefined-default.ts -> src/env-manifest.ts#platformIsActive",
      ],
    },
    {
      name: "rejects an aliased, maybe-undefined lookup",
      file: "src/runtime/maybe-default.ts",
      source: `import { platformIsActive as active } from "../env-manifest.js";
        export function check(input?: (key: string) => string) {
          const lookup = input;
          return active("X", lookup);
        }`,
      expected: ["env-read src/runtime/maybe-default.ts -> src/env-manifest.ts#platformIsActive"],
    },
    {
      name: "accepts a lookup narrowed to a definite callback",
      file: "src/runtime/explicit-lookup.ts",
      source: `import { platformIsActive } from "../env-manifest.js";
        export function check(lookup?: (key: string) => string) {
          return lookup ? platformIsActive("X", lookup) : false;
        }`,
      expected: [],
    },
  ];
  let scan: ScanResult;

  beforeAll(() => {
    const root = mkdtempSync(join(tmpdir(), "mikan-architecture-index-"));
    try {
      const modules = {
        "package.json": '{ "type": "module" }',
        "src/adapters/index.ts": 'export { ready } from "../office/index.js";',
        "src/office/index.ts": "export const ready = true;",
        "src/env-manifest.ts": `function readEnv(key: string) { return process.env[key]; }
          type Lookup = (key: string) => string | undefined;
          export function platformIsActive(key: string, lookup: Lookup = readEnv) {
            return Boolean(lookup(key));
          }`,
        ...Object.fromEntries(cases.map(({ file, source }) => [file, source])),
      };
      for (const [file, source] of Object.entries(modules)) {
        const path = join(root, file);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, source);
      }
      scan = scanArchitecture(fixtureMap, root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  test.each(cases)("$name", ({ file, expected }) => {
    expect(scan.violations.filter((key) => key.split(" ")[1] === file)).toEqual(expected);
  });
});

describe("cross-block rules on the repository", () => {
  let scan: ScanResult;

  beforeAll(() => {
    scan = scanArchitecture(map);
  }, 120_000);

  test("no ambient env reader is offered as a contract", () => {
    const contracts = new Set(map.concepts.flatMap((concept) => concept.contract));
    expect(scan.ambientReaders.filter((reader) => contracts.has(reader))).toEqual([]);
    expect(scan.ambientReaders.length).toBeGreaterThanOrEqual(3);
  });

  test("every ledger cause names its milestone, lead, reason, and exit, and owns its keys alone", () => {
    const problems = LEDGER.flatMap((cause) => [
      ...(MILESTONES.includes(cause.milestone)
        ? []
        : [`${cause.id}: milestone ${cause.milestone}`]),
      ...(cause.lead.trim() && cause.reason.trim() && cause.exit.trim()
        ? []
        : [`${cause.id}: lead, reason, and exit are required`]),
      ...(cause.keys.length > 0 ? [] : [`${cause.id}: lists no key`]),
    ]);
    const ids = LEDGER.map((cause) => cause.id);
    expect([
      ...problems,
      ...ids.filter((id, index) => ids.indexOf(id) !== index).map((id) => `duplicate cause ${id}`),
      ...trackedKeys
        .filter((key, index) => trackedKeys.indexOf(key) !== index)
        .map((key) => `duplicate ${key}`),
    ]).toEqual([]);
  });

  test("no cross-block import or environment read is missing from the ledger", () => {
    const tracked = new Set(trackedKeys);
    expect(
      scan.violations.filter((violation) => !tracked.has(violation)),
      "use a contract symbol of a block you may consume, or ask the owner for a new contract",
    ).toEqual([]);
  });

  test("the ledger holds no key the code no longer needs", () => {
    const current = new Set(scan.violations);
    expect(
      trackedKeys.filter((key) => !current.has(key)),
      "remove fixed keys from src/test/architecture-ledger.ts",
    ).toEqual([]);
  });
});

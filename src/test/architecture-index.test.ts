import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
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
  type ScanResult,
} from "./architecture-graph.js";
import { LEDGER, MILESTONES } from "./architecture-ledger.js";

const map = readArchitectureMap();
const files = productionFiles();
const blockIds = new Set(map.blocks.map((block) => block.id));

describe("architecture.toml", () => {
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
      if (concept.contract.length === 0 && (concept.planned ?? []).length === 0) {
        problems.push(`${where}: lists neither a contract nor a planned operation`);
      }
      if (concept.tests.length === 0) problems.push(`${where}: names no test`);
      for (const consumer of concept.consumers) {
        if (!mayConsume(map, consumer, concept.owner)) {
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
    const keys = LEDGER.flatMap((cause) => cause.keys);
    expect([
      ...problems,
      ...ids.filter((id, index) => ids.indexOf(id) !== index).map((id) => `duplicate cause ${id}`),
      ...keys.filter((key, index) => keys.indexOf(key) !== index).map((key) => `duplicate ${key}`),
    ]).toEqual([]);
  });

  test("no cross-block import or environment read is missing from the ledger", () => {
    const ledger = new Set(LEDGER.flatMap((cause) => cause.keys));
    expect(
      scan.violations.filter((violation) => !ledger.has(violation)),
      "use a contract symbol of a block you may consume, or ask the owner for a new contract",
    ).toEqual([]);
  });

  test("the ledger holds no key the code no longer needs", () => {
    const current = new Set(scan.violations);
    expect(
      LEDGER.flatMap((cause) => cause.keys).filter((key) => !current.has(key)),
      "remove fixed keys from src/test/architecture-ledger.ts",
    ).toEqual([]);
  });
});

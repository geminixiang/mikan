import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { beforeAll, describe, expect, test } from "vitest";
import {
  blocksOf,
  matchesMember,
  productionFiles,
  readArchitectureMap,
  repositoryRoot,
  symbolUses,
  type ArchitectureMap,
  type SymbolUse,
} from "./architecture-graph.js";
import { LEDGER, MILESTONES, type LedgerEntry } from "./architecture-ledger.js";

const map = readArchitectureMap();
const files = productionFiles();
const blockIds = new Set(map.blocks.map((block) => block.id));
const infrastructure = "infrastructure";
const envReaders = new Set(["readEnv", "readStandardEnv", "resolveScopesFromEnv"]);

function mayConsume(consumer: string, owner: string): boolean {
  if (owner === infrastructure) return consumer !== infrastructure;
  return map.blocks.find((block) => block.id === consumer)?.consumes.includes(owner) ?? false;
}

function contractFor(owner: string, consumer: string): Set<string> {
  return new Set(
    map.concepts
      .filter((concept) => concept.owner === owner && concept.consumers.includes(consumer))
      .flatMap((concept) => concept.contract),
  );
}

function key(entry: Pick<LedgerEntry, "rule" | "consumer" | "definer" | "symbol">): string {
  return `${entry.rule} ${entry.consumer} -> ${entry.definer}#${entry.symbol}`;
}

function importViolations(architecture: ArchitectureMap, uses: SymbolUse[]): string[] {
  const found = new Set<string>();
  for (const use of uses) {
    if (use.consumer === architecture.composition_root) continue;
    const allowed =
      mayConsume(use.consumerBlock, use.ownerBlock) &&
      contractFor(use.ownerBlock, use.consumerBlock).has(`${use.definer}#${use.symbol}`);
    if (!allowed) found.add(key({ rule: "import", ...use }));
  }
  return [...found].toSorted();
}

function envReads(): string[] {
  const found = new Set<string>();
  for (const file of files) {
    const [block] = blocksOf(map, file);
    if (block === infrastructure) continue;
    const source = ts.createSourceFile(
      file,
      readFileSync(join(repositoryRoot, file), "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    const visit = (node: ts.Node) => {
      if (
        ts.isPropertyAccessExpression(node) &&
        node.expression.getText(source) === "process" &&
        node.name.text === "env"
      ) {
        found.add(key({ rule: "env-read", consumer: file, definer: "process", symbol: "env" }));
      }
      if (
        file !== map.composition_root &&
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        envReaders.has(node.expression.text)
      ) {
        found.add(
          key({
            rule: "env-read",
            consumer: file,
            definer: "src/env-manifest.ts",
            symbol: node.expression.text,
          }),
        );
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return [...found].toSorted();
}

describe("cross-block import rule", () => {
  const use = (consumer: string, definer: string, symbol: string) => {
    const [consumerBlock = ""] = blocksOf(map, consumer);
    const [ownerBlock = ""] = blocksOf(map, definer);
    return { consumer, consumerBlock, definer, ownerBlock, symbol };
  };

  test.each([
    [
      "Edge using the Pi driver",
      use("src/adapters/x.ts", "src/harness/types.ts", "PiAgentWrapper"),
    ],
    [
      "Run using an Office helper outside the contract",
      use("src/runtime/x.ts", "src/office/index.ts", "officeDir"),
    ],
    ["Infrastructure using a product block", use("src/log.ts", "src/office/index.ts", "officeKey")],
    ["Pi using Office", use("src/harness/x.ts", "src/office/types.ts", "OfficeAddress")],
    ["Sandbox using Run", use("src/sandbox/x.ts", "src/runtime/types.ts", "ConversationEvent")],
  ])("flags %s", (_case, violating) => {
    expect(importViolations(map, [violating])).toHaveLength(1);
  });

  test.each([
    [
      "the composition root wiring anything",
      use("src/main.ts", "src/harness/runner.ts", "createRunner"),
    ],
    [
      "Edge using a Run contract",
      use("src/adapters/x.ts", "src/runtime/types.ts", "ConversationEvent"),
    ],
    ["Run using an Office contract", use("src/runtime/x.ts", "src/office/index.ts", "officeKey")],
    ["a block using Infrastructure", use("src/sandbox/x.ts", "src/log.ts", "logInfo")],
  ])("allows %s", (_case, conforming) => {
    expect(importViolations(map, [conforming])).toEqual([]);
  });
});

describe("architecture.toml", () => {
  test("every block and concept has its fields, and IDs are unique", () => {
    const problems: string[] = [];
    if (map.composition_root !== "src/main.ts")
      problems.push("composition_root must be src/main.ts");
    for (const kind of ["blocks", "concepts"] as const) {
      const ids = map[kind].map((record) => record.id);
      if (new Set(ids).size !== ids.length) problems.push(`${kind}: duplicate IDs`);
    }
    for (const block of map.blocks) {
      if (!block.name || !block.owns)
        problems.push(`block ${block.id}: name and owns are required`);
      for (const owner of block.consumes) {
        if (!blockIds.has(owner) || owner === block.id || owner === infrastructure) {
          problems.push(`block ${block.id}: consumes ${owner}, which is not another product block`);
        }
      }
    }
    for (const concept of map.concepts) {
      const where = `concept ${concept.id}`;
      if (!concept.name || !concept.meaning)
        problems.push(`${where}: name and meaning are required`);
      if (!blockIds.has(concept.owner)) problems.push(`${where}: unknown owner ${concept.owner}`);
      if (concept.contract.length === 0) problems.push(`${where}: lists no contract`);
      if (concept.tests.length === 0) problems.push(`${where}: names no test`);
      for (const consumer of concept.consumers) {
        if (!mayConsume(consumer, concept.owner)) {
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

describe("cross-block rules", () => {
  let violations: string[];

  beforeAll(() => {
    violations = [...importViolations(map, symbolUses(map, files)), ...envReads()];
  }, 120_000);

  test("every ledger entry names its reason, an accountable block, and a removal milestone", () => {
    const problems = LEDGER.flatMap((entry) => [
      ...(entry.reason.trim() ? [] : [`${key(entry)}: no reason`]),
      ...(blockIds.has(entry.owner) ? [] : [`${key(entry)}: unknown owner ${entry.owner}`]),
      ...(MILESTONES.includes(entry.removal) ? [] : [`${key(entry)}: removal ${entry.removal}`]),
    ]);
    const keys = LEDGER.map(key);
    expect([...problems, ...keys.filter((k, i) => keys.indexOf(k) !== i)]).toEqual([]);
  });

  test("no cross-block import or environment read is missing from the ledger", () => {
    const ledger = new Set(LEDGER.map(key));
    expect(
      violations.filter((violation) => !ledger.has(violation)),
      "use a contract symbol of a block you may consume, or ask the owner for a new contract",
    ).toEqual([]);
  });

  test("the ledger holds no entry the code no longer needs", () => {
    const current = new Set(violations);
    expect(
      LEDGER.map(key).filter((entry) => !current.has(entry)),
      "remove fixed entries from src/test/architecture-ledger.ts",
    ).toEqual([]);
  });
});

import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, test } from "vitest";
import { MIGRATIONS } from "../migrations/index.js";
import { collectNodes, readRepositoryFile } from "./source-scan.js";

const directory = fileURLToPath(new URL("../migrations/", import.meta.url));
const released: Record<string, string> = JSON.parse(
  readRepositoryFile("src/test/released-migrations.json"),
);
const rule =
  "src/migrations/README.md: do not edit a released migration; append a repair step instead";

function migrationProgram() {
  const files = readdirSync(directory)
    .filter((name) => name.endsWith(".ts"))
    .map((name) => join(directory, name));
  const options = {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    noResolve: true,
    noLib: true,
    types: [],
    removeComments: true,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
  };
  const host = ts.createCompilerHost(options);
  const getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (...args) => {
    const source = getSourceFile(...args);
    if (!source || !files.includes(source.fileName)) return source;
    const { outputText } = ts.transpileModule(source.text, { compilerOptions: options });
    return ts.createSourceFile(source.fileName, outputText, options.target, true);
  };
  return ts.createProgram(files, options, host);
}

function tokens(node: ts.Node): string[] {
  const children = node.getChildren();
  return children.length ? children.flatMap(tokens) : [node.getText()];
}

function fingerprint(run: ts.Node, checker: ts.TypeChecker): string {
  const bodies = new Map<ts.Node, string>();
  const imports = new Set<string>();
  function visit(body: ts.Node): void {
    if (bodies.has(body)) return;
    bodies.set(body, JSON.stringify(tokens(body)));
    for (const node of collectNodes(body, ts.isIdentifier)) {
      const symbol = ts.isShorthandPropertyAssignment(node.parent)
        ? checker.getShorthandAssignmentValueSymbol(node.parent)
        : checker.getSymbolAtLocation(node);
      const binding = symbol?.valueDeclaration ?? symbol?.declarations?.[0];
      if (!binding) continue;
      let target = binding;
      if (ts.isImportSpecifier(binding)) {
        const source = binding.parent.parent.parent.moduleSpecifier;
        imports.add(
          JSON.stringify([
            node.getText(),
            source.getText(),
            (binding.propertyName ?? binding.name).text,
          ]),
        );
        const resolved = checker.getAliasedSymbol(symbol!).valueDeclaration;
        if (!resolved) continue;
        target = resolved;
      }
      if (
        ts.isSourceFile(target.parent) ||
        (ts.isVariableDeclaration(target) &&
          ts.isVariableDeclarationList(target.parent) &&
          ts.isVariableStatement(target.parent.parent) &&
          ts.isSourceFile(target.parent.parent.parent))
      )
        visit(target);
    }
  }
  visit(run);
  return createHash("sha256")
    .update(JSON.stringify([[...bodies.values()].toSorted(), [...imports].toSorted()]))
    .digest("hex");
}

function initializer(symbol: ts.Symbol | undefined): ts.Expression {
  const decl = symbol?.valueDeclaration;
  if (!decl || !ts.isVariableDeclaration(decl) || !decl.initializer) throw new Error(rule);
  return ts.isCallExpression(decl.initializer) ? decl.initializer.arguments[0]! : decl.initializer;
}

test("released migrations keep their ordered IDs, run bodies and migration-owned helpers", () => {
  const program = migrationProgram();
  const checker = program.getTypeChecker();
  const indexFile = program.getSourceFile(join(directory, "index.ts"))!;
  const registry = checker
    .getExportsOfModule(checker.getSymbolAtLocation(indexFile)!)
    .find((s) => s.name === "MIGRATIONS");
  const array = initializer(registry);
  if (!ts.isArrayLiteralExpression(array)) throw new Error(rule);
  const count = process.env.CHECK_MIGRATION_RELEASE_BOUNDARY
    ? array.elements.length
    : Object.keys(released).length;
  const actual = array.elements.slice(0, count).map((entry, index) => {
    const step = initializer(checker.getAliasedSymbol(checker.getSymbolAtLocation(entry)!));
    if (!ts.isObjectLiteralExpression(step)) throw new Error(rule);
    const run = step.properties.find((property) => property.name?.getText() === "run");
    if (!run) throw new Error(rule);
    const id = MIGRATIONS[index]!.id;
    return [id, fingerprint(run, checker)];
  });
  expect(actual, rule).toEqual(Object.entries(released));
});

import { posix } from "node:path";
import ts from "typescript";
import { expect, test } from "vitest";
import { isProductionFile, scanSourceTree } from "./source-scan.js";

function runtimePath(statement: ts.Statement) {
  if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) return;
  const clause = statement.importClause;
  if (clause?.isTypeOnly) return;
  const bindings = clause?.namedBindings;
  if (
    !clause?.name &&
    bindings &&
    ts.isNamedImports(bindings) &&
    bindings.elements.length &&
    bindings.elements.every((item) => item.isTypeOnly)
  )
    return;
  const specifier = statement.moduleSpecifier.text;
  return specifier.startsWith(".") ? specifier.replace(/\.js$/, ".ts") : undefined;
}

test("production modules have no static runtime import cycles", () => {
  const graph = new Map<string, string[]>();
  for (const { file, ast } of scanSourceTree()) {
    if (!isProductionFile(file)) continue;
    const edges: string[] = [];
    for (const statement of ast.statements) {
      const path = runtimePath(statement);
      if (path) edges.push(posix.join(posix.dirname(file), path));
    }
    graph.set(file, edges);
  }
  const seen = new Set<string>();
  const active = new Set<string>();
  const cycles: string[] = [];
  function visit(file: string) {
    if (active.has(file)) {
      const path = [...active];
      cycles.push([...path.slice(path.indexOf(file)), file].join(" → "));
    }
    if (seen.has(file)) return;
    seen.add(file);
    active.add(file);
    for (const next of graph.get(file) ?? []) visit(next);
    active.delete(file);
  }
  for (const file of graph.keys()) visit(file);
  expect(cycles).toEqual([]);
});

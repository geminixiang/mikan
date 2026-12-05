import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, test } from "vitest";
import { describeLocation, isProductionFile } from "./source-scan.js";

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));
const minimumSwitches = 20;
const literalMember =
  ts.TypeFlags.StringLiteral |
  ts.TypeFlags.NumberLiteral |
  ts.TypeFlags.BooleanLiteral |
  ts.TypeFlags.EnumLiteral;

function isLiteralUnion(type: ts.Type): boolean {
  return type.isUnion() && type.types.every((member) => (member.flags & literalMember) !== 0);
}

function declaredOutsideRepository(symbol: ts.Symbol | undefined): boolean {
  return (symbol?.declarations ?? []).some((declaration) =>
    declaration.getSourceFile().fileName.includes("/node_modules/"),
  );
}

function ownsDiscriminant(checker: ts.TypeChecker, expression: ts.Expression): boolean {
  const type = checker.getTypeAtLocation(expression);
  return (
    !declaredOutsideRepository(type.aliasSymbol) &&
    !declaredOutsideRepository(checker.getSymbolAtLocation(expression))
  );
}

function leavesFunction(statements: readonly ts.Statement[]): boolean {
  const last = statements.at(-1);
  if (!last) return false;
  if (ts.isThrowStatement(last)) return true;
  if (ts.isReturnStatement(last)) return last.expression !== undefined;
  if (ts.isBlock(last)) return leavesFunction(last.statements);
  if (ts.isIfStatement(last)) {
    return (
      last.elseStatement !== undefined &&
      leavesFunction([last.thenStatement]) &&
      leavesFunction([last.elseStatement])
    );
  }
  return (
    ts.isSwitchStatement(last) &&
    last.caseBlock.clauses.some(ts.isDefaultClause) &&
    returnsFromEveryClause(last)
  );
}

function returnsFromEveryClause(statement: ts.SwitchStatement): boolean {
  const clauses = statement.caseBlock.clauses;
  return clauses.every((clause, index) => {
    if (clause.statements.length === 0) return index < clauses.length - 1;
    return leavesFunction(clause.statements);
  });
}

function endsWithSatisfiesNever(statement: ts.SwitchStatement): boolean {
  const last = statement.caseBlock.clauses.at(-1);
  if (!last || !ts.isDefaultClause(last)) return false;
  const first = last.statements[0];
  const expression =
    first && (ts.isExpressionStatement(first) || ts.isReturnStatement(first))
      ? first.expression
      : undefined;
  return (
    expression !== undefined &&
    ts.isSatisfiesExpression(expression) &&
    expression.type.kind === ts.SyntaxKind.NeverKeyword
  );
}

function switchStatements(source: ts.SourceFile): ts.SwitchStatement[] {
  const found: ts.SwitchStatement[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isSwitchStatement(node)) found.push(node);
    node.forEachChild(visit);
  };
  visit(source);
  return found;
}

function unguardedSwitches(checker: ts.TypeChecker, source: ts.SourceFile): number[] {
  return switchStatements(source)
    .filter(
      (statement) =>
        isLiteralUnion(checker.getTypeAtLocation(statement.expression)) &&
        ownsDiscriminant(checker, statement.expression) &&
        !returnsFromEveryClause(statement) &&
        !endsWithSatisfiesNever(statement),
    )
    .map((statement) => statement.getStart(source));
}

function productionProgram(): ts.Program {
  const configPath = join(repositoryRoot, "src/tsconfig.build.json");
  const config = ts.getParsedCommandLineOfConfigFile(
    configPath,
    { noEmit: true },
    { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => undefined },
  );
  if (!config) throw new Error(`Cannot read ${configPath}`);
  return ts.createProgram(config.fileNames, config.options);
}

function snippetViolations(code: string): number {
  const file = join(repositoryRoot, "src/snippet.ts");
  const foreign = join(repositoryRoot, "node_modules/foreign/index.d.ts");
  const files = new Map([
    [file, code],
    [foreign, 'export type Foreign = "a" | "b";\nexport interface Entry { kind: "a" | "b" }\n'],
  ]);
  const options: ts.CompilerOptions = { strict: true, noEmit: true, noLib: true, types: [] };
  const host = ts.createCompilerHost(options);
  const program = ts.createProgram([file], options, {
    ...host,
    fileExists: (path) => files.has(path),
    readFile: (path) => files.get(path),
    getSourceFile: (path, languageVersion) => {
      const text = files.get(path);
      return text === undefined ? undefined : ts.createSourceFile(path, text, languageVersion);
    },
    resolveModuleNameLiterals: (literals) =>
      literals.map(({ text }) => ({
        resolvedModule:
          text === "foreign"
            ? {
                resolvedFileName: foreign,
                extension: ts.Extension.Dts,
                isExternalLibraryImport: true,
              }
            : undefined,
      })),
  });
  const source = program.getSourceFile(file);
  if (!source) throw new Error(`Cannot parse ${dirname(file)}`);
  return unguardedSwitches(program.getTypeChecker(), source).length;
}

const owned = 'type Kind = "a" | "b";\ndeclare const kind: Kind;\ndeclare function act(): void;\n';

describe("switch exhaustiveness guard patterns", () => {
  test("flags a non-returning switch over an owned union without satisfies never", () => {
    expect(snippetViolations(`${owned}switch (kind) { case "a": act(); break; }`)).toBe(1);
    expect(
      snippetViolations(`${owned}switch (kind) { case "a": act(); break; default: act(); }`),
    ).toBe(1);
    expect(
      snippetViolations(
        `${owned}function f() { switch (kind) { case "a": return 1; case "b": act(); } return 2; }`,
      ),
    ).toBe(1);
    expect(
      snippetViolations(
        `${owned}function f(): void { switch (kind) { case "a": act(); return; default: return; } }`,
      ),
    ).toBe(1);
  });

  test("accepts satisfies never, value-returning switches, and unions it does not own", () => {
    expect(
      snippetViolations(
        `${owned}switch (kind) { case "a": act(); break; case "b": break; default: kind satisfies never; }`,
      ),
    ).toBe(0);
    expect(
      snippetViolations(
        `${owned}function f(): number { switch (kind) { case "a": return 1; case "b": { return 2; } } }`,
      ),
    ).toBe(0);
    expect(
      snippetViolations(
        `${owned}declare const n: 1 | 2;\nfunction f(): number { switch (kind) { case "a": { switch (n) { case 1: return 1; default: throw new Error("n"); } } case "b": if (n === 1) { return 2; } else { return 3; } } }`,
      ),
    ).toBe(0);
    expect(
      snippetViolations(
        'declare const text: string;\ndeclare function act(): void;\nswitch (text) { case "a": act(); break; }',
      ),
    ).toBe(0);
    expect(
      snippetViolations(
        'import type { Foreign, Entry } from "foreign";\ndeclare const kind: Foreign;\ndeclare const entry: Entry;\ndeclare function act(): void;\nswitch (kind) { case "a": act(); break; }\nswitch (entry.kind) { case "a": act(); break; }',
      ),
    ).toBe(0);
  });
});

describe("switch exhaustiveness source guard", () => {
  test("a production switch over a mikan-owned union that does not return ends with default: value satisfies never", () => {
    const program = productionProgram();
    const checker = program.getTypeChecker();
    const sources = program
      .getSourceFiles()
      .filter((source) => !source.fileName.includes("/node_modules/"))
      .map((source) => ({
        source,
        file: source.fileName.slice(repositoryRoot.length).replace(/^\//, ""),
      }))
      .filter(({ file }) => file.startsWith("src/") && isProductionFile(file));
    expect(sources.flatMap(({ source }) => switchStatements(source)).length).toBeGreaterThanOrEqual(
      minimumSwitches,
    );

    const offenders = sources.flatMap(({ source }) =>
      unguardedSwitches(checker, source).map((position) => describeLocation(source, position)),
    );
    expect(
      offenders,
      "Adding a variant to the union must fail to compile here instead of being skipped: end the switch with `default: value satisfies never;`.",
    ).toEqual([]);
  }, 30_000);
});

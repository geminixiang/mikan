import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "smol-toml";
import ts from "typescript";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";

export const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));

const BlockSchema = Type.Object({
  id: Type.String(),
  name: Type.String(),
  owns: Type.String(),
  files: Type.Array(Type.String()),
  consumes: Type.Array(Type.String()),
});

const ConceptSchema = Type.Object({
  id: Type.String(),
  name: Type.String(),
  owner: Type.String(),
  meaning: Type.String(),
  contract: Type.Array(Type.String()),
  consumers: Type.Array(Type.String()),
  tests: Type.Array(Type.String()),
});

const AllowanceSchema = Type.Object({
  id: Type.String(),
  block: Type.String(),
  rule: Type.Literal("empty-block"),
  expires: Type.String(),
});

const ArchitectureMapSchema = Type.Object({
  schema_version: Type.Literal("2"),
  system: Type.Literal("mikan"),
  composition_root: Type.String(),
  blocks: Type.Array(BlockSchema),
  concepts: Type.Array(ConceptSchema),
  allowances: Type.Optional(Type.Array(AllowanceSchema)),
});

export type ArchitectureMap = Static<typeof ArchitectureMapSchema>;

export interface SymbolUse {
  consumer: string;
  consumerBlock: string;
  definer: string;
  ownerBlock: string;
  symbol: string;
}

export function readArchitectureMap(text?: string): ArchitectureMap {
  const raw = text ?? readFileSync(join(repositoryRoot, "architecture.toml"), "utf8");
  const value: unknown = parse(raw);
  if (!Value.Check(ArchitectureMapSchema, value)) {
    const [first] = Value.Errors(ArchitectureMapSchema, value);
    throw new Error(`architecture.toml: ${first?.instancePath || "/"} ${first?.message ?? ""}`);
  }
  return value;
}

function toRepositoryPath(path: string): string {
  return relative(repositoryRoot, path).split(sep).join("/");
}

function walk(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return walk(path);
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts") ? [path] : [];
  });
}

export function productionFiles(): string[] {
  return walk(join(repositoryRoot, "src"))
    .map(toRepositoryPath)
    .filter((file) => !file.startsWith("src/test/") && !file.startsWith("src/content/"))
    .toSorted();
}

export function matchesMember(file: string, member: string): boolean {
  return member.endsWith("/") ? file.startsWith(member) : file === member;
}

export function blocksOf(map: ArchitectureMap, file: string): string[] {
  return map.blocks
    .filter((block) => block.files.some((member) => matchesMember(file, member)))
    .map((block) => block.id);
}

function declarationOf(checker: ts.TypeChecker, node: ts.Node) {
  let symbol = checker.getSymbolAtLocation(node);
  if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
  const declaration = symbol?.declarations?.[0];
  if (!symbol || !declaration) return undefined;
  return { file: toRepositoryPath(declaration.getSourceFile().fileName), symbol: symbol.name };
}

export function symbolUses(map: ArchitectureMap, files = productionFiles()): SymbolUse[] {
  const program = ts.createProgram(
    files.map((file) => join(repositoryRoot, file)),
    {
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      noEmit: true,
      skipLibCheck: true,
      types: [],
    },
  );
  const checker = program.getTypeChecker();
  const uses: SymbolUse[] = [];
  const record = (consumer: string, node: ts.Node) => {
    const declared = declarationOf(checker, node);
    if (!declared || !declared.file.startsWith("src/")) return;
    const [consumerBlock] = blocksOf(map, consumer);
    const [ownerBlock] = blocksOf(map, declared.file);
    if (!consumerBlock || !ownerBlock || consumerBlock === ownerBlock) return;
    uses.push({
      consumer,
      consumerBlock,
      definer: declared.file,
      ownerBlock,
      symbol: declared.symbol,
    });
  };
  for (const file of files) {
    const source = program.getSourceFile(join(repositoryRoot, file));
    if (!source) throw new Error(`${file} is not in the program`);
    const namespaces = new Set<string>();
    for (const statement of source.statements) {
      if (!ts.isImportDeclaration(statement)) continue;
      const clause = statement.importClause;
      if (!clause) continue;
      if (clause.name) record(file, clause.name);
      const bindings = clause.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) record(file, element.name);
      }
      if (bindings && ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
    }
    const visit = (node: ts.Node) => {
      if (
        ts.isPropertyAccessExpression(node) &&
        ts.isIdentifier(node.expression) &&
        namespaces.has(node.expression.text)
      ) {
        record(file, node.name);
      } else if (
        ts.isQualifiedName(node) &&
        ts.isIdentifier(node.left) &&
        namespaces.has(node.left.text)
      ) {
        record(file, node.right);
      }
      if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name)) {
        const init = node.initializer;
        const call = init && ts.isAwaitExpression(init) ? init.expression : init;
        if (
          call &&
          ts.isCallExpression(call) &&
          call.expression.kind === ts.SyntaxKind.ImportKeyword
        ) {
          for (const element of node.name.elements) record(file, element.name);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return uses;
}

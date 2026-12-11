import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "smol-toml";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import ts from "typescript";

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
  planned: Type.Optional(Type.Array(Type.String())),
  approval: Type.Optional(Type.String()),
  consumers: Type.Array(Type.String()),
  caller_role: Type.Optional(Type.Literal("implements")),
  witness: Type.Optional(Type.String()),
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
  config_reader: Type.String(),
  blocks: Type.Array(BlockSchema),
  concepts: Type.Array(ConceptSchema),
  allowances: Type.Optional(Type.Array(AllowanceSchema)),
});

export type ArchitectureMap = Static<typeof ArchitectureMapSchema>;

export const INFRASTRUCTURE = "infrastructure";

export function readArchitectureMap(text?: string): ArchitectureMap {
  const raw = text ?? readFileSync(join(repositoryRoot, "architecture.toml"), "utf8");
  const value: unknown = parse(raw);
  if (!Value.Check(ArchitectureMapSchema, value)) {
    const [first] = Value.Errors(ArchitectureMapSchema, value);
    throw new Error(`architecture.toml: ${first?.instancePath || "/"} ${first?.message ?? ""}`);
  }
  return value;
}

function walk(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return walk(path);
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts") ? [path] : [];
  });
}

export function productionFiles(root = repositoryRoot): string[] {
  return walk(join(root, "src"))
    .map((path) => relative(root, path).split(sep).join("/"))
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

export function mayConsume(map: ArchitectureMap, consumer: string, owner: string): boolean {
  if (owner === INFRASTRUCTURE) return consumer !== INFRASTRUCTURE;
  return map.blocks.find((block) => block.id === consumer)?.consumes.includes(owner) ?? false;
}

function contractFor(map: ArchitectureMap, owner: string, consumer: string): Set<string> {
  return new Set(
    map.concepts
      .filter((concept) => concept.owner === owner && concept.consumers.includes(consumer))
      .flatMap((concept) => concept.contract),
  );
}

const MODULE_LOAD = "*load";
const NAMESPACE_ESCAPE = "*namespace";

export interface ScanResult {
  violations: string[];
  ambientReaders: string[];
}

interface Scanner {
  root: string;
  map: ArchitectureMap;
  checker: ts.TypeChecker;
  program: ts.Program;
  found: Set<string>;
}

const repoPath = (scanner: Scanner, fileName: string) =>
  relative(scanner.root, fileName).split(sep).join("/");

function blockOfFile(scanner: Scanner, file: string): string | undefined {
  const [block] = blocksOf(scanner.map, file);
  return block;
}

function moduleFile(scanner: Scanner, from: ts.SourceFile, specifier: string): string | undefined {
  const resolved = ts.resolveModuleName(
    specifier,
    from.fileName,
    scanner.program.getCompilerOptions(),
    ts.sys,
  ).resolvedModule;
  if (!resolved || resolved.isExternalLibraryImport) return undefined;
  const file = repoPath(scanner, resolved.resolvedFileName);
  return file.startsWith("src/") ? file : undefined;
}

function resolveExport(scanner: Scanner, target: string, name: string) {
  const source = scanner.program.getSourceFile(join(scanner.root, target));
  const moduleSymbol = source && scanner.checker.getSymbolAtLocation(source);
  const exported = moduleSymbol
    ? scanner.checker.getExportsOfModule(moduleSymbol).find((symbol) => symbol.name === name)
    : undefined;
  if (!exported) return { file: target, symbol: name };
  const symbol =
    exported.flags & ts.SymbolFlags.Alias ? scanner.checker.getAliasedSymbol(exported) : exported;
  const declaration = symbol.declarations?.[0];
  return declaration
    ? { file: repoPath(scanner, declaration.getSourceFile().fileName), symbol: symbol.name }
    : { file: target, symbol: name };
}

function report(scanner: Scanner, rule: string, consumer: string, definer: string, symbol: string) {
  scanner.found.add(`${rule} ${consumer} -> ${definer}#${symbol}`);
}

function useSymbol(scanner: Scanner, consumer: string, target: string, name: string) {
  if (consumer === scanner.map.composition_root) return;
  const consumerBlock = blockOfFile(scanner, consumer);
  if (!consumerBlock) return;
  const targetBlock = blockOfFile(scanner, target);
  const declared = resolveExport(scanner, target, name);
  const ownerBlock = blockOfFile(scanner, declared.file);
  if (
    targetBlock &&
    targetBlock !== consumerBlock &&
    targetBlock !== ownerBlock &&
    !mayConsume(scanner.map, consumerBlock, targetBlock)
  ) {
    report(scanner, "import", consumer, target, MODULE_LOAD);
  }
  if (!ownerBlock || consumerBlock === ownerBlock) return;
  const allowed =
    mayConsume(scanner.map, consumerBlock, ownerBlock) &&
    contractFor(scanner.map, ownerBlock, consumerBlock).has(`${declared.file}#${declared.symbol}`);
  if (!allowed) report(scanner, "import", consumer, declared.file, declared.symbol);
}

function useModule(scanner: Scanner, consumer: string, target: string, marker: string) {
  if (consumer === scanner.map.composition_root) return;
  const consumerBlock = blockOfFile(scanner, consumer);
  const ownerBlock = blockOfFile(scanner, target);
  if (!consumerBlock || !ownerBlock || consumerBlock === ownerBlock) return;
  report(scanner, "import", consumer, target, marker);
}

function propertyName(node: ts.Node): string | undefined {
  if (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) return node.text;
  return undefined;
}

function unwrapAwait(node: ts.Node): ts.Node {
  let current = node.parent;
  while (current && (ts.isParenthesizedExpression(current) || ts.isAwaitExpression(current))) {
    current = current.parent;
  }
  return current;
}

function trackModuleValue(
  scanner: Scanner,
  consumer: string,
  target: string,
  binding: ts.Identifier,
  source: ts.SourceFile,
) {
  const symbol = scanner.checker.getSymbolAtLocation(binding);
  let used = false;
  const visit = (node: ts.Node) => {
    if (
      ts.isIdentifier(node) &&
      node !== binding &&
      scanner.checker.getSymbolAtLocation(node) === symbol
    ) {
      used = true;
      useModuleMember(scanner, consumer, target, node);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (!used) useModule(scanner, consumer, target, MODULE_LOAD);
}

function useBindingElements(
  scanner: Scanner,
  consumer: string,
  target: string,
  pattern: ts.ObjectBindingPattern,
) {
  if (pattern.elements.length === 0) useModule(scanner, consumer, target, MODULE_LOAD);
  for (const element of pattern.elements) {
    const name = propertyName(element.propertyName ?? element.name);
    if (name) useSymbol(scanner, consumer, target, name);
    else useModule(scanner, consumer, target, NAMESPACE_ESCAPE);
  }
}

function useExportDeclaration(
  scanner: Scanner,
  consumer: string,
  target: string,
  statement: ts.ExportDeclaration,
) {
  const clause = statement.exportClause;
  if (!clause || !ts.isNamedExports(clause)) {
    useModule(scanner, consumer, target, NAMESPACE_ESCAPE);
    return;
  }
  if (clause.elements.length === 0) useModule(scanner, consumer, target, MODULE_LOAD);
  for (const element of clause.elements) {
    useSymbol(scanner, consumer, target, (element.propertyName ?? element.name).text);
  }
}

function useModuleMember(scanner: Scanner, consumer: string, target: string, reference: ts.Node) {
  const parent = reference.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.expression === reference) {
    useSymbol(scanner, consumer, target, parent.name.text);
  } else if (ts.isQualifiedName(parent) && parent.left === reference) {
    useSymbol(scanner, consumer, target, parent.right.text);
  } else if (ts.isElementAccessExpression(parent) && parent.expression === reference) {
    const name = propertyName(parent.argumentExpression);
    if (name) useSymbol(scanner, consumer, target, name);
    else useModule(scanner, consumer, target, NAMESPACE_ESCAPE);
  } else if (
    ts.isVariableDeclaration(parent) &&
    parent.initializer === reference &&
    ts.isObjectBindingPattern(parent.name)
  ) {
    useBindingElements(scanner, consumer, target, parent.name);
  } else {
    useModule(scanner, consumer, target, NAMESPACE_ESCAPE);
  }
}

function scanImports(scanner: Scanner, consumer: string, source: ts.SourceFile) {
  for (const statement of source.statements) {
    if (
      (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) &&
      statement.moduleSpecifier &&
      ts.isStringLiteral(statement.moduleSpecifier)
    ) {
      const target = moduleFile(scanner, source, statement.moduleSpecifier.text);
      if (!target) continue;
      if (ts.isExportDeclaration(statement)) {
        useExportDeclaration(scanner, consumer, target, statement);
        continue;
      }
      const clause = statement.importClause;
      if (!clause) {
        useModule(scanner, consumer, target, MODULE_LOAD);
        continue;
      }
      if (clause.name) useSymbol(scanner, consumer, target, "default");
      const bindings = clause.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        if (!clause.name && bindings.elements.length === 0) {
          useModule(scanner, consumer, target, MODULE_LOAD);
        }
        for (const element of bindings.elements) {
          useSymbol(scanner, consumer, target, (element.propertyName ?? element.name).text);
        }
      } else if (bindings && ts.isNamespaceImport(bindings)) {
        trackModuleValue(scanner, consumer, target, bindings.name, source);
      }
    }
  }
  const visit = (node: ts.Node) => {
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      const literal = node.argument.literal;
      const target = ts.isStringLiteral(literal)
        ? moduleFile(scanner, source, literal.text)
        : undefined;
      if (target) {
        const qualifier = node.qualifier;
        const first = qualifier && (ts.isIdentifier(qualifier) ? qualifier : qualifier.left);
        if (first && ts.isIdentifier(first)) useSymbol(scanner, consumer, target, first.text);
        else useModule(scanner, consumer, target, NAMESPACE_ESCAPE);
      }
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const [argument] = node.arguments;
      const target =
        argument && ts.isStringLiteralLike(argument)
          ? moduleFile(scanner, source, argument.text)
          : undefined;
      if (!target) {
        if (
          !(argument && ts.isStringLiteralLike(argument)) &&
          consumer !== scanner.map.composition_root
        ) {
          report(scanner, "import", consumer, "<dynamic>", MODULE_LOAD);
        }
      } else {
        const holder = unwrapAwait(node);
        if (holder && ts.isVariableDeclaration(holder) && ts.isIdentifier(holder.name)) {
          trackModuleValue(scanner, consumer, target, holder.name, source);
        } else if (
          holder &&
          ts.isVariableDeclaration(holder) &&
          ts.isObjectBindingPattern(holder.name)
        ) {
          useBindingElements(scanner, consumer, target, holder.name);
        } else if (holder && ts.isPropertyAccessExpression(holder)) {
          useSymbol(scanner, consumer, target, holder.name.text);
        } else if (holder && ts.isExpressionStatement(holder)) {
          useModule(scanner, consumer, target, MODULE_LOAD);
        } else {
          useModule(scanner, consumer, target, NAMESPACE_ESCAPE);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
}

const processModules = new Set(["node:process", "process"]);

function isProcessReference(scanner: Scanner, node: ts.Expression): boolean {
  if (ts.isIdentifier(node)) {
    if (node.text === "process") {
      const symbol = scanner.checker.getSymbolAtLocation(node);
      const declaration = symbol?.declarations?.[0];
      if (!declaration || declaration.getSourceFile().isDeclarationFile) return true;
    }
    const symbol = scanner.checker.getSymbolAtLocation(node);
    const declaration = symbol?.declarations?.[0];
    if (declaration && (ts.isImportClause(declaration) || ts.isNamespaceImport(declaration))) {
      const statement = ts.isImportClause(declaration)
        ? declaration.parent
        : declaration.parent.parent;
      return (
        ts.isStringLiteral(statement.moduleSpecifier) &&
        processModules.has(statement.moduleSpecifier.text)
      );
    }
    return false;
  }
  if (ts.isPropertyAccessExpression(node)) {
    return node.name.text === "process" && node.expression.getText() === "globalThis";
  }
  return false;
}

function ambientAccess(scanner: Scanner, node: ts.Node): boolean {
  if (ts.isPropertyAccessExpression(node) && node.name.text === "env") {
    return isProcessReference(scanner, node.expression);
  }
  if (ts.isElementAccessExpression(node) && propertyName(node.argumentExpression) === "env") {
    return isProcessReference(scanner, node.expression);
  }
  if (
    ts.isVariableDeclaration(node) &&
    node.initializer &&
    ts.isObjectBindingPattern(node.name) &&
    isProcessReference(scanner, node.initializer)
  ) {
    return node.name.elements.some(
      (element) => propertyName(element.propertyName ?? element.name) === "env",
    );
  }
  if (ts.isImportSpecifier(node)) {
    const statement = node.parent.parent.parent;
    return (
      ts.isStringLiteral(statement.moduleSpecifier) &&
      processModules.has(statement.moduleSpecifier.text) &&
      (node.propertyName ?? node.name).text === "env"
    );
  }
  return false;
}

function declarationKey(scanner: Scanner, declaration: ts.Declaration): string | undefined {
  const name = ts.getNameOfDeclaration(declaration);
  if (!name || !ts.isIdentifier(name)) return undefined;
  return `${repoPath(scanner, declaration.getSourceFile().fileName)}#${name.text}`;
}

function calledDeclaration(scanner: Scanner, call: ts.CallExpression) {
  let symbol = scanner.checker.getSymbolAtLocation(call.expression);
  if (symbol && symbol.flags & ts.SymbolFlags.Alias)
    symbol = scanner.checker.getAliasedSymbol(symbol);
  const declaration = symbol?.declarations?.[0];
  return declaration && ts.isFunctionDeclaration(declaration) ? declaration : undefined;
}

function mayUseDefault(checker: ts.TypeChecker, call: ts.CallExpression, index: number): boolean {
  const argument = call.arguments[index];
  if (!argument || call.arguments.slice(0, index + 1).some(ts.isSpreadElement)) return true;
  return checker.isTypeAssignableTo(
    checker.getUndefinedType(),
    checker.getTypeAtLocation(argument),
  );
}

function findAmbient(scanner: Scanner, infrastructure: ts.SourceFile[]) {
  const readers = new Set<string>();
  const defaults = new Map<string, number>();
  const functions = infrastructure.flatMap((source) =>
    source.statements.filter(ts.isFunctionDeclaration).filter((fn) => fn.name && fn.body),
  );
  const readsAmbient = (node: ts.Node): boolean => {
    let reads = false;
    const visit = (child: ts.Node) => {
      if (reads) return;
      if (ambientAccess(scanner, child)) reads = true;
      if (ts.isIdentifier(child) && !ts.isCallExpression(child.parent)) {
        let symbol = scanner.checker.getSymbolAtLocation(child);
        if (symbol && symbol.flags & ts.SymbolFlags.Alias) {
          symbol = scanner.checker.getAliasedSymbol(symbol);
        }
        const declaration = symbol?.declarations?.[0];
        const key = declaration && declarationKey(scanner, declaration);
        if (key && readers.has(key)) reads = true;
      }
      if (ts.isCallExpression(child)) {
        const callee = calledDeclaration(scanner, child);
        const key = callee && declarationKey(scanner, callee);
        if (key && readers.has(key)) reads = true;
        const index = key ? defaults.get(key) : undefined;
        if (index !== undefined && mayUseDefault(scanner.checker, child, index)) reads = true;
      }
      ts.forEachChild(child, visit);
    };
    visit(node);
    return reads;
  };
  let changed = true;
  while (changed) {
    changed = false;
    for (const fn of functions) {
      const key = declarationKey(scanner, fn);
      if (!key || readers.has(key) || defaults.has(key)) continue;
      const index = fn.parameters.findIndex(
        (parameter) => parameter.initializer && readsAmbient(parameter.initializer),
      );
      if (index >= 0) {
        defaults.set(key, index);
        changed = true;
      } else if (fn.body && readsAmbient(fn.body)) {
        readers.add(key);
        changed = true;
      }
    }
  }
  return { readers, defaults };
}

function scanEnvironment(
  scanner: Scanner,
  consumer: string,
  source: ts.SourceFile,
  defaults: Map<string, number>,
) {
  const block = blockOfFile(scanner, consumer);
  const visit = (node: ts.Node) => {
    if (consumer !== scanner.map.config_reader && ambientAccess(scanner, node)) {
      report(scanner, "env-read", consumer, "process", "env");
    }
    if (
      block !== INFRASTRUCTURE &&
      consumer !== scanner.map.composition_root &&
      ts.isCallExpression(node)
    ) {
      const callee = calledDeclaration(scanner, node);
      const key = callee && declarationKey(scanner, callee);
      const index = key ? defaults.get(key) : undefined;
      if (key && index !== undefined && mayUseDefault(scanner.checker, node, index)) {
        const [file = "", symbol = ""] = key.split("#");
        report(scanner, "env-read", consumer, file, symbol);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
}

export function scanArchitecture(map: ArchitectureMap, root = repositoryRoot): ScanResult {
  const files = productionFiles(root);
  const program = ts.createProgram(
    files.map((file) => join(root, file)),
    {
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      noEmit: true,
      strictNullChecks: true,
      skipLibCheck: true,
      types: ["node"],
      typeRoots: [join(repositoryRoot, "node_modules/@types")],
    },
  );
  const scanner: Scanner = {
    root,
    map,
    checker: program.getTypeChecker(),
    program,
    found: new Set(),
  };
  const sources = files.map((file) => {
    const source = program.getSourceFile(join(root, file));
    if (!source) throw new Error(`${file} is not in the program`);
    return { file, source };
  });
  const ambient = findAmbient(
    scanner,
    sources
      .filter(({ file }) => blockOfFile(scanner, file) === INFRASTRUCTURE)
      .map(({ source }) => source),
  );
  for (const { file, source } of sources) {
    scanImports(scanner, file, source);
    scanEnvironment(scanner, file, source, ambient.defaults);
  }
  return {
    violations: [...scanner.found].toSorted(),
    ambientReaders: [...ambient.readers].toSorted(),
  };
}

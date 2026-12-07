import { posix } from "node:path";
import ts from "typescript";
import { describe, expect, test } from "vitest";
import {
  collectNodes,
  describeLocation,
  isProductionFile,
  parseSource,
  readRepositoryFile,
  scanSourceTree,
} from "./source-scan.js";

interface ModuleReference {
  specifier: string;
  position: number;
}

interface BoundaryRule {
  id: string;
  rule: string;
  appliesTo: (file: string) => boolean;
  violates: (file: string, source: ts.SourceFile) => number[];
  spellings: { file: string; code: string; violates: boolean }[];
}

const minimumSourceFiles = 250;
const minimumProductionFiles = 120;
const moduleLoaderCalls = new Set([
  "vi.mock",
  "vi.doMock",
  "vi.unmock",
  "vi.doUnmock",
  "vi.importActual",
  "vi.importMock",
]);
const adapterImportAllowlist = ["src/main.ts", "src/cli/", "src/runtime/"];
const linkFollowingFileCalls = new Set([
  "readFile",
  "readFileSync",
  "readTextFileIfExists",
  "appendFile",
  "appendFileSync",
  "writeFile",
  "writeFileSync",
  "openSync",
  "open",
  "createReadStream",
  "createWriteStream",
]);
const privatePackagePath = /(^|\/)node_modules\/|^@earendil-works\/[^/]+\/(dist|src)(\/|$)/;
const platformSdks = [
  { packages: /^@slack\//, adapter: "src/adapters/slack/" },
  { packages: /^(discord\.js|@discordjs\/)/, adapter: "src/adapters/discord/" },
  { packages: /^(grammy$|grammy\/|@grammyjs\/)/, adapter: "src/adapters/telegram/" },
];
const officeAgentFileReference =
  /\blogPath\b|\bOFFICE_LOG_FILENAME\b|\boffice\.memoryPath\b|\bconversationMemoryPath\b/;

const sources = scanSourceTree();
const productionFiles = sources.filter((source) => isProductionFile(source.file));
const productionDoubleAssertionBudget: Record<string, number> = {
  "src/adapters/slack/bot.ts": 1,
  "src/adapters/web/session-view/portal.ts": 1,
};

const productionParsedJsonAssertionBudget: Record<string, number> = {
  "src/adapters/github/client.ts": 1,
};

const knownFiles = new Set(sources.map((source) => source.file));

function resolveSpecifier(fromFile: string, specifier: string): string | undefined {
  if (!specifier.startsWith(".")) return undefined;
  const base = posix.join(posix.dirname(fromFile), specifier);
  const candidates = [
    base.replace(/\.js$/, ".ts"),
    base,
    `${base}.ts`,
    posix.join(base, "index.ts"),
  ];
  return candidates.find((candidate) => knownFiles.has(candidate)) ?? candidates[0];
}

function moduleReferences(source: ts.SourceFile): ModuleReference[] {
  return collectNodes(source, (node) => {
    if (!ts.isStringLiteralLike(node)) return false;
    const parent = node.parent;
    if (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) {
      return parent.moduleSpecifier === node;
    }
    if (ts.isExternalModuleReference(parent)) return true;
    if (ts.isLiteralTypeNode(parent)) return ts.isImportTypeNode(parent.parent);
    if (!ts.isCallExpression(parent) || parent.arguments[0] !== node) return false;
    return (
      parent.expression.kind === ts.SyntaxKind.ImportKeyword ||
      moduleLoaderCalls.has(parent.expression.getText())
    );
  }).map((node) => ({
    specifier: (node as ts.StringLiteralLike).text,
    position: node.getStart(),
  }));
}

function referencesResolvingTo(
  file: string,
  source: ts.SourceFile,
  target: (resolved: string) => boolean,
): number[] {
  return moduleReferences(source)
    .filter(({ specifier }) => {
      const resolved = resolveSpecifier(file, specifier);
      return resolved !== undefined && target(resolved);
    })
    .map(({ position }) => position);
}

function reExportPositions(source: ts.SourceFile): number[] {
  return source.statements
    .filter((statement) => ts.isExportDeclaration(statement) && statement.moduleSpecifier)
    .map((statement) => statement.getStart());
}

function doubleAssertionPositions(source: ts.SourceFile): number[] {
  const positions: number[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) {
      let inner = node.expression;
      while (ts.isParenthesizedExpression(inner)) inner = inner.expression;
      if (
        (ts.isAsExpression(inner) || ts.isTypeAssertionExpression(inner)) &&
        inner.type.kind === ts.SyntaxKind.UnknownKeyword
      ) {
        positions.push(node.getStart(source));
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return positions;
}

function readsParsedJson(expression: ts.Expression): boolean {
  let inner = expression;
  while (ts.isParenthesizedExpression(inner) || ts.isAwaitExpression(inner)) {
    inner = inner.expression;
  }
  if (ts.isConditionalExpression(inner)) {
    return readsParsedJson(inner.whenTrue) || readsParsedJson(inner.whenFalse);
  }
  if (!ts.isCallExpression(inner) || !ts.isPropertyAccessExpression(inner.expression)) return false;
  const callee = inner.expression;
  return (
    callee.name.text === "json" ||
    (callee.name.text === "parse" && callee.expression.getText() === "JSON")
  );
}

function parsedJsonAssertionPositions(source: ts.SourceFile): number[] {
  return collectNodes(
    source,
    (node) =>
      (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) &&
      node.type.kind !== ts.SyntaxKind.UnknownKeyword &&
      readsParsedJson(node.expression),
  ).map((node) => node.getStart(source));
}

const rules: BoundaryRule[] = [
  {
    id: "no-re-exports",
    rule: "No module may contain export … from, because the package publishes no module entry point; import the value where it is used and export it from its owner instead",
    appliesTo: () => true,
    violates: (_file, source) => reExportPositions(source),
    spellings: [
      { file: "src/office/index.ts", code: 'export { a } from "./a.js";', violates: true },
      { file: "src/office/index.ts", code: 'export type { A } from "./types.js";', violates: true },
      { file: "src/office/index.ts", code: 'export * from "./a.js";', violates: true },
      { file: "src/office/index.ts", code: 'export * as a from "./a.js";', violates: true },
      {
        file: "src/test/x.test.ts",
        code: 'export {\n  a,\n  b,\n} from "../office/index.js";',
        violates: true,
      },
      {
        file: "src/office/index.ts",
        code: 'import { a } from "./a.js";\nexport { a };',
        violates: false,
      },
      { file: "src/office/index.ts", code: "export const a = 1;", violates: false },
      {
        file: "src/office/index.ts",
        code: 'export type { A };\nimport type { A } from "./types.js";',
        violates: false,
      },
    ],
  },
  {
    id: "no-adapter-imports-outside-composition",
    rule: `Production modules outside src/adapters/ must not import from src/adapters/; pass the value in from the composition root. Allowed: ${adapterImportAllowlist.join(", ")}`,
    appliesTo: (file) =>
      isProductionFile(file) &&
      !file.startsWith("src/adapters/") &&
      !adapterImportAllowlist.some((allowed) =>
        allowed.endsWith("/") ? file.startsWith(allowed) : file === allowed,
      ),
    violates: (file, source) =>
      referencesResolvingTo(file, source, (resolved) => resolved.startsWith("src/adapters/")),
    spellings: [
      {
        file: "src/harness/x.ts",
        code: 'import { a } from "../adapters/slack/bot.js";',
        violates: true,
      },
      {
        file: "src/harness/tools/x.ts",
        code: 'import type { A } from "../../adapters/types.js";',
        violates: true,
      },
      {
        file: "src/office/x.ts",
        code: 'const m = await import("../adapters/index.js");',
        violates: true,
      },
      { file: "src/x.ts", code: 'import { a } from "./adapters/shared.js";', violates: true },
      {
        file: "src/harness/x.ts",
        code: 'import { a } from "../office/index.js";',
        violates: false,
      },
      {
        file: "src/harness/x.ts",
        code: 'const text = "../adapters/slack/bot.js";',
        violates: false,
      },
      { file: "src/harness/x.ts", code: 'import { a } from "./adapters.js";', violates: false },
    ],
  },
  {
    id: "discord-adapter-loaded-on-demand",
    rule: "Load the Discord adapter with await import() only when Discord is active; a static value import pulls discord.js into every process",
    appliesTo: (file) => isProductionFile(file) && !file.startsWith("src/adapters/discord/"),
    violates: (_file, source) =>
      source.statements
        .filter(ts.isImportDeclaration)
        .filter(
          (node) =>
            !node.importClause?.isTypeOnly &&
            ts.isStringLiteral(node.moduleSpecifier) &&
            /(^|\/)adapters\/discord\//.test(node.moduleSpecifier.text),
        )
        .map((node) => node.getStart(source)),
    spellings: [
      {
        file: "src/main.ts",
        code: 'import { DiscordMessagingBot } from "./adapters/discord/bot.js";',
        violates: true,
      },
      {
        file: "src/main.ts",
        code: 'import type { DiscordMessagingBot } from "./adapters/discord/bot.js";',
        violates: false,
      },
      {
        file: "src/main.ts",
        code: 'const { DiscordMessagingBot } = await import("./adapters/discord/bot.js");',
        violates: false,
      },
      {
        file: "src/adapters/discord/bot.ts",
        code: 'import { a } from "./components.js";',
        violates: false,
      },
    ],
  },
  {
    id: "github-adapter-runs-no-host-processes",
    rule: "The GitHub adapter never starts a host process such as git; the agent runs git inside its sandbox (ADR 0016)",
    appliesTo: (file) => isProductionFile(file) && file.startsWith("src/adapters/github/"),
    violates: (_file, source) =>
      source.statements
        .filter(ts.isImportDeclaration)
        .filter(
          (node) =>
            ts.isStringLiteral(node.moduleSpecifier) &&
            /^(node:)?child_process$/.test(node.moduleSpecifier.text),
        )
        .map((node) => node.getStart(source)),
    spellings: [
      {
        file: "src/adapters/github/repo.ts",
        code: 'import { execFile } from "node:child_process";',
        violates: true,
      },
      {
        file: "src/adapters/github/repo.ts",
        code: 'import { spawn } from "child_process";',
        violates: true,
      },
      {
        file: "src/sandbox/host.ts",
        code: 'import { spawn } from "node:child_process";',
        violates: false,
      },
    ],
  },
  {
    id: "office-files-open-without-following-links",
    rule: "The agent can replace the conversation log and MEMORY.md with a link; read and append them with readTextFileNoFollowIfExists and appendFileNoFollow (ADR 0016)",
    appliesTo: (file) => isProductionFile(file) && file !== "src/file-guards.ts",
    violates: (_file, source) =>
      collectNodes(source, ts.isCallExpression)
        .filter(ts.isCallExpression)
        .filter((call) => {
          const callee = call.expression.getText(source).split(".").pop() ?? "";
          return (
            linkFollowingFileCalls.has(callee) &&
            call.arguments.some((arg) => officeAgentFileReference.test(arg.getText(source)))
          );
        })
        .map((call) => call.getStart(source)),
    spellings: [
      {
        file: "src/adapters/x.ts",
        code: "appendFileSync(office.logPath, line);",
        violates: true,
      },
      {
        file: "src/adapters/x.ts",
        code: "readTextFileIfExists(join(dir, OFFICE_LOG_FILENAME));",
        violates: true,
      },
      {
        file: "src/harness/x.ts",
        code: 'await fs.readFile(office.memoryPath, "utf-8");',
        violates: true,
      },
      {
        file: "src/adapters/x.ts",
        code: "appendFileNoFollow(office.logPath, line);",
        violates: false,
      },
      {
        file: "src/adapters/x.ts",
        code: "readTextFileNoFollowIfExists(join(dir, OFFICE_LOG_FILENAME));",
        violates: false,
      },
      {
        file: "src/harness/x.ts",
        code: "atomicWritePrivateFile(office.memoryPath, content);",
        violates: false,
      },
    ],
  },
  {
    id: "no-pi-private-imports",
    rule: "Import Pi through the entry points its packages export; a dist or node_modules path is private and moves on a Pi upgrade. Where Pi lacks a public hook, keep a small local exception outside the import and remove it once upstream exposes the capability",
    appliesTo: () => true,
    violates: (_file, source) =>
      moduleReferences(source)
        .filter(({ specifier }) => privatePackagePath.test(specifier))
        .map(({ position }) => position),
    spellings: [
      {
        file: "src/harness/x.ts",
        code: 'import { a } from "@earendil-works/pi-durable/dist/harness/run.js";',
        violates: true,
      },
      {
        file: "src/sessions/x.ts",
        code: 'import type { A } from "@earendil-works/pi-ai/dist/types.js";',
        violates: true,
      },
      {
        file: "src/harness/x.ts",
        code: 'const m = await import("../../node_modules/@earendil-works/pi-env/dist/index.js");',
        violates: true,
      },
      {
        file: "src/test/x.test.ts",
        code: 'vi.mock("@earendil-works/pi-mcp/dist/client.js");',
        violates: true,
      },
      {
        file: "src/harness/x.ts",
        code: 'import { a } from "@earendil-works/pi-durable/storage/sqlite/node";',
        violates: false,
      },
      {
        file: "src/harness/x.ts",
        code: 'import { a } from "@earendil-works/pi-ai";',
        violates: false,
      },
      {
        file: "src/harness/x.ts",
        code: 'const text = "@earendil-works/pi-ai/dist/types.js";',
        violates: false,
      },
    ],
  },
  {
    id: "telemetry-sdks-stay-in-observability",
    rule: "Only src/observability/ imports the Sentry and OpenTelemetry SDKs; other modules call its facade in index.ts, so one module owns what leaves the process and a backend can change without touching callers",
    appliesTo: (file) => isProductionFile(file) && !file.startsWith("src/observability/"),
    violates: (_file, source) =>
      moduleReferences(source)
        .filter(({ specifier }) => /^@(sentry|opentelemetry)\//.test(specifier))
        .map(({ position }) => position),
    spellings: [
      {
        file: "src/harness/x.ts",
        code: 'import * as Sentry from "@sentry/node";',
        violates: true,
      },
      {
        file: "src/runtime/x.ts",
        code: 'import { trace } from "@opentelemetry/api";',
        violates: true,
      },
      {
        file: "src/adapters/slack/x.ts",
        code: 'import type { Span } from "@opentelemetry/api";',
        violates: true,
      },
      {
        file: "src/observability/tracing.ts",
        code: 'import { trace } from "@opentelemetry/api";',
        violates: false,
      },
      {
        file: "src/harness/x.ts",
        code: 'import { recordJevOutcome } from "../observability/index.js";',
        violates: false,
      },
    ],
  },
  {
    id: "instrument-loads-first",
    rule: "src/main.ts imports ./observability/instrument.js before anything else, so the providers exist before any module takes a tracer or meter",
    appliesTo: (file) => file === "src/main.ts",
    violates: (_file, source) => {
      const first = source.statements.find(ts.isImportDeclaration);
      if (!first) return [0];
      const specifier = ts.isStringLiteral(first.moduleSpecifier) ? first.moduleSpecifier.text : "";
      return specifier === "./observability/instrument.js" && !first.importClause
        ? []
        : [first.getStart(source)];
    },
    spellings: [
      {
        file: "src/main.ts",
        code: 'import { join } from "node:path";\nimport "./observability/instrument.js";',
        violates: true,
      },
      { file: "src/main.ts", code: "const started = Date.now();", violates: true },
      {
        file: "src/main.ts",
        code: 'import "./observability/instrument.js";\nimport { join } from "node:path";',
        violates: false,
      },
      {
        file: "src/cli/boot.ts",
        code: 'import { join } from "node:path";',
        violates: false,
      },
    ],
  },
  {
    id: "platform-sdk-stays-in-its-adapter",
    rule: "A platform SDK is imported only inside that platform's adapter directory; the harness, runtime, and other adapters receive platform-neutral messages, responders, and tool packs, so platform objects and credentials never reach them",
    appliesTo: isProductionFile,
    violates: (file, source) =>
      moduleReferences(source)
        .filter(({ specifier }) =>
          platformSdks.some(
            ({ packages, adapter }) => packages.test(specifier) && !file.startsWith(adapter),
          ),
        )
        .map(({ position }) => position),
    spellings: [
      {
        file: "src/harness/x.ts",
        code: 'import type { WebClient } from "@slack/web-api";',
        violates: true,
      },
      {
        file: "src/runtime/x.ts",
        code: 'import { Client } from "discord.js";',
        violates: true,
      },
      {
        file: "src/adapters/slack/x.ts",
        code: 'import { Bot } from "grammy";',
        violates: true,
      },
      {
        file: "src/main.ts",
        code: 'const { SocketModeClient } = await import("@slack/socket-mode");',
        violates: true,
      },
      {
        file: "src/adapters/slack/bot.ts",
        code: 'import { WebClient } from "@slack/web-api";',
        violates: false,
      },
      {
        file: "src/adapters/telegram/bot.ts",
        code: 'import { Bot } from "grammy";',
        violates: false,
      },
      {
        file: "src/harness/x.ts",
        code: 'import type { MessagingBot } from "../types.js";',
        violates: false,
      },
    ],
  },
  {
    id: "events-imports-nothing-from-sandbox",
    rule: "src/events/ takes its container operations as a port (JobContainers) from the composition root and imports nothing from src/sandbox/, so the scheduler and job watcher run without a container engine",
    appliesTo: (file) => isProductionFile(file) && file.startsWith("src/events/"),
    violates: (file, source) =>
      referencesResolvingTo(file, source, (resolved) => resolved.startsWith("src/sandbox/")),
    spellings: [
      {
        file: "src/events/jobs.ts",
        code: 'import { exec } from "../sandbox/provisioner.js";',
        violates: true,
      },
      {
        file: "src/events/jobs.ts",
        code: 'import type { Provisioner } from "../sandbox/provisioner.js";',
        violates: true,
      },
      {
        file: "src/events/jobs.ts",
        code: 'import type { Office } from "../office/types.js";',
        violates: false,
      },
      {
        file: "src/harness/x.ts",
        code: 'import { exec } from "../sandbox/provisioner.js";',
        violates: false,
      },
    ],
  },
  {
    id: "no-double-assertion-in-tests",
    rule: "Tests must not bypass the type checker with a double assertion through unknown; build typed fakes, narrow the production parameter type, or inject the dependency through the class options",
    appliesTo: (file) => file.startsWith("src/test/"),
    violates: (_file, source) => doubleAssertionPositions(source),
    spellings: [
      { file: "src/test/x.test.ts", code: "const a = b as unknown as A;", violates: true },
      { file: "src/test/x.test.ts", code: "const a = (b as unknown) as A;", violates: true },
      { file: "src/test/x.test.ts", code: "const a = <A>(<unknown>b);", violates: true },
      {
        file: "src/test/x.test.ts",
        code: "const a = (\n  b as unknown\n) as A;",
        violates: true,
      },
      { file: "src/test/x.test.ts", code: "const a = b as A;", violates: false },
      { file: "src/test/x.test.ts", code: "const a = b as unknown;", violates: false },
      { file: "src/test/x.test.ts", code: 'const a = "as unknown as A";', violates: false },
      { file: "src/runtime/x.ts", code: "const a = b as unknown as A;", violates: false },
    ],
  },
];

function spellingViolates(rule: BoundaryRule, file: string, code: string): boolean {
  return rule.appliesTo(file) && rule.violates(file, parseSource(file, code)).length > 0;
}

describe("boundary guard patterns", () => {
  test("exported functions name their options so callers share the contract instead of copying its shape", () => {
    const anonymous = productionFiles.flatMap(({ ast }) =>
      ast.statements.flatMap((node) => {
        if (
          !ts.isFunctionDeclaration(node) ||
          !node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
        )
          return [];
        return node.parameters
          .filter(
            (parameter) =>
              ts.isIdentifier(parameter.name) &&
              /^(options|opts)$/.test(parameter.name.text) &&
              parameter.type &&
              ts.isTypeLiteralNode(parameter.type),
          )
          .map((parameter) => describeLocation(ast, parameter.getStart()));
      }),
    );
    expect(anonymous).toEqual([]);
  });

  test("two production consumers share a type through its module's types.ts, not an implementation file", () => {
    const consumers = new Map<string, Set<string>>();
    for (const { file, ast } of productionFiles) {
      for (const statement of ast.statements) {
        if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier))
          continue;
        const bindings = statement.importClause?.namedBindings;
        if (!bindings || !ts.isNamedImports(bindings)) continue;
        const owner = resolveSpecifier(file, statement.moduleSpecifier.text);
        if (!owner || owner.endsWith("/types.ts")) continue;
        for (const binding of bindings.elements) {
          const key = `${owner}:${(binding.propertyName ?? binding.name).text}`;
          const files = consumers.get(key) ?? new Set<string>();
          files.add(file);
          consumers.set(key, files);
        }
      }
    }
    const misplaced: string[] = [];
    for (const { file, ast } of productionFiles) {
      for (const statement of ast.statements) {
        if (!ts.isTypeAliasDeclaration(statement) && !ts.isInterfaceDeclaration(statement))
          continue;
        if (!statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword))
          continue;
        const key = `${file}:${statement.name.text}`;
        if ((consumers.get(key)?.size ?? 0) >= 2) misplaced.push(key);
      }
    }
    expect(misplaced).toEqual([]);
  });

  test("package.json publishes the CLI and no module entry point", () => {
    const manifest: unknown = JSON.parse(readRepositoryFile("package.json"));
    expect(manifest).toHaveProperty("bin", { mikan: "dist/main.js" });
    expect(manifest).toHaveProperty("exports", { "./package.json": "./package.json" });
    expect(manifest).not.toHaveProperty("main");
    expect(manifest).not.toHaveProperty("types");
  });

  test("every allowlisted file still exists", () => {
    const missing = adapterImportAllowlist
      .filter((allowed) => !allowed.endsWith("/"))
      .filter((file) => !knownFiles.has(file));
    expect(missing).toEqual([]);
  });

  test("each rule flags every violating spelling and no conforming one", () => {
    const wrong = rules.flatMap((rule) =>
      rule.spellings
        .filter(({ file, code, violates }) => spellingViolates(rule, file, code) !== violates)
        .map(
          ({ file, code, violates }) =>
            `${rule.id} ${violates ? "misses" : "wrongly flags"} (${file}):\n${code}`,
        ),
    );
    expect(wrong.join("\n\n")).toBe("");
  });

  test("each rule has violating and conforming spellings", () => {
    const thin = rules.filter(
      (rule) =>
        !rule.spellings.some((spelling) => spelling.violates) ||
        !rule.spellings.some((spelling) => !spelling.violates),
    );
    expect(thin.map((rule) => rule.id)).toEqual([]);
  });
});

describe("production double-assertion ratchet", () => {
  test("recognizes nested assertions, not strings or single assertions", () => {
    expect(
      doubleAssertionPositions(parseSource("x.ts", "const x = (value as unknown) as X;")),
    ).toHaveLength(1);
    expect(
      doubleAssertionPositions(parseSource("x.ts", 'const x = "as unknown as X";')),
    ).toHaveLength(0);
    expect(doubleAssertionPositions(parseSource("x.ts", "const x = value as X;"))).toHaveLength(0);
  });

  test("allows existing production assertions only within their per-file budgets", () => {
    const offenders = productionFiles.flatMap(({ file, ast }) =>
      doubleAssertionPositions(ast)
        .slice(productionDoubleAssertionBudget[file] ?? 0)
        .map((position) => describeLocation(ast, position)),
    );
    expect(
      offenders,
      "A double assertion through unknown bypasses the type checker: narrow the value, validate it, or add a typed seam instead of raising productionDoubleAssertionBudget.",
    ).toEqual([]);
  });

  test("lowers each per-file budget as soon as its assertions are removed", () => {
    const counts = Object.fromEntries(
      productionFiles
        .map(({ file, ast }) => [file, doubleAssertionPositions(ast).length] as const)
        .filter(([, count]) => count > 0),
    );
    expect(counts).toEqual(productionDoubleAssertionBudget);
  });
});

describe("production parsed-JSON assertion ratchet", () => {
  test("recognizes assertions on parsed JSON, not validated or unknown results", () => {
    const count = (code: string) =>
      parsedJsonAssertionPositions(parseSource("x.ts", `async function f() { ${code} }`)).length;
    expect(count("const x = JSON.parse(raw) as X;")).toBe(1);
    expect(count("const x = (await response.json()) as X;")).toBe(1);
    expect(count("const x = (await (flag ? r.text() : r.json())) as X;")).toBe(1);
    expect(count("const x = JSON.parse(raw) as unknown;")).toBe(0);
    expect(count("const x = parseJsonSchemaValue(raw, Schema, message);")).toBe(0);
    expect(count("const x = value as X;")).toBe(0);
  });

  test("allows existing assertions only within their per-file budgets", () => {
    const offenders = productionFiles.flatMap(({ file, ast }) =>
      parsedJsonAssertionPositions(ast)
        .slice(productionParsedJsonAssertionBudget[file] ?? 0)
        .map((position) => describeLocation(ast, position)),
    );
    expect(
      offenders,
      "Validate parsed JSON with parseJsonSchemaValue or a type guard instead of asserting its type.",
    ).toEqual([]);
  });

  test("lowers each per-file budget as soon as its assertions are removed", () => {
    const counts = Object.fromEntries(
      productionFiles
        .map(({ file, ast }) => [file, parsedJsonAssertionPositions(ast).length] as const)
        .filter(([, count]) => count > 0),
    );
    expect(counts).toEqual(productionParsedJsonAssertionBudget);
  });
});

describe("boundary source guards", () => {
  test("scans the whole source tree", () => {
    expect(sources.length).toBeGreaterThanOrEqual(minimumSourceFiles);
    expect(productionFiles.length).toBeGreaterThanOrEqual(minimumProductionFiles);
  });

  test.each(rules.map((rule) => [rule.id, rule] as const))("%s", (_id, rule) => {
    const offenders = sources
      .filter((source) => rule.appliesTo(source.file))
      .flatMap((source) =>
        rule
          .violates(source.file, source.ast)
          .map((position) => describeLocation(source.ast, position)),
      );
    const report =
      offenders.length === 0
        ? ""
        : `${rule.id}: ${rule.rule}.\n${offenders.map((line) => `  ${line}`).join("\n")}`;
    expect(report).toBe("");
  });
});

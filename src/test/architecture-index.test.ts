import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "smol-toml";
import { describe, expect, test } from "vitest";
import { isRecord } from "../unknown-values.js";
import { missingTarget, repositoryRoot } from "./doc-targets.js";

type RecordKind = "modules" | "seams" | "resources" | "flows" | "invariants" | "deviations";

type Field =
  | { type: "text" }
  | { type: "enum"; values: readonly string[] }
  | { type: "reference"; targets: readonly RecordKind[] }
  | { type: "references"; targets: readonly RecordKind[]; minimum: number; ordered?: boolean }
  | { type: "sources" }
  | { type: "document"; optional?: boolean; markdownOnly?: boolean };

const idPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const header = { schema_version: "1.1", system: "mikan", docs: "CONTEXT.md" };
const testFile = /^src\/test\/[^/#]+\.test\.ts$/;
const anyRecord = ["modules", "seams", "resources"] as const;
const document: Field = { type: "document" };
const decisionRecord: Field = { type: "document", optional: true, markdownOnly: true };

const schema: Record<RecordKind, Record<string, Field>> = {
  modules: {
    name: { type: "text" },
    kind: {
      type: "enum",
      values: [
        "entrypoint",
        "orchestrator",
        "core",
        "authority",
        "policy",
        "registry",
        "adapter",
        "infrastructure",
        "extension-host",
      ],
    },
    docs: document,
    sources: { type: "sources" },
  },
  seams: {
    owner: { type: "reference", targets: ["modules"] },
    consumers: { type: "references", targets: ["modules"], minimum: 1 },
    interface: { type: "text" },
    docs: document,
  },
  resources: {
    authority: { type: "reference", targets: ["modules"] },
    scope: {
      type: "enum",
      values: [
        "deployment",
        "workspace",
        "conversation",
        "session",
        "office-and-session",
        "conversation-runtime",
        "credential-key",
        "conversation-extension",
        "deployment-and-conversation",
      ],
    },
    classification: {
      type: "enum",
      values: [
        "shared-workspace-data",
        "conversation-data",
        "host-private",
        "host-authoritative",
        "credential",
        "authorized-view",
        "ephemeral",
        "agent-writable-scheduling",
        "trusted-host-code",
      ],
    },
    docs: document,
  },
  flows: {
    path: { type: "references", targets: ["modules"], minimum: 2, ordered: true },
    docs: document,
  },
  invariants: {
    owners: { type: "references", targets: ["modules"], minimum: 1 },
    applies_to: { type: "references", targets: anyRecord, minimum: 1 },
    docs: document,
    adr: decisionRecord,
  },
  deviations: {
    status: { type: "enum", values: ["open", "accepted", "resolved"] },
    affects: { type: "references", targets: anyRecord, minimum: 1 },
    docs: document,
    adr: decisionRecord,
  },
};

const kinds = Object.keys(schema) as RecordKind[];

function isText(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function isTextArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isText);
}

function pathProblem(path: string): string | undefined {
  if (/^[a-z]+:/i.test(path) || path.startsWith("/") || path.split("/").includes("..")) {
    return "must be a repository-relative path";
  }
  return undefined;
}

function documentProblem(reference: string, markdownOnly: boolean): string | undefined {
  const [target = "", fragment] = reference.split("#");
  if (!markdownOnly && testFile.test(reference)) return missingTarget(reference, undefined);
  if (!target.endsWith(".md")) {
    return markdownOnly ? "must name a Markdown file" : "must name a Markdown file or a test file";
  }
  return pathProblem(target) ?? missingTarget(target, fragment);
}

function fieldProblem(
  field: Field,
  value: unknown,
  ids: Record<RecordKind, Set<string>>,
): string | undefined {
  switch (field.type) {
    case "text":
      return isText(value) ? undefined : "must be a non-empty string";
    case "enum":
      return typeof value === "string" && field.values.includes(value)
        ? undefined
        : `must be one of ${field.values.join(", ")}`;
    case "reference":
      return isText(value) && field.targets.some((kind) => ids[kind].has(value))
        ? undefined
        : `must name an existing ${field.targets.join(" or ")} ID`;
    case "references": {
      if (!isTextArray(value)) return "must be an array of non-empty strings";
      if (value.length < field.minimum) return `needs at least ${field.minimum} entries`;
      const dangling = value.find((id) => !field.targets.some((kind) => ids[kind].has(id)));
      if (dangling) return `names ${dangling}, which is no ${field.targets.join(" or ")} ID`;
      if (field.ordered) {
        return value.some((id, index) => id === value[index - 1])
          ? "repeats a module in adjacent steps"
          : undefined;
      }
      return new Set(value).size === value.length ? undefined : "lists an entry twice";
    }
    case "sources": {
      if (!isTextArray(value) || value.length === 0) return "must be a non-empty array of paths";
      if (new Set(value).size !== value.length) return "lists an entry twice";
      const broken = value.find(
        (path) => pathProblem(path) ?? missingTarget(path.replace(/\/$/, ""), undefined),
      );
      return broken ? `names ${broken}, which does not exist in the repository` : undefined;
    }
    case "document":
      return isText(value)
        ? documentProblem(value, field.markdownOnly === true)
        : "must be a non-empty string";
    default:
      return field satisfies never;
  }
}

function recordProblems(
  kind: RecordKind,
  record: unknown,
  ids: Record<RecordKind, Set<string>>,
): string[] {
  if (!isRecord(record)) return [`${kind}: a record is not a table`];
  const name = `${kind}.${typeof record.id === "string" ? record.id : "?"}`;
  const fields = schema[kind];
  const problems = Object.keys(record)
    .filter((key) => key !== "id" && !(key in fields))
    .map((key) => `${name}.${key}: unknown field`);
  if (typeof record.id !== "string" || !idPattern.test(record.id)) {
    problems.push(`${name}.id: must match ${idPattern.source}`);
  }
  for (const [key, field] of Object.entries(fields)) {
    if (!(key in record)) {
      if (!(field.type === "document" && field.optional)) problems.push(`${name}.${key}: missing`);
      continue;
    }
    const problem = fieldProblem(field, record[key], ids);
    if (problem) problems.push(`${name}.${key}: ${problem}`);
  }
  if (kind === "seams" && isTextArray(record.consumers) && isText(record.owner)) {
    if (record.consumers.includes(record.owner)) {
      problems.push(`${name}.consumers: lists its own owner`);
    }
  }
  return problems;
}

function indexProblems(text: string): string[] {
  let index: unknown;
  try {
    index = parse(text);
  } catch (error) {
    return [`invalid TOML: ${String(error).split("\n")[0]}`];
  }
  if (!isRecord(index)) return ["invalid TOML: no top-level table"];
  const tables: Record<string, unknown> = index;
  const problems = Object.keys(tables)
    .filter((key) => !(key in header) && !(key in schema))
    .map((key) => `${key}: unknown top-level key`);
  for (const [key, expected] of Object.entries(header)) {
    if (tables[key] !== expected) problems.push(`${key}: must be "${expected}"`);
  }
  const records = (kind: RecordKind): unknown[] => {
    const value = tables[kind];
    return Array.isArray(value) ? value : [];
  };
  const ids = Object.fromEntries(
    kinds.map((kind) => [
      kind,
      new Set(
        records(kind).flatMap((record) =>
          isRecord(record) && isText(record.id) ? [record.id] : [],
        ),
      ),
    ]),
  ) as Record<RecordKind, Set<string>>;
  for (const kind of kinds) {
    if (records(kind).length === 0) problems.push(`${kind}: must be a non-empty array of tables`);
    if (ids[kind].size !== records(kind).length) problems.push(`${kind}: duplicate or missing IDs`);
    problems.push(...records(kind).flatMap((record) => recordProblems(kind, record, ids)));
  }
  return problems;
}

const valid = `schema_version = "1.1"
system = "mikan"
docs = "CONTEXT.md"

[[modules]]
id = "office"
name = "Conversation office"
kind = "authority"
docs = "src/office/README.md"
sources = ["src/office/"]

[[modules]]
id = "sessions"
name = "Sessions"
kind = "core"
docs = "src/sessions/README.md"
sources = ["src/sessions/"]

[[seams]]
id = "office-resolution"
owner = "office"
consumers = ["sessions"]
interface = "OfficeAddress and Office"
docs = "src/office/README.md"

[[resources]]
id = "office-registry"
authority = "office"
scope = "deployment"
classification = "host-authoritative"
docs = "src/office/README.md"

[[flows]]
id = "run"
path = ["office", "sessions", "office"]
docs = "src/runtime/README.md#contracts"

[[invariants]]
id = "identity"
owners = ["office"]
applies_to = ["office", "office-resolution", "office-registry"]
docs = "src/test/office-layout.test.ts"
adr = "docs/adr/0005-office-address-identity.md"

[[deviations]]
id = "naming"
status = "open"
affects = ["office"]
docs = "docs/adr/0005-office-address-identity.md"
`;

const violations: [rule: string, from: string, to: string, problem: RegExp][] = [
  ["invalid TOML", 'system = "mikan"', 'system = "mikan', /^invalid TOML/],
  ["unknown schema version", 'schema_version = "1.1"', 'schema_version = "2.0"', /schema_version/],
  ["unknown top-level key", 'system = "mikan"', 'system = "mikan"\nowner = "x"', /owner: unknown/],
  ["missing field", 'name = "Sessions"\n', "", /modules\.sessions\.name: missing/],
  ["unknown field", 'kind = "core"', 'kind = "core"\ntier = "1"', /sessions\.tier: unknown field/],
  ["wrong scalar type", 'name = "Sessions"', "name = 7", /sessions\.name: must be a non-empty/],
  ["wrong array type", 'sources = ["src/sessions/"]', 'sources = "src/sessions/"', /sources/],
  ["empty string", 'name = "Sessions"', 'name = " "', /sessions\.name/],
  ["empty array", 'consumers = ["sessions"]', "consumers = []", /consumers: needs at least 1/],
  ["empty record kind", /\[\[deviations\]\][^]*$/.source, "", /deviations: must be a non-empty/],
  ["invalid ID", 'id = "sessions"', 'id = "Sessions"', /id: must match/],
  ["duplicate ID", 'id = "sessions"', 'id = "office"', /modules: duplicate/],
  ["invalid enum", 'kind = "core"', 'kind = "library"', /kind: must be one of/],
  ["dangling reference", 'owner = "office"', 'owner = "vault"', /owner: must name an existing/],
  ["wrong-kind reference", 'affects = ["office"]', 'affects = ["run"]', /affects: names run/],
  ["duplicate set entry", 'owners = ["office"]', 'owners = ["office", "office"]', /owners: lists/],
  ["missing source path", '"src/sessions/"', '"src/no-such-module/"', /sources: names/],
  ["path leaving the repository", '"src/sessions/"', '"../mikan/src/"', /sources: names/],
  ["missing document", "src/sessions/README.md", "src/sessions/NONE.md", /docs: missing file/],
  [
    "non-Markdown document",
    "src/sessions/README.md",
    "src/sessions/index.ts",
    /docs: must name a Markdown file or a test file/,
  ],
  [
    "unresolved fragment",
    "README.md#contracts",
    "README.md#no-such-anchor",
    /docs: missing anchor/,
  ],
  ["missing test file", "office-layout.test.ts", "no-such.test.ts", /docs: missing file/],
  [
    "test file as an ADR",
    "docs/adr/0005-office-address-identity.md",
    "src/test/office-layout.test.ts",
    /adr: must name a Markdown file/,
  ],
  [
    "test file with a fragment",
    "office-layout.test.ts",
    "office-layout.test.ts#case",
    /docs: must name/,
  ],
  [
    "flow shorter than two modules",
    '["office", "sessions", "office"]',
    '["office"]',
    /path: needs/,
  ],
  ["adjacent duplicate in a flow", '"sessions", "office"]', '"office"]', /path: repeats/],
  ["seam owner among its consumers", '["sessions"]', '["sessions", "office"]', /own owner/],
];

function seeded(from: string, to: string): string {
  const changed = from.startsWith("\\[")
    ? valid.replace(new RegExp(from), to)
    : valid.replace(from, to);
  if (changed === valid) throw new Error(`Seed did not apply: ${from}`);
  return changed;
}

describe("architecture index conformance rules", () => {
  test("accepts a conforming index", () => {
    expect(indexProblems(valid)).toEqual([]);
  });

  test.each(violations)("rejects %s", (_rule, from, to, problem) => {
    expect(indexProblems(seeded(from, to)).join("\n")).toMatch(problem);
  });
});

describe("architecture.toml", () => {
  test("conforms: fields, enums, IDs, typed references, paths, and anchors", () => {
    const problems = indexProblems(readFileSync(join(repositoryRoot, "architecture.toml"), "utf8"));
    expect(problems).toEqual([]);
  });
});

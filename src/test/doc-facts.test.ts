import MarkdownIt from "markdown-it";
import { expect, test } from "vitest";
import { COMMAND_MANIFEST } from "../adapters/commands/manifest.js";
import { mapMarkdownTables } from "../adapters/markdown-tables.js";
import { isRecord } from "../unknown-values.js";
import { readRepositoryFile } from "./source-scan.js";

const siteGuides = ["", "/ja", "/zh-cn", "/zh-tw"].map((locale) => `src/content/docs${locale}`);

function commandRow(forms: string[]): string {
  return forms.toSorted().join(" / ");
}

const manifestRows = COMMAND_MANIFEST.map((entry) =>
  commandRow([
    ...(entry.bare || entry.magicWord ? [entry.name] : []),
    ...(entry.discord || entry.telegramMenu || entry.telegramCommand ? [`/${entry.name}`] : []),
    ...(entry.slackCommand ? [entry.slackCommand] : []),
  ]),
)
  .filter(Boolean)
  .toSorted();

test.each(siteGuides.map((dir) => `${dir}/commands.mdx`))(
  "%s lists the manifest's command forms in the quick reference",
  (file) => {
    const [reference] = mapMarkdownTables(readRepositoryFile(file), (cell) => cell.children ?? []);
    if (!reference) throw new Error("Expected the command quick reference as the first table");
    const rows = reference.rows.map(([cell = []]) =>
      commandRow(
        cell.flatMap(({ type, content }) => {
          if (type === "text" && content.trim() === "/") return [];
          if (type !== "code_inline") throw new Error(`Expected inline command syntax: ${content}`);
          return content.split(/\s+/, 1);
        }),
      ),
    );
    expect(rows.toSorted()).toEqual(manifestRows);
  },
);

const markdown = new MarkdownIt({ html: true });
const setupGuides = [
  "README.md",
  "CONTRIBUTING.md",
  ...siteGuides.flatMap((dir) =>
    ["development.md", "deployment.mdx", "quickstart.mdx"].map((page) => `${dir}/${page}`),
  ),
];

test.each(setupGuides)("%s states the Node.js requirement from package.json once", (file) => {
  const manifest: unknown = JSON.parse(readRepositoryFile("package.json"));
  const engines = isRecord(manifest) ? manifest.engines : undefined;
  if (!isRecord(engines) || typeof engines.node !== "string" || !engines.node.trim()) {
    throw new Error("Expected a Node.js range in package.json engines.node");
  }
  const requirements = markdown
    .parse(readRepositoryFile(file), {})
    .flatMap((token) => token.children ?? [])
    .filter(({ type, content }) => type === "code_inline" && content.startsWith("Node.js "))
    .map(({ content }) => content);
  expect(requirements, "Use one inline code span for the Node.js requirement").toEqual([
    `Node.js ${engines.node}`,
  ]);
});

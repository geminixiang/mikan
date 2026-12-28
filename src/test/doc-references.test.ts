import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseDocument } from "yaml";
import MarkdownIt from "markdown-it";
import { describe, expect, test } from "vitest";
import { missingTarget, repositoryRoot } from "./doc-targets.js";

const rootGuides = ["AGENTS.md", "CONTRIBUTING.md"];
const repositoryPathPrefixes = [
  "src/",
  "docs/",
  "e2e/",
  "scripts/",
  "deploy/",
  ".config/",
  ".github/",
  ".pi/",
];
const instructionRoots = [".pi/skills", "docs/testing"];
const instructionFiles = ["docs/office-policy.md"];

const siteDocsDir = "src/content/docs";

function markdownFiles(directory: string): string[] {
  return readdirSync(join(repositoryRoot, directory), { withFileTypes: true }).flatMap((entry) => {
    const path = `${directory}/${entry.name}`;
    if (entry.isDirectory()) return markdownFiles(path);
    return /\.mdx?$/.test(entry.name) ? [path] : [];
  });
}

function moduleReadmes(directory = "src"): string[] {
  return readdirSync(join(repositoryRoot, directory), { withFileTypes: true }).flatMap((entry) => {
    const path = `${directory}/${entry.name}`;
    if (entry.isDirectory()) return path === "src/content" ? [] : moduleReadmes(path);
    return entry.name === "README.md" ? [path] : [];
  });
}

function brokenPathMentions(
  file: string,
  text: string,
  prefixes: readonly string[] = repositoryPathPrefixes,
): string[] {
  return [...text.matchAll(/`([^`\s]+)`/g)]
    .map(([, mention = ""]) => mention)
    .filter(
      (mention) =>
        prefixes.some((prefix) => mention.startsWith(prefix)) && !/[<>*{}]/.test(mention),
    )
    .flatMap((mention) => {
      const [path = "", fragment] = mention.split("#");
      const problem = missingTarget(path.replace(/\/$/, ""), fragment);
      return problem ? [`${file}: ${mention} (${problem})`] : [];
    });
}

const markdown = new MarkdownIt();

function links(text: string): string[] {
  return markdown.parse(text, {}).flatMap((token) =>
    (token.children ?? []).flatMap((child) => {
      const url = child.attrGet(child.type === "image" ? "src" : "href");
      return url ? [url] : [];
    }),
  );
}

function brokenLinks(file: string, text: string, site = false): string[] {
  const base = new URL(file, "https://repo.invalid/");
  return links(text).flatMap((shown) => {
    const url = new URL(shown, base);
    const main =
      url.origin === "https://github.com" &&
      /^\/geminixiang\/mikan\/(?:blob|tree)\/main\/(.+)$/.exec(url.pathname);
    if (!main && (site || url.origin !== base.origin)) return [];
    const path = decodeURIComponent((main && main[1]) || url.pathname.slice(1));
    const problem = missingTarget(path, decodeURIComponent(url.hash.slice(1)));
    return problem ? [`${file}: ${shown} (${problem})`] : [];
  });
}

function brokenReferences(file: string, text: string): string[] {
  return [...brokenLinks(file, text), ...brokenPathMentions(file, text)];
}

describe("documentation references", () => {
  test("recognizes stale paths, links, and anchors but not placeholders", () => {
    expect(
      brokenLinks(
        "guide.mdx",
        "[source](https://github.com/geminixiang/mikan/blob/main/src/no-such-module.ts)",
        true,
      ),
    ).toHaveLength(1);
    expect(
      brokenLinks(
        "guide.mdx",
        "[archive](https://github.com/geminixiang/mikan/blob/abc123/old.md)",
        true,
      ),
    ).toEqual([]);
    expect(brokenReferences("AGENTS.md", "[here](#missing)")).toHaveLength(1);
    expect(brokenReferences("AGENTS.md", "[ref][id]\n\n[id]: docs/missing.md")).toHaveLength(1);
    expect(brokenReferences("AGENTS.md", "`[example](missing.md)`")).toEqual([]);
    expect(brokenReferences("AGENTS.md", "see `src/no-such-module/`")).toHaveLength(1);
    expect(brokenReferences("AGENTS.md", "see [x](docs/no-such.md)")).toHaveLength(1);
    expect(brokenReferences("AGENTS.md", "see [x](CONTRIBUTING.md#no-such-anchor)")).toHaveLength(
      1,
    );
    expect(
      brokenReferences("AGENTS.md", "see `src/test/<name>.test.ts` and `src/*/README.md`"),
    ).toEqual([]);
    expect(
      brokenReferences("AGENTS.md", "see [x](https://example.com) and `package.json`"),
    ).toEqual([]);
  });

  test("agent guides and module READMEs point at files and anchors that exist", () => {
    const files = [...rootGuides, ...moduleReadmes()];
    const broken = files.flatMap((file) =>
      brokenReferences(file, readFileSync(join(repositoryRoot, file), "utf8")),
    );
    expect(broken).toEqual([]);
  });

  test("skills and testing guides point at files and anchors that exist", () => {
    const files = [...instructionRoots.flatMap((root) => markdownFiles(root)), ...instructionFiles];
    expect(files.length).toBeGreaterThanOrEqual(10);
    const broken = files.flatMap((file) =>
      brokenReferences(file, readFileSync(join(repositoryRoot, file), "utf8")),
    );
    expect(broken).toEqual([]);
  });

  test("current decisions and operator references link to existing sources", () => {
    const files = [
      "README.md",
      "docs/architecture.md",
      "docs/2.0.md",
      ...markdownFiles("docs/adr"),
    ];
    const broken = files.flatMap((file) =>
      brokenReferences(file, readFileSync(join(repositoryRoot, file), "utf8")),
    );
    expect(broken).toEqual([]);
  });

  test("each active decision has a unique number and one index entry", () => {
    const index = "docs/adr/README.md";
    const records = markdownFiles("docs/adr").filter((file) => file !== index);
    const indexed = links(readFileSync(join(repositoryRoot, index), "utf8"))
      .filter((url) => /^\d{4}-/.test(url))
      .map((url) => `docs/adr/${url}`);
    const ids = new Set<string>();
    for (const file of records) {
      const id = /^docs\/adr\/(\d{4})-[a-z0-9-]+\.md$/.exec(file)?.[1];
      expect.assert(id, `Expected a numbered decision: ${file}`);
      expect(ids.has(id), `Duplicate decision number: ${file}`).toBe(false);
      ids.add(id);
      const text = readFileSync(join(repositoryRoot, file), "utf8");
      const header = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text)?.[1];
      expect.assert(header, `Missing decision frontmatter: ${file}`);
      const metadata = parseDocument(header);
      expect(metadata.errors, file).toEqual([]);
      expect(metadata.get("status"), `${file}: only accepted decisions belong in docs/adr`).toBe(
        "accepted",
      );
    }
    expect(indexed.toSorted(), `Update ${index} when adding or retiring a decision`).toEqual(
      records.toSorted(),
    );
  });

  test("site docs name repository files that exist", () => {
    const prefixes = repositoryPathPrefixes.filter(
      (prefix) => prefix !== ".config/" && prefix !== ".pi/",
    );
    const broken = markdownFiles(siteDocsDir).flatMap((file) => {
      const text = readFileSync(join(repositoryRoot, file), "utf8");
      return brokenPathMentions(file, text, prefixes).concat(brokenLinks(file, text, true));
    });
    expect(broken).toEqual([]);
  });
});

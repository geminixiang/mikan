import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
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

function siteDocs(directory = siteDocsDir): string[] {
  return readdirSync(join(repositoryRoot, directory), { withFileTypes: true }).flatMap((entry) => {
    const path = `${directory}/${entry.name}`;
    if (entry.isDirectory()) return siteDocs(path);
    return /\.mdx?$/.test(entry.name) ? [path] : [];
  });
}

function markdownFiles(directory: string): string[] {
  return readdirSync(join(repositoryRoot, directory), { withFileTypes: true }).flatMap((entry) => {
    const path = `${directory}/${entry.name}`;
    if (entry.isDirectory()) return markdownFiles(path);
    return entry.name.endsWith(".md") ? [path] : [];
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

function brokenReferences(file: string, text: string): string[] {
  const markdownLinks = [...text.matchAll(/\]\(([^)\s]+)\)/g)]
    .map(([, link = ""]) => link)
    .filter((link) => !/^[a-z]+:/i.test(link) && !link.startsWith("#"))
    .map((link) => {
      const [path = "", fragment] = link.split("#");
      return { shown: link, target: normalize(join(dirname(file), path)), fragment };
    });
  return [
    ...markdownLinks.flatMap(({ shown, target, fragment }) => {
      const problem = missingTarget(target, fragment);
      return problem ? [`${file}: ${shown} (${problem})`] : [];
    }),
    ...brokenPathMentions(file, text),
  ];
}

describe("documentation references", () => {
  test("recognizes stale paths, links, and anchors but not placeholders", () => {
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

  test("site docs name repository files that exist", () => {
    const prefixes = repositoryPathPrefixes.filter(
      (prefix) => prefix !== ".config/" && prefix !== ".pi/",
    );
    const broken = siteDocs().flatMap((file) =>
      brokenPathMentions(file, readFileSync(join(repositoryRoot, file), "utf8"), prefixes),
    );
    expect(broken).toEqual([]);
  });
});

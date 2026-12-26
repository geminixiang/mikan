import { describe, expect, test } from "vitest";
import { formatDiscordMarkdown } from "../adapters/discord/format.js";
import { displayWidth, renderMonospaceTable } from "../adapters/markdown-tables.js";

describe("formatDiscordMarkdown", () => {
  test("fences a table as aligned columns", () => {
    const source = [
      "Findings:",
      "",
      "| Name | Verdict |",
      "| --- | --- |",
      "| Lin | guilty |",
      "",
    ].join("\n");

    const out = formatDiscordMarkdown(source);

    expect(out).toContain("Findings:");
    expect(out).toContain("```");
    expect(out).not.toContain("| --- |");
    expect(out).toContain("Name  Verdict");
  });

  test("leaves prose around a table exactly as written", () => {
    const source = [
      "## Result",
      "",
      "- **bold** item",
      "",
      "| A | B |",
      "| - | - |",
      "| 1 | 2 |",
      "",
      "> quoted tail",
    ].join("\n");

    const out = formatDiscordMarkdown(source);

    expect(out).toContain("## Result");
    expect(out).toContain("- **bold** item");
    expect(out).toContain("> quoted tail");
  });

  test("text with no table is returned unchanged", () => {
    const source = "Just prose with a `pipe | inside` inline code.";
    expect(formatDiscordMarkdown(source)).toBe(source);
  });

  test("a table too wide to align is left alone", () => {
    const wide = "x".repeat(80);
    const source = ["| A | B |", "| - | - |", `| ${wide} | ${wide} |`].join("\n");

    const out = formatDiscordMarkdown(source);

    expect(out).not.toContain("```");
    expect(out).toContain("| A | B |");
  });

  test("keeps narrow and wide tables intact beside a rule and an image", () => {
    const wide = "x".repeat(121);
    const divider = "| --- + --- |";
    const url = "https://example.com/chart.png";
    const source = [
      "| A | B |",
      divider,
      "| 1 | 2 |",
      "",
      "---",
      "",
      "| C | D |",
      divider,
      `| ${wide} | 3 |`,
      "",
      `![chart](${url})`,
    ];
    expect(formatDiscordMarkdown(source.join("\n")).split("\n")).toEqual([
      "```",
      "A  B",
      "─  ─",
      "1  2",
      "```",
      "",
      expect.stringMatching(/^─+$/u),
      "",
      "| C | D |",
      "| --- | --- |",
      `| ${wide} | 3 |`,
      "",
      "chart",
      url,
    ]);
  });

  test("converts every table in a response, not just the first", () => {
    const table = ["| A | B |", "| - | - |", "| 1 | 2 |"].join("\n");
    const source = [table, "", "middle prose", "", table].join("\n");

    const out = formatDiscordMarkdown(source);

    expect(out.match(/```/g)).toHaveLength(4);
    expect(out).toContain("middle prose");
  });
});

const firstColumnWidth = (line: string): number =>
  displayWidth(line.slice(0, line.lastIndexOf("  ") + 2));

describe("constructs Discord cannot render", () => {
  test("a horizontal rule becomes a drawn line", () => {
    const out = formatDiscordMarkdown("above\n\n---\n\nbelow");
    expect(out).not.toMatch(/^-{3,}$/m);
    expect(out).toContain("─");
    expect(out).toContain("above");
    expect(out).toContain("below");
  });

  test.each([["***"], ["___"]])("%s is a rule too", (marker) => {
    expect(formatDiscordMarkdown(`a\n\n${marker}\n\nb`)).toContain("─");
  });

  test("an image becomes a bare URL, which Discord embeds", () => {
    const out = formatDiscordMarkdown("![範例圖片](https://example.com/a.png)");
    expect(out).not.toContain("![");
    expect(out).toContain("https://example.com/a.png");
    expect(out).toContain("範例圖片");
  });

  test("an image with no alt text emits only the URL", () => {
    expect(formatDiscordMarkdown("![](https://example.com/a.png)")).toBe(
      "https://example.com/a.png",
    );
  });

  test("a link that is not an image is left alone", () => {
    const source = "see [the docs](https://example.com)";
    expect(formatDiscordMarkdown(source)).toBe(source);
  });

  test("code samples keep whatever they contain", () => {
    const source = ["```md", "---", "![x](y.png)", "```"].join("\n");
    expect(formatDiscordMarkdown(source)).toBe(source);
  });

  test("a pipe inside code is not mistaken for a table", () => {
    const source = ["```js", "const a = b | c;", "```"].join("\n");
    expect(formatDiscordMarkdown(source)).toBe(source);
  });
});

describe("monospace alignment", () => {
  test("aligns mixed emoji, combining text and supplementary ideographs", () => {
    const rendered = renderMonospaceTable({
      headers: ["A", "B"],
      rows: [
        ["e\u0301", "a"],
        ["👩‍💻", "b"],
        ["𠀀", "c"],
      ],
      startLine: 0,
      endLine: 0,
    });
    expect(rendered.split("\n").slice(2)).toEqual(["e\u0301   a", "👩‍💻  b", "𠀀  c"]);
  });

  test("counts CJK as two cells", () => {
    expect(displayWidth("項目")).toBe(4);
    expect(displayWidth("ab")).toBe(2);
    expect(displayWidth("項a")).toBe(3);
  });

  test("counts the verdict symbols a model actually writes as wide", () => {
    expect(displayWidth("✅")).toBe(2);
    expect(displayWidth("❌")).toBe(2);
  });

  test("aligns a CJK table to equal display width", () => {
    const rendered = renderMonospaceTable({
      headers: ["項目", "結果"],
      rows: [
        ["死亡時間", "正確"],
        ["兇手", "林秘書"],
      ],
      startLine: 0,
      endLine: 0,
    });

    const [header, , first, second] = rendered.split("\n");
    expect(firstColumnWidth(first ?? "")).toBe(firstColumnWidth(header ?? ""));
    expect(firstColumnWidth(second ?? "")).toBe(firstColumnWidth(header ?? ""));
  });

  test("pads a ragged row rather than dropping it", () => {
    const rendered = renderMonospaceTable({
      headers: ["A", "B", "C"],
      rows: [["1"]],
      startLine: 0,
      endLine: 0,
    });
    expect(rendered.split("\n")).toHaveLength(3);
    expect(rendered).toContain("1");
  });
});

test.each([
  ["e\u0301", 1],
  ["👩‍💻", 2],
  ["👍🏽", 2],
  ["𠀀", 2],
  ["1️⃣", 2],
] as const)("display width of %s is based on glyphs rather than code points", (text, width) => {
  expect(displayWidth(text)).toBe(width);
});

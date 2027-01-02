import type { KnownBlock, MarkdownBlock } from "@slack/types";
import { describe, expect, test } from "vitest";
import {
  hasRoomForSlackBlock,
  needsSlackCanonicalRender,
  renderSlackBlocks,
  resolveSlackMentions,
  slackDiagnosticContent,
} from "../adapters/slack/blocks.js";

function isMarkdownBlock(block: KnownBlock): block is MarkdownBlock {
  return block.type === "markdown";
}

function markdownTexts(blocks: KnownBlock[]): string[] {
  return blocks.filter(isMarkdownBlock).map((block) => block.text);
}

test("muted diagnostic truncation does not split an emoji", () => {
  const prefix = "x".repeat(2979);
  const { blocks } = slackDiagnosticContent(`${prefix}😀${"x".repeat(30)}`, "muted");
  expect(blocks?.[0]?.elements[0]).toEqual({ type: "mrkdwn", text: `${prefix}\n_(truncated)_` });
});

describe("renderSlackBlocks", () => {
  test("renders prose as a native markdown block, verbatim", () => {
    const source = "# Title\n\nParagraph with **bold**, `code`, and a [link](https://example.com).";
    const rendered = renderSlackBlocks(source);
    expect(rendered.blocks).toEqual([{ type: "markdown", text: source }]);
  });

  test("keeps headings while Slack's expansion of them fits in one message", () => {
    const source = Array.from({ length: 3 }, (_, i) => `## Part ${i}\n\nBody ${i}`).join("\n\n");
    expect(markdownTexts(renderSlackBlocks(source).blocks)).toEqual([source]);
  });

  test("turns headings into bold lines when Slack would expand them past 50 blocks", () => {
    const source = Array.from({ length: 30 }, (_, i) => `## Part ${i}\n\nBody ${i}`).join("\n\n");
    const texts = markdownTexts(renderSlackBlocks(source).blocks);
    const joined = texts.join("\n\n");
    expect(joined).not.toMatch(/^#{1,6} /m);
    expect(joined).toContain("**Part 0**\n\nBody 0");
    expect(joined).toContain("**Part 29**\n\nBody 29");
  });

  test("caps the notification text at Slack's 4,000-byte update limit, keeping the blocks whole", () => {
    const source = "中文段落。".repeat(1200);
    const rendered = renderSlackBlocks(source);
    expect(Buffer.byteLength(rendered.text)).toBeLessThanOrEqual(4000);
    expect(rendered.text.endsWith("…")).toBe(true);
    expect(markdownTexts(rendered.blocks).join("")).toBe(source);
  });

  test("leaves a short notification text unchanged", () => {
    expect(renderSlackBlocks("短答案").text).toBe("短答案");
  });

  test("keeps bullets verbatim in the markdown block", () => {
    const rendered = renderSlackBlocks("- one\n- two");
    expect(rendered.blocks).toEqual([{ type: "markdown", text: "- one\n- two" }]);
  });

  test("converts markdown tables into Slack table blocks", () => {
    const rendered = renderSlackBlocks(
      "Skills\n\n| Skill | 位置 |\n|---|---|\n| `ai-news` | `/workspace/skills/ai-news/` |\n| `native-web-search` | `/workspace/skills/native-web-search/` |",
    );

    expect(rendered.blocks).toEqual([
      { type: "markdown", text: "Skills" },
      {
        type: "table",
        rows: [
          [
            { type: "raw_text", text: "#" },
            { type: "raw_text", text: "Skill" },
            { type: "raw_text", text: "位置" },
          ],
          [
            { type: "raw_text", text: "1" },
            { type: "raw_text", text: "ai-news" },
            { type: "raw_text", text: "/workspace/skills/ai-news/" },
          ],
          [
            { type: "raw_text", text: "2" },
            { type: "raw_text", text: "native-web-search" },
            { type: "raw_text", text: "/workspace/skills/native-web-search/" },
          ],
        ],
        column_settings: [{ is_wrapped: true }, { is_wrapped: true }, { is_wrapped: true }],
      },
    ]);
  });

  test.each([19, 20])("keeps all %i columns within Slack's 20-cell limit", (width) => {
    const headers = Array.from({ length: width }, (_, index) => `Case ${index + 1}`);
    const values = headers.map((header) => `${header} passed`);
    const source = [headers, headers.map(() => "---"), values]
      .map((row) => `| ${row.join(" | ")} |`)
      .join("\n");
    const { blocks } = renderSlackBlocks(source);
    const rows =
      width === 19
        ? [
            ["#", ...headers],
            ["1", ...values],
          ]
        : [headers, values];
    expect(blocks).toMatchObject([
      {
        type: "table",
        rows: rows.map((row) => row.map((text) => ({ type: "raw_text", text }))),
        column_settings: Array.from({ length: 20 }, () => ({ is_wrapped: true })),
      },
    ]);
  });

  test.each([
    ["x".repeat(1999), "x".repeat(1999)],
    ["x".repeat(1998) + "🍊", "x".repeat(1998) + "🍊"],
    ["x".repeat(2001), "x".repeat(1999) + "…"],
    ["x".repeat(1998) + "🍊y", "x".repeat(1998) + "…"],
    ["x".repeat(1999) + "🍊", "x".repeat(1999) + "…"],
    ["x".repeat(1998) + "e\u0301y", "x".repeat(1998) + "…"],
    ["x".repeat(1997) + "👩‍💻", "x".repeat(1997) + "…"],
  ])("marks clipped table cells without splitting emoji (case %#)", (cell, expected) => {
    const { blocks } = renderSlackBlocks(`| # | ${cell} |\n|---|---|\n| 1 | ${cell} |`);
    expect(blocks).toMatchObject([
      {
        type: "table",
        rows: [
          [{ text: "#" }, { text: expected }],
          [{ text: "1" }, { text: expected }],
        ],
      },
    ]);
  });

  test("converts wide markdown tables into Slack table blocks", () => {
    const rendered = renderSlackBlocks(
      "| 產品 | 分類 | 價格 | 庫存 | 評分 |\n|---|---|---|---|---|\n| AirPods | 耳機 | 249 | 1280 | 4.7 |\n| Kindle | 閱讀器 | 419 | 890 | 4.5 |",
    );

    expect(rendered.blocks).toEqual([
      {
        type: "table",
        rows: [
          [
            { type: "raw_text", text: "#" },
            { type: "raw_text", text: "產品" },
            { type: "raw_text", text: "分類" },
            { type: "raw_text", text: "價格" },
            { type: "raw_text", text: "庫存" },
            { type: "raw_text", text: "評分" },
          ],
          [
            { type: "raw_text", text: "1" },
            { type: "raw_text", text: "AirPods" },
            { type: "raw_text", text: "耳機" },
            { type: "raw_text", text: "249" },
            { type: "raw_text", text: "1280" },
            { type: "raw_text", text: "4.7" },
          ],
          [
            { type: "raw_text", text: "2" },
            { type: "raw_text", text: "Kindle" },
            { type: "raw_text", text: "閱讀器" },
            { type: "raw_text", text: "419" },
            { type: "raw_text", text: "890" },
            { type: "raw_text", text: "4.5" },
          ],
        ],
        column_settings: [
          { is_wrapped: true },
          { is_wrapped: true },
          { is_wrapped: true },
          { is_wrapped: true },
          { is_wrapped: true },
          { is_wrapped: true },
        ],
      },
    ]);
  });

  test("converts plus-separated markdown tables with plain-text cells", () => {
    const rendered = renderSlackBlocks(
      "| id | name | email |\n|----+------+-------|\n| U1 | Eve | eve@example.com |\n| U2 | Bob | bob@example.com |",
    );

    expect(rendered.blocks).toEqual([
      {
        type: "table",
        rows: [
          [
            { type: "raw_text", text: "#" },
            { type: "raw_text", text: "id" },
            { type: "raw_text", text: "name" },
            { type: "raw_text", text: "email" },
          ],
          [
            { type: "raw_text", text: "1" },
            { type: "raw_text", text: "U1" },
            { type: "raw_text", text: "Eve" },
            { type: "raw_text", text: "eve@example.com" },
          ],
          [
            { type: "raw_text", text: "2" },
            { type: "raw_text", text: "U2" },
            { type: "raw_text", text: "Bob" },
            { type: "raw_text", text: "bob@example.com" },
          ],
        ],
        column_settings: [
          { is_wrapped: true },
          { is_wrapped: true },
          { is_wrapped: true },
          { is_wrapped: true },
        ],
      },
    ]);
  });

  test("interleaves markdown and table blocks in document order", () => {
    const rendered = renderSlackBlocks(
      "Intro before.\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nOutro after.",
    );
    expect(rendered.blocks.map((block) => block.type)).toEqual(["markdown", "table", "markdown"]);
    expect(markdownTexts(rendered.blocks)).toEqual(["Intro before.", "Outro after."]);
  });

  test("converts legacy Slack mrkdwn links to GFM links", () => {
    const rendered = renderSlackBlocks(
      "• Example item <https://example.com/issues/123|#123> / <https://example.com/video|video>",
    );

    expect(rendered.blocks).toEqual([
      {
        type: "markdown",
        text: "• Example item [#123](https://example.com/issues/123) / [video](https://example.com/video)",
      },
    ]);
  });

  test("converts spaced legacy link labels in a structured response", () => {
    const source = `Updated configuration:

- \`example/project\` *checks closed items only*
- Open items are excluded
- Exclude automated requests
- Compare against <https://example.com/issues/456#comment-789|Existing Portfolio> first
- Format each candidate as:

\`\`\`text
• [category] description <issue URL|#number> / <video URL|video>
\`\`\`

_Triggered by @requester_`;

    const rendered = renderSlackBlocks(source);
    const renderedText = markdownTexts(rendered.blocks).join("\n");

    const expectedLink = "[Existing Portfolio](https://example.com/issues/456#comment-789)";
    expect(renderedText).toContain(expectedLink);
    expect(renderedText).not.toContain("%7C");
    expect(renderedText).not.toContain("<https://example.com/issues/456#comment-789|");
    expect(renderedText).toContain("<issue URL|#number>");
    expect(renderedText).toContain("_Triggered by @requester_");
    expect(rendered.text).toContain("Existing Portfolio");
  });

  test("splits prose over the 12k markdown block limit at paragraph boundaries", () => {
    const paragraph = "word ".repeat(500).trim();
    const source = Array.from({ length: 6 }, (_, i) => `P${i} ${paragraph}`).join("\n\n");
    const rendered = renderSlackBlocks(source);

    expect(rendered.blocks.length).toBeGreaterThan(1);
    for (const text of markdownTexts(rendered.blocks)) {
      expect(text.length).toBeLessThanOrEqual(12000);
      expect(text.startsWith("P")).toBe(true);
    }
    expect(markdownTexts(rendered.blocks).join("\n\n")).toBe(source);
  });

  test("derives a plain-text fallback without markup", () => {
    const rendered = renderSlackBlocks(
      "# Heading\n\nSome **bold** text with [a link](https://example.com).",
    );
    expect(rendered.text).toContain("Heading");
    expect(rendered.text).toContain("Some bold text with a link.");
    expect(rendered.text).not.toContain("**");
    expect(rendered.text).not.toContain("](");
  });

  test("returns no blocks for blank source", () => {
    expect(renderSlackBlocks("").blocks).toEqual([]);
    expect(renderSlackBlocks("   \n  ").blocks).toEqual([]);
  });
});

describe("needsSlackCanonicalRender", () => {
  const headings = (count: number) =>
    Array.from({ length: count }, (_, i) => `# Heading ${i}`).join("\n\n");

  test.each([
    ["plain prose", "See normal"],
    ["prose with surrounding whitespace", "\n See normal \n"],
    ["markdown Slack keeps verbatim", "# Title\n\nA **bold** [link](https://example.com)."],
    ["as many headings as Slack shows in one message", headings(50)],
    ["empty source", ""],
    ["blank source", " \n"],
  ])("%s renders as its own source", (_, source) => {
    expect(needsSlackCanonicalRender(source)).toBe(false);
  });

  test.each([
    ["a legacy Slack link", "See <https://example.org|docs>"],
    ["a table", "| A | B |\n| - | - |\n| 1 | 2 |"],
    ["CJK text before bold currency", "價格**$5**"],
    ["more headings than Slack shows in one message", headings(51)],
  ])("%s renders differently from its source", (_, source) => {
    expect(needsSlackCanonicalRender(source)).toBe(true);
  });
});

describe("resolveSlackMentions", () => {
  const users = [
    { id: "U0AAAAAA1", userName: "alice", displayName: "Alice Example" },
    { id: "U0BBBBBB2", userName: "bob.lee", displayName: "Bob Lee" },
  ];

  test("userName mentions resolve to native user ids", () => {
    expect(resolveSlackMentions("hi <@alice>!", users)).toBe("hi <@U0AAAAAA1>!");
  });

  test("displayName mentions resolve case-insensitively", () => {
    expect(resolveSlackMentions("cc <@bob lee>", users)).toBe("cc <@U0BBBBBB2>");
  });

  test("native id mentions pass through untouched", () => {
    expect(resolveSlackMentions("ping <@U0AAAAAA1>", users)).toBe("ping <@U0AAAAAA1>");
  });

  test("a display name never shadows another user's userName", () => {
    const conflicted = [
      { id: "U0AAAAAA1", userName: "alice", displayName: "Alice Example" },
      { id: "U0CCCCCC3", userName: "impostor", displayName: "alice" },
    ];
    expect(resolveSlackMentions("hey <@alice>", conflicted)).toBe("hey <@U0AAAAAA1>");
  });

  test("unknown handles stay verbatim instead of guessing", () => {
    expect(resolveSlackMentions("ask <@alicehub>", users)).toBe("ask <@alicehub>");
  });

  test("a stray leading @ inside the mention still resolves", () => {
    expect(resolveSlackMentions("<@@alice>", users)).toBe("<@U0AAAAAA1>");
  });

  test("multiple mentions resolve independently", () => {
    expect(resolveSlackMentions("<@alice> and <@bob.lee> and <@nobody>", users)).toBe(
      "<@U0AAAAAA1> and <@U0BBBBBB2> and <@nobody>",
    );
  });

  test("a consumable iterable (Map.values) works", () => {
    const map = new Map(users.map((user) => [user.id, user]));
    expect(resolveSlackMentions("<@alice> <@bob lee>", map.values())).toBe(
      "<@U0AAAAAA1> <@U0BBBBBB2>",
    );
  });
});

test("native Slack tables preserve link labels and destinations in mixed cells without notifying on mentions", () => {
  const url = "https://github.com/acme/demo/pull/17";
  const rendered = renderSlackBlocks(
    `| Repository | Reviews |\n|---|---|\n| demo | See [**#17**](${url}) and [#18](${url}8) <@U123> |`,
  );
  expect(rendered.text).toContain("See #17 and #18 <@U123>");
  expect(rendered.blocks).toMatchObject([
    {
      type: "table",
      rows: [
        expect.any(Array),
        [
          expect.anything(),
          { type: "raw_text", text: "demo" },
          {
            type: "rich_text",
            elements: [
              {
                type: "rich_text_section",
                elements: [
                  { type: "text", text: "See " },
                  { type: "link", text: "#17", url },
                  { type: "text", text: " and " },
                  { type: "link", text: "#18", url: url + "8" },
                  { type: "text", text: " <@U123>" },
                ],
              },
            ],
          },
        ],
      ],
    },
  ]);
});
test("Slack table code, relative links and credential-bearing links do not create actionable elements", () => {
  const result = renderSlackBlocks(
    "| Value |\n|---|\n| `[no](https://example.com)` |\n| [relative](/example) |\n| [user](https://user@example.com) |",
  );
  expect(result.blocks).toMatchObject([
    {
      type: "table",
      rows: [
        expect.any(Array),
        ...["[no](https://example.com)", "relative", "user"].map((text) => [
          expect.anything(),
          { type: "raw_text", text },
        ]),
      ],
    },
  ]);
});

test("a relative link before a valid PR does not hide or redirect the PR", () => {
  const url = "https://github.com/acme/demo/pull/11";
  expect(
    renderSlackBlocks(`| PR |\n|---|\n| [**local**](/relative) then [#11](${url}) |`).blocks,
  ).toMatchObject([
    {
      rows: [
        expect.any(Array),
        [
          expect.anything(),
          {
            elements: [
              {
                elements: [
                  { type: "text", text: "local then " },
                  { type: "link", url, text: "#11" },
                ],
              },
            ],
          },
        ],
      ],
    },
  ]);
});

test("empty link labels cannot erase valid links in the same Slack table cell", () => {
  const url = "https://github.com/acme/demo/pull/11";
  const blocks = renderSlackBlocks(
    `| PR |\n|---|\n| [](https://example.com) [#11](${url}) [local](/x) tail |`,
  ).blocks;
  expect(blocks).toMatchObject([
    {
      rows: [
        expect.any(Array),
        [
          expect.anything(),
          {
            elements: [
              {
                elements: [
                  { type: "text", text: " " },
                  { type: "link", url, text: "#11" },
                  { type: "text", text: " local tail" },
                ],
              },
            ],
          },
        ],
      ],
    },
  ]);
});

test("an unbroken Slack markdown block never cuts a supplementary code point", () => {
  const source = "x".repeat(11_999) + "🍊".repeat(8_000);
  const chunks = markdownTexts(renderSlackBlocks(source).blocks);
  expect(chunks.length).toBeGreaterThan(1);
  expect(chunks.map((chunk) => Buffer.from(chunk).toString()).join("")).toBe(source);
});

test("only actual table delimiters are repaired, not literal code", () => {
  const example = "```text\n| A | B |\n|---+---|\n| + | + |\n```";
  const rendered = renderSlackBlocks(example + "\n\n| A | B |\n|---+---|\n| ok | ok |");
  expect(markdownTexts(rendered.blocks)).toEqual([example]);
  expect(rendered.blocks.at(-1)?.type).toBe("table");
});

test("plus signs in table data remain visible in notifications and cells", () => {
  const rendered = renderSlackBlocks("| A | B |\n|---|---|\n|+|+|\n|---+---|");
  expect(rendered.text).toContain("+ | +");
  expect(rendered.text).toContain("---+---");
  expect(rendered.blocks[0]).toMatchObject({
    type: "table",
    rows: [
      expect.anything(),
      [{ text: "1" }, { text: "+" }, { text: "+" }],
      [{ text: "2" }, { text: "---+---" }, { text: " " }],
    ],
  });
});

test("heading overflow removes complete Setext headings and leaves nested containers alone", () => {
  const source = "Report\nsummary\n===\n\n".repeat(51) + "> # Nested\n\n- ## Also nested";
  const { blocks } = renderSlackBlocks(source);
  expect(hasRoomForSlackBlock(blocks)).toBe(true);
  expect(markdownTexts(blocks)).toEqual([
    "**Report\nsummary**\n\n".repeat(51) + "> # Nested\n\n- ## Also nested",
  ]);
});

test("legacy Slack links in code stay literal alongside matching prose", () => {
  const link = "<https://example.org|docs>";
  const fence = "```text\n" + link + "\n```";
  const source = `Use \`${link}\` or ${link}\n\n${fence}`;
  const rendered = renderSlackBlocks(source);
  expect(markdownTexts(rendered.blocks)).toEqual([
    `Use \`${link}\` or [docs](https://example.org)\n\n${fence}`,
  ]);
  expect(rendered.text).toBe(`Use ${link} or docs\n${link}`);
});

test("legacy links in block quotes and tables still convert without treating the label as a column", () => {
  const link = "<https://example.org|See docs>";
  const { blocks, text } = renderSlackBlocks(
    `> Introduction\n> ${link}\n\n| Link |\n|---|\n| ${link} |`,
  );
  expect(markdownTexts(blocks)).toEqual(["> Introduction\n> [See docs](https://example.org)"]);
  expect(blocks.at(-1)?.type).toBe("table");
  expect(text).toContain("Link\nSee docs");
});

test("only separators change when a table heading contains punctuation", () => {
  expect(renderSlackBlocks("|A-B+C|B|\n|---+---|\n| 1 | 2 |").text).toContain("A-B+C | B");
});

test("legacy link labels and URL punctuation cannot replace the intended destination", () => {
  const { blocks } = renderSlackBlocks("<https://example.org/a)b|one](https://example.net)>");
  expect(markdownTexts(blocks)).toEqual([
    "[one\\](https://example.net)](<https://example.org/a)b>)",
  ]);
});

test("legacy link labels containing pipes remain one complete table cell", () => {
  const { text } = renderSlackBlocks(
    "| Link | Status |\n|---|---|\n| <https://example.org|a|b> | ok |",
  );
  expect(text).toContain("a|b | ok");
});
test("legacy links still work in emphasis and currency survives tab-indented continuations", () => {
  const source = "**<https://example.org|docs>**\n\n- report\n\t總額**$123**";
  expect(markdownTexts(renderSlackBlocks(source).blocks)).toEqual([
    "**[docs](https://example.org)**\n\n- report\n\t總額 **$123**",
  ]);
});

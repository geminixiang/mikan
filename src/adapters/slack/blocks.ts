import MarkdownIt from "markdown-it";
import { codePointEnd } from "../shared.js";
import { normalizeSlackMarkdown } from "./markdown.js";
import type Token from "markdown-it/lib/token.mjs";
import type { ContextBlock, KnownBlock, TableBlock, RichTextElement } from "@slack/types";
import { mapMarkdownTables, inlinePlainText, normalizeMarkdownTables } from "../markdown-tables.js";

const markdown = new MarkdownIt({ html: false });

const MAX_BLOCKS = 50;
const MAX_TABLE_COLUMNS = 20;
const MARKDOWN_TEXT_LIMIT = 12000;
const FIELD_TEXT_LIMIT = 2000;
const NOTIFICATION_TEXT_BYTE_LIMIT = 4000;
const MRKDWN_CONTEXT_TEXT_LIMIT = 3000;
const ELLIPSIS = "…";
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

const SLACK_USER_ID_PATTERN = /^[UW][A-Z0-9]{2,}$/;
const MENTION_PATTERN = /<@([^<>\n]+)>/g;

export function italicizeLines(text: string): string {
  return text
    .split("\n")
    .map((line) => (line.trim() ? `_${line}_` : line))
    .join("\n");
}

function buildMrkdwnContextBlock(text: string): ContextBlock {
  const blockText =
    text.length > MRKDWN_CONTEXT_TEXT_LIMIT
      ? text.slice(0, codePointEnd(text, MRKDWN_CONTEXT_TEXT_LIMIT - 20)) + "\n_(truncated)_"
      : text;
  return { type: "context", elements: [{ type: "mrkdwn", text: blockText }] };
}

export function slackDiagnosticContent(text: string, style?: "muted" | "error") {
  return {
    text: style === "error" ? italicizeLines(text) : text,
    blocks: style === "muted" ? [buildMrkdwnContextBlock(text)] : undefined,
  };
}

export function resolveSlackMentions(
  source: string,
  users: Iterable<{ id: string; userName: string; displayName: string }>,
): string {
  if (!source.includes("<@")) return source;
  const list = [...users];
  const byName = new Map<string, string>();
  for (const user of list) {
    if (user.userName) byName.set(user.userName.toLowerCase(), user.id);
  }
  for (const user of list) {
    const display = user.displayName?.toLowerCase();
    if (display && !byName.has(display)) byName.set(display, user.id);
  }
  return source.replace(MENTION_PATTERN, (mention, name: string) => {
    if (SLACK_USER_ID_PATTERN.test(name)) return mention;
    const id = byName.get(name.trim().replace(/^@/, "").toLowerCase());
    return id ? `<@${id}>` : mention;
  });
}

function tableCellText(cell: string): string {
  if (!cell) return " ";
  if (cell.length <= FIELD_TEXT_LIMIT) return cell;
  const end = FIELD_TEXT_LIMIT - ELLIPSIS.length;
  return cell.slice(0, graphemes.segment(cell).containing(end)!.index) + ELLIPSIS;
}

interface Cell {
  text: string;
  block: TableBlock["rows"][number][number];
}
function rawCell(text: string): Cell {
  return { text, block: { type: "raw_text", text: tableCellText(text) } };
}
function slackCell(token: Token): Cell {
  const tokens = token.children ?? [];
  const text = inlinePlainText(tokens) || token.content;
  if (text.length > FIELD_TEXT_LIMIT || !tokens.some((t) => t.type === "link_open"))
    return rawCell(text);
  const elements: RichTextElement[] = [];
  let start = 0;
  for (let i = 0; i < tokens.length; i++) {
    const open = tokens[i]!;
    if (open.type !== "link_open") continue;
    const opening = i;
    const labelStart = ++i;
    while (i < tokens.length && tokens[i]?.type !== "link_close") i++;
    if (i === tokens.length) return rawCell(text);
    const label = inlinePlainText(tokens.slice(labelStart, i));
    const href = open.attrGet("href");
    const url = href && URL.parse(href);
    if (
      !label ||
      !url ||
      !href ||
      href.length > 3000 ||
      !["https:", "http:"].includes(url.protocol) ||
      url.username ||
      url.password
    )
      continue;
    const before = inlinePlainText(tokens.slice(start, opening));
    if (before) elements.push({ type: "text", text: before });
    elements.push({ type: "link", text: label, url: href });
    start = i + 1;
  }
  if (!elements.length) return rawCell(text);
  const after = inlinePlainText(tokens.slice(start));
  if (after) elements.push({ type: "text", text: after });
  return {
    text,
    block: { type: "rich_text", elements: [{ type: "rich_text_section", elements }] },
  };
}
function buildTableBlock(headers: Cell[], rows: Cell[][]): TableBlock {
  const addIndex = headers[0]?.text !== "#" && headers.length < MAX_TABLE_COLUMNS;
  const tableHeaders = addIndex ? [rawCell("#"), ...headers] : headers;
  const tableRows = addIndex
    ? rows.map((row, rowNumber) => [rawCell(String(rowNumber + 1)), ...row])
    : rows;
  return {
    type: "table",
    rows: [tableHeaders, ...tableRows].map((row) => row.map((cell) => cell.block)),
    column_settings: tableHeaders.map(() => ({ is_wrapped: true })),
  };
}

function splitProse(text: string): string[] {
  if (text.length <= MARKDOWN_TEXT_LIMIT) return [text];
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > MARKDOWN_TEXT_LIMIT) {
    const window = rest.slice(0, MARKDOWN_TEXT_LIMIT);
    let cut = window.lastIndexOf("\n\n");
    if (cut <= 0) cut = window.lastIndexOf("\n");
    if (cut <= 0) cut = codePointEnd(rest, MARKDOWN_TEXT_LIMIT);
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest.trim()) chunks.push(rest);
  return chunks;
}

function pushMarkdown(blocks: KnownBlock[], prose: string): void {
  const trimmed = prose.trim();
  if (!trimmed) return;
  for (const chunk of splitProse(trimmed)) {
    if (blocks.length >= MAX_BLOCKS) return;
    const text = chunk.trim();
    if (text) blocks.push({ type: "markdown", text } as KnownBlock);
  }
}

function plainTextFallback(tokens: Token[]): string {
  const parts: string[] = [];
  for (const token of tokens) {
    if (token.type === "inline") parts.push(inlinePlainText(token.children) || token.content);
    else if (token.type === "fence" || token.type === "code_block")
      parts.push(token.content.trimEnd());
  }
  return parts.filter(Boolean).join("\n");
}

function slackExpandedBlockCount(text: string): number {
  let count = 0;
  let inProse = false;
  for (const token of markdown.parse(text, {})) {
    if (token.level !== 0 || token.nesting === -1) continue;
    if (token.type === "heading_open") {
      count += 1;
      inProse = false;
    } else if (token.type !== "inline" && !inProse) {
      count += 1;
      inProse = true;
    }
  }
  return count;
}

function headingsAsBoldLines(text: string): string {
  const lines = text.split("\n");
  const tokens = markdown.parse(text, {});
  for (let index = tokens.length - 1; index >= 0; index--) {
    const token = tokens[index]!;
    if (token.type !== "heading_open" || token.level !== 0 || !token.map) continue;
    const [start, end] = token.map;
    const inline = tokens[index + 1];
    if (inline?.type !== "inline") continue;
    lines.splice(start, end - start, inline.content ? `**${inline.content}**` : "");
  }
  return lines.join("\n");
}

function expandedBlockTotal(blocks: KnownBlock[]): number {
  return blocks.reduce(
    (total, block) =>
      total +
      (block.type === "markdown" ? slackExpandedBlockCount((block as { text: string }).text) : 1),
    0,
  );
}

export function hasRoomForSlackBlock(blocks: KnownBlock[]): boolean {
  return blocks.length < MAX_BLOCKS && expandedBlockTotal(blocks) < MAX_BLOCKS;
}

function fitSlackBlockLimit(blocks: KnownBlock[]): KnownBlock[] {
  if (expandedBlockTotal(blocks) <= MAX_BLOCKS) return blocks;
  return blocks.map((block) =>
    block.type === "markdown"
      ? ({
          type: "markdown",
          text: headingsAsBoldLines((block as { text: string }).text),
        } as KnownBlock)
      : block,
  );
}

function capNotificationText(text: string): string {
  if (Buffer.byteLength(text) <= NOTIFICATION_TEXT_BYTE_LIMIT) return text;
  const budget = NOTIFICATION_TEXT_BYTE_LIMIT - Buffer.byteLength(ELLIPSIS);
  let used = 0;
  let end = 0;
  for (const character of text) {
    const size = Buffer.byteLength(character);
    if (used + size > budget) break;
    used += size;
    end += character.length;
  }
  return `${text.slice(0, end)}${ELLIPSIS}`;
}

export function renderSlackBlocks(source: string): { text: string; blocks: KnownBlock[] } {
  const normalized = normalizeMarkdownTables(normalizeSlackMarkdown(source));
  const lines = normalized.split("\n");

  const tables = mapMarkdownTables(normalized, slackCell);

  const blocks: KnownBlock[] = [];
  const fallback: string[] = [];
  let cursor = 0;
  for (const table of tables) {
    const prose = lines.slice(cursor, table.startLine).join("\n");
    pushMarkdown(blocks, prose);
    if (prose.trim()) fallback.push(plainTextFallback(markdown.parse(prose, {})));
    if (blocks.length < MAX_BLOCKS) {
      blocks.push(buildTableBlock(table.headers, table.rows));
      fallback.push(
        [table.headers, ...table.rows]
          .map((row) => row.map((cell) => cell.text).join(" | "))
          .join("\n"),
      );
    }
    cursor = table.endLine;
  }
  const trailingProse = lines.slice(cursor).join("\n");
  pushMarkdown(blocks, trailingProse);
  if (trailingProse.trim()) fallback.push(plainTextFallback(markdown.parse(trailingProse, {})));

  return {
    text: capNotificationText(fallback.filter(Boolean).join("\n\n") || normalized),
    blocks: fitSlackBlockLimit(blocks),
  };
}

export function needsSlackCanonicalRender(source: string): boolean {
  const streamed = source.trim();
  if (!streamed) return false;
  const { blocks } = renderSlackBlocks(source);
  const [only] = blocks;
  return blocks.length !== 1 || only?.type !== "markdown" || only.text !== streamed;
}

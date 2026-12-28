import displayWidth from "fast-string-width";
import MarkdownIt from "markdown-it";
import type Token from "markdown-it/lib/token.mjs";
import type { MarkdownTable } from "./types.js";

const markdown = new MarkdownIt({ html: false });

export function normalizeMarkdownTables(source: string): string {
  if (!source.includes("+") || !source.includes("|")) return source;
  const lines = source.split("\n");
  const candidates = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed.includes("-") || !/^\|[-|+:\s]+\|$/.test(trimmed)) return line;
    return line.replaceAll("+", "|");
  });
  const preview = candidates.join("\n");
  if (preview === source) return source;
  for (const token of markdown.parse(preview, {})) {
    if (token.type !== "table_open" || !token.map) continue;
    const separator = token.map[0] + 1;
    lines[separator] = candidates[separator]!;
  }
  return lines.join("\n");
}

export function inlinePlainText(tokens: Token[] | null | undefined): string {
  if (!tokens) return "";
  let text = "";
  for (const token of tokens) {
    if (token.type === "text" || token.type === "code_inline") text += token.content;
    else if (token.type === "softbreak" || token.type === "hardbreak") text += "\n";
    else if (token.children) text += inlinePlainText(token.children);
  }
  return text;
}

export function extractMarkdownTables(source: string): MarkdownTable[] {
  return mapMarkdownTables(source, (token) => inlinePlainText(token.children) || token.content);
}
export function mapMarkdownTables<Cell>(
  source: string,
  cell: (token: Token) => Cell,
): MarkdownTable<Cell>[] {
  const tables: MarkdownTable<Cell>[] = [];
  let table: MarkdownTable<Cell> | undefined;
  let row: Cell[] | undefined;
  let inHead = false;
  for (const token of markdown.parse(normalizeMarkdownTables(source), {})) {
    if (token.type === "table_open" && token.map) {
      const [startLine, endLine] = token.map;
      table = { headers: [], rows: [], startLine, endLine };
      continue;
    }
    if (!table) continue;
    if (token.type === "thead_open") inHead = true;
    else if (token.type === "thead_close") inHead = false;
    else if (token.type === "tr_open") row = [];
    else if (token.type === "inline") row?.push(cell(token));
    else if (token.type === "tr_close" && row) {
      if (inHead) table.headers.push(...row);
      else table.rows.push(row);
      row = undefined;
    } else if (token.type === "table_close") {
      table.endLine = token.map?.[1] ?? table.endLine;
      if (table.headers.length && table.rows.length) tables.push(table);
      table = undefined;
    }
  }
  return tables;
}

export { displayWidth };

function pad(text: string, width: number): string {
  return text + " ".repeat(Math.max(0, width - displayWidth(text)));
}

export function renderMonospaceTable(table: MarkdownTable): string {
  const columns = table.headers.length;
  const rows = table.rows.map((row) =>
    Array.from({ length: columns }, (_, index) => row[index] ?? ""),
  );
  const widths = Array.from({ length: columns }, (_, index) =>
    Math.max(
      displayWidth(table.headers[index] ?? ""),
      ...rows.map((row) => displayWidth(row[index] ?? "")),
    ),
  );
  const line = (cells: string[]): string =>
    cells
      .map((cell, index) => pad(cell, widths[index] ?? 0))
      .join("  ")
      .trimEnd();
  return [
    line(table.headers),
    widths.map((width) => "─".repeat(width)).join("  "),
    ...rows.map(line),
  ].join("\n");
}

import MarkdownIt from "markdown-it";
import {
  displayWidth,
  extractMarkdownTables,
  normalizeMarkdownTables,
  renderMonospaceTable,
} from "../markdown-tables.js";

const MAX_FENCED_TABLE_WIDTH = 120;

const RULE = "─".repeat(30);

const markdown = new MarkdownIt({ html: false });

function convertTables(source: string): string {
  const normalized = normalizeMarkdownTables(source);
  const tables = extractMarkdownTables(normalized);
  if (tables.length === 0) return source;

  const lines = normalized.split("\n");
  const out: string[] = [];
  let cursor = 0;

  for (const table of tables) {
    out.push(...lines.slice(cursor, table.startLine));
    const rendered = renderMonospaceTable(table);
    if (
      rendered.split("\n").reduce((max, line) => Math.max(max, displayWidth(line)), 0) >
      MAX_FENCED_TABLE_WIDTH
    ) {
      out.push(...lines.slice(table.startLine, table.endLine));
    } else {
      out.push("```", rendered, "```");
    }
    cursor = table.endLine;
  }
  out.push(...lines.slice(cursor));

  return out.join("\n");
}

function replaceImagesOutsideInlineCode(line: string): string {
  return line.replace(
    /(`+)[\s\S]*?\1|!\[([^\]]*)\]\(([^)\s]+)\)/g,
    (match, codeTicks: string | undefined, alt: string | undefined, url: string | undefined) => {
      if (codeTicks !== undefined) return match;
      return alt?.trim() ? `${alt}\n${url}` : (url ?? match);
    },
  );
}

function convertUnsupportedSyntax(source: string): string {
  const lines = source.split("\n");
  const codeLines = new Set<number>();
  const hrLines = new Set<number>();
  for (const token of markdown.parse(source, {})) {
    if (!token.map) continue;
    if (token.type === "fence" || token.type === "code_block") {
      for (let i = token.map[0]; i < token.map[1]; i++) codeLines.add(i);
    } else if (token.type === "hr") {
      for (let i = token.map[0]; i < token.map[1]; i++) hrLines.add(i);
    }
  }
  return lines
    .map((line, index) => {
      if (codeLines.has(index)) return line;
      if (hrLines.has(index)) return RULE;
      return replaceImagesOutsideInlineCode(line);
    })
    .join("\n");
}

export function formatDiscordMarkdown(source: string): string {
  return convertUnsupportedSyntax(convertTables(source));
}

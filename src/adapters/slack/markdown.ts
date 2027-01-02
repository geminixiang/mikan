import MarkdownIt from "markdown-it";
import type Token from "markdown-it/lib/token.mjs";
import { codePointEnd } from "../shared.js";

interface Edit {
  start: number;
  end: number;
  text: string;
}
interface NormalizeEnv {
  mode: "currency" | "all";
  edits: WeakMap<Token[], Edit[]>;
}
const parser = new MarkdownIt({ html: false }).disable("table");
const legacyLink = /<(https?:\/\/[^<>|\s]+)\|([^<>\n]+)>/y;
parser.inline.ruler.before("emphasis", "slack_inline", (state, silent) => {
  if (silent) return false;
  const env: NormalizeEnv = state.env;
  const edits = env.edits.get(state.tokens) ?? [];
  if (
    state.pos > 0 &&
    state.src.startsWith("**$", state.pos) &&
    /[0-9]/.test(state.src[state.pos + 3] ?? "") &&
    /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\uFF01-\uFF60]/u.test(
      state.src.slice(codePointEnd(state.src, state.pos - 1), state.pos),
    )
  ) {
    edits.push({ start: state.pos, end: state.pos, text: " " });
    env.edits.set(state.tokens, edits);
  }
  if (env.mode !== "all" || state.level !== 0 || state.src[state.pos] !== "<") return false;
  legacyLink.lastIndex = state.pos;
  const match = legacyLink.exec(state.src);
  if (!match || legacyLink.lastIndex > state.posMax) return false;
  const label = match[2]!
    .replaceAll("\\", "\\\\")
    .replaceAll("[", "\\[")
    .replaceAll("]", "\\]")
    .replaceAll("|", "\\|");
  const href = match[1]!;
  const destination = href.includes("(") || href.includes(")") ? `<${href}>` : href;
  edits.push({ start: state.pos, end: legacyLink.lastIndex, text: `[${label}](${destination})` });
  env.edits.set(state.tokens, edits);
  state.pos = legacyLink.lastIndex;
  return true;
});

export function normalizeSlackCurrencyBold(source: string) {
  return normalizeSlackMarkdown(source, "currency");
}
export function normalizeSlackMarkdown(source: string, mode: NormalizeEnv["mode"] = "all") {
  source = source.replace(/\r(?!\n)/g, "\n");
  if (!source.includes("**$") && (mode === "currency" || !source.includes("<http"))) return source;
  const env: NormalizeEnv = { mode, edits: new WeakMap() };
  const lines = source.split("\n");
  for (const token of parser.parse(source, env)) {
    if (!token.map || !token.children) continue;
    const edits = env.edits.get(token.children);
    if (!edits) continue;
    let result = "";
    let offset = 0;
    for (const edit of edits) {
      result += token.content.slice(offset, edit.start) + edit.text;
      offset = edit.end;
    }
    const changed = (result + token.content.slice(offset)).split("\n");
    for (const [index, original] of token.content.split("\n").entries()) {
      const n = token.map[0] + index;
      if (n >= token.map[1] || original === changed[index]) continue;
      lines[n] = lines[n]!.replace(original.trimStart(), () => changed[index]!.trimStart());
    }
  }
  return lines.join("\n");
}

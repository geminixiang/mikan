import { isUtf8 } from "node:buffer";
import { appendMatchingBotChunk } from "../office/log.js";
import { isRecord } from "../unknown-values.js";

interface Line {
  raw: Buffer;
  row?: Record<string, unknown>;
  ending: string;
}

function decode(raw: Buffer): Line {
  const ending = raw.at(-1) === 10 ? (raw.at(-2) === 13 ? "\r\n" : "\n") : "";
  if (!isUtf8(raw)) return { raw, ending };
  let row: unknown;
  try {
    row = JSON.parse(raw.toString());
  } catch {
    return { raw, ending };
  }
  if (!isRecord(row) || Array.isArray(row)) return { raw, ending };
  if (
    !(
      "isBot" in row ||
      "taskRoot" in row ||
      (typeof row.ts === "string" && row.threadTs === row.ts)
    )
  )
    return { raw, row, ending };
  if ("isBot" in row && !("isMessagingBot" in row)) row.isMessagingBot = row.isBot;
  delete row.isBot;
  delete row.taskRoot;
  if (typeof row.ts === "string" && row.threadTs === row.ts) delete row.threadTs;
  return { raw: Buffer.from(JSON.stringify(row) + ending), row, ending };
}

interface Chunk extends Line {
  row: Record<string, unknown> & { text: string };
}

function isChunk(line: Line): line is Chunk {
  return (
    line.row?.user === "bot" &&
    line.row.isMessagingBot === true &&
    typeof line.row.ts === "string" &&
    typeof line.row.text === "string"
  );
}

export function repairLogLines(input: Buffer, reportAmbiguity: (detail: string) => void) {
  const output: Buffer[] = [];
  const humans = new Set<string>();
  let group: Chunk[] = [];
  let firstLine = 0;
  let merged: Record<string, unknown> = {};
  let ambiguous = 0;
  let lines = 0;
  let removed = 0;
  let separator: Line | undefined;
  function flush() {
    if (!group.length) return;
    const uncertain =
      group.length > 1 &&
      (group.slice(1).every((line, i) => line.row.text.startsWith(group[i]!.row.text)) ||
        group
          .slice(1)
          .some(
            ({ row }) =>
              row.attachments !== undefined &&
              !(Array.isArray(row.attachments) && !row.attachments.length),
          ));
    if (uncertain) {
      ambiguous++;
      reportAmbiguity(
        `keeping ambiguous group at lines ${firstLine}-${firstLine + group.length - 1}`,
      );
    }
    if (group.length === 1 || uncertain) {
      for (const line of group) output.push(line.raw);
    } else {
      if (group.map((line) => line.row.text).join("") !== merged.text)
        throw new Error("Folded text differs from input chunks");
      output.push(Buffer.from(JSON.stringify(merged) + group.at(-1)!.ending));
      removed += group.length - 1;
    }
    group = [];
  }
  for (let offset = 0; offset < input.length;) {
    const newline = input.indexOf(10, offset);
    const end = newline < 0 ? input.length : newline + 1;
    const line = decode(input.subarray(offset, end));
    offset = end;
    lines++;
    const row = line.row;
    if (
      row &&
      typeof row.user === "string" &&
      row.user !== "bot" &&
      !row.isMessagingBot &&
      !row.botId &&
      !row.appId &&
      !row.subtype &&
      typeof row.ts === "string" &&
      row.ts
    ) {
      const key = JSON.stringify(row);
      if (humans.has(key)) {
        removed++;
        if (group.length) separator ??= line;
        continue;
      }
      humans.add(key);
    }
    if (isChunk(line)) {
      if (group.length && appendMatchingBotChunk(separator ? { ...merged } : merged, line.row)) {
        if (!separator) {
          group.push(line);
          continue;
        }
        flush();
        output.push(separator.raw);
        removed--;
      }
      flush();
      firstLine = lines;
      merged = { ...line.row };
      group.push(line);
    } else {
      flush();
      output.push(line.raw);
    }
    separator = undefined;
  }
  flush();
  if (lines - removed !== output.length)
    throw new Error("Repaired line count differs from input minus removals");
  return { bytes: Buffer.concat(output), before: lines, after: output.length, ambiguous };
}

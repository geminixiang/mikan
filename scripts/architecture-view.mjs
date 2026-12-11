#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parse } from "smol-toml";

const cell = (text) => String(text).replaceAll("|", "\\|").replaceAll("\n", " ");
const code = (items) => items.map((item) => `\`${item}\``).join("<br>");

export function renderArchitecture(tomlText) {
  const map = parse(tomlText);
  const name = (id) =>
    id === map.composition_root
      ? `\`${id}\` (composition root)`
      : (map.blocks.find((block) => block.id === id)?.name ?? id);
  const lines = [
    "<!-- Generated from architecture.toml by `npm run architecture`; edit that file, not this one. -->",
    "",
    "# Architecture",
    "",
    "Each production file belongs to one block, and each block is the sole owner of its concepts.",
    "An arrow points from a consumer to the owner whose contract it uses, labelled with the concepts.",
    `Only \`${map.composition_root}\` may wire concrete implementations across blocks.`,
    "Every product block may use Infrastructure's contract; Infrastructure uses no product block.",
    `Only \`${map.config_reader}\` reads the process environment; other code receives typed configuration.`,
    "A planned operation grants no import.",
    "",
    "```mermaid",
    "flowchart LR",
  ];
  for (const block of map.blocks) {
    if (block.id !== "infrastructure") lines.push(`  ${block.id}[${block.name}]`);
  }
  for (const block of map.blocks) {
    for (const owner of block.consumes) {
      const concepts = map.concepts
        .filter((concept) => concept.owner === owner && concept.consumers.includes(block.id))
        .map((concept) =>
          concept.contract.length > 0 ? concept.name : `${concept.name} (planned)`,
        );
      const label = concepts.length > 0 ? [...new Set(concepts)].join(", ") : "no contract yet";
      lines.push(`  ${block.id} -->|${label}| ${owner}`);
    }
  }
  lines.push(
    "```",
    "",
    "## Blocks",
    "",
    "| Block | Sole owner of | Files |",
    "| --- | --- | --- |",
  );
  for (const block of map.blocks) {
    const files = block.files.length > 0 ? code(block.files) : "none yet";
    lines.push(`| ${cell(block.name)} | ${cell(block.owns)} | ${files} |`);
  }
  lines.push(
    "",
    "## Concepts",
    "",
    "| Concept | Owner | Bound scope | Consumers | Contract | Planned, not importable | Witness |",
    "| --- | --- | --- | --- | --- | --- | --- |",
  );
  for (const concept of map.concepts) {
    const consumers = concept.consumers.map(name).join(", ");
    const callerRole = concept.caller_role ? ` (${concept.caller_role})` : "";
    const witness = concept.approval ? `${concept.witness}; ${concept.approval}` : concept.witness;
    lines.push(
      `| ${cell(concept.name)} | ${cell(name(concept.owner))} | ${cell(concept.meaning)} | ${cell(consumers + callerRole)} | ${code(concept.contract) || "none yet"} | ${code(concept.planned ?? []) || "none"} | ${cell(witness)} |`,
    );
  }
  const allowances = map.allowances ?? [];
  if (allowances.length > 0) {
    lines.push(
      "",
      "## Allowances",
      "",
      "| Allowance | Block | Rule | Expires |",
      "| --- | --- | --- | --- |",
    );
    for (const allowance of allowances) {
      lines.push(
        `| ${allowance.id} | ${cell(name(allowance.block))} | ${allowance.rule} | ${allowance.expires} |`,
      );
    }
  }
  return `${lines.join("\n")}\n`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const view = renderArchitecture(readFileSync(`${root}architecture.toml`, "utf8"));
  if (process.argv.includes("--stdout")) process.stdout.write(view);
  else writeFileSync(`${root}docs/architecture.md`, view);
}

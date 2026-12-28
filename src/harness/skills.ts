import type {
  RuntimeRoots,
  MikanSkill,
  SkillDiagnostic,
  LoadSkillsResult,
  SkillPatterns,
  SkillScope,
} from "./types.js";
import type { Office } from "../office/types.js";
import { lstatSync, readdirSync, readFileSync, statSync, type Dirent } from "node:fs";
import { basename, dirname, join, matchesGlob, relative, sep } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { isRecord } from "../unknown-values.js";

import * as log from "../log.js";

function normalizePattern(pattern: string): string {
  return pattern.replace(/^\.\//, "").replace(/\/+$/, "");
}

function matchesPattern(directory: string, pattern: string, exact: boolean): boolean {
  const normalized = normalizePattern(pattern);
  return exact
    ? directory === normalized
    : directory === normalized || matchesGlob(directory, normalized);
}

function enabledByOverrides(directory: string, patterns: readonly string[]): boolean {
  const targets = (prefix: string) =>
    patterns.filter((pattern) => pattern.startsWith(prefix)).map((pattern) => pattern.slice(1));
  let enabled = !targets("!").some((pattern) => matchesPattern(directory, pattern, false));
  if (targets("+").some((pattern) => matchesPattern(directory, pattern, true))) enabled = true;
  if (targets("-").some((pattern) => matchesPattern(directory, pattern, true))) enabled = false;
  return enabled;
}

function conversationOverride(directory: string, patterns: readonly string[]): boolean | undefined {
  let enabled: boolean | undefined;
  for (const pattern of patterns) {
    const kind = pattern[0];
    if (kind !== "!" && kind !== "+" && kind !== "-") continue;
    if (matchesPattern(directory, pattern.slice(1), kind !== "!")) enabled = kind === "+";
  }
  return enabled;
}

export function resolveSkillEnabled(
  scope: SkillScope,
  directory: string,
  patterns: SkillPatterns,
): boolean {
  if (scope === "conversation") return enabledByOverrides(directory, patterns.conversation);
  return (
    conversationOverride(directory, patterns.conversation) ??
    enabledByOverrides(directory, patterns.global)
  );
}

function scopedSkills(
  root: string,
  scope: SkillScope,
  loaded: LoadSkillsResult["skills"],
  patterns: SkillPatterns,
) {
  return loaded
    .map((skill) => {
      const directory = relative(root, skill.baseDir).split(sep).join("/");
      return {
        ...skill,
        source: scope,
        directory,
        enabled: resolveSkillEnabled(scope, directory, patterns),
      };
    })
    .toSorted((a, b) => a.directory.localeCompare(b.directory));
}

interface LoadOfficeSkillsOptions {
  globalSkillsDir?: string;
  conversationSkillsDir: string;
  patterns: SkillPatterns;
}

export function loadOfficeSkills({
  globalSkillsDir,
  conversationSkillsDir,
  patterns,
}: LoadOfficeSkillsOptions) {
  const byName = new Map<string, MikanSkill>();
  const skippedSkillLinks: string[] = [];
  function loadScope(dir: string, scope: SkillScope) {
    const { skills, diagnostics } = loadSkillsFromDir({
      dir,
      rejectSymlinks: scope === "conversation",
    });
    for (const skill of scopedSkills(dir, scope, skills, patterns)) byName.set(skill.name, skill);
    if (scope !== "conversation") return;
    for (const diagnostic of diagnostics) {
      if (diagnostic.code !== "symlink") continue;
      log.logWarning("Skipping conversation skill entry (symlink)", diagnostic.path);
      skippedSkillLinks.push(diagnostic.path);
    }
  }
  if (globalSkillsDir) loadScope(globalSkillsDir, "global");
  loadScope(conversationSkillsDir, "conversation");
  return { skills: [...byName.values()], skippedSkillLinks };
}

export function loadMikanSkills(
  office: Office,
  paths: RuntimeRoots,
  patterns: SkillPatterns,
): { skills: MikanSkill[]; skippedSkillLinks: string[] } {
  const translatePath = (hostPath: string): string => {
    for (const [source, target] of [
      [office.skillsDir, paths.runtimeWorkspaceRoot],
      [office.workspace.skillsDir, paths.runtimeSharedRoot],
    ] as const) {
      if (hostPath === source || hostPath.startsWith(source + sep))
        return join(target, "skills", relative(source, hostPath));
    }
    throw Error("Skill path is outside mounted skill directories");
  };
  const loaded = loadOfficeSkills({
    globalSkillsDir: office.workspace.skillsDir,
    conversationSkillsDir: office.skillsDir,
    patterns,
  });
  return {
    skills: loaded.skills.map((skill) => ({
      ...skill,
      filePath: translatePath(skill.filePath),
      baseDir: translatePath(skill.baseDir),
    })),
    skippedSkillLinks: loaded.skippedSkillLinks.map(translatePath),
  };
}

const MAX_NAME_LENGTH = 64;

const MAX_DESCRIPTION_LENGTH = 1024;

interface Frontmatter {
  values: Record<string, string>;
  body: string;
}

export function parseFrontmatter(content: string): Frontmatter {
  const match = content.match(/^---\r?\n(?:([\s\S]*?)\r?\n)?---\r?\n?/);
  if (!match) return { values: {}, body: content };

  const body = content.slice(match[0].length);
  const raw = match[1] ?? "";
  if (!raw.trim()) return { values: {}, body };

  let parsed: unknown;
  try {
    parsed = parseYaml(raw);
  } catch {
    return { values: {}, body };
  }
  if (!isRecord(parsed)) return { values: {}, body };

  const values: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value === "string") values[key] = value.trim();
    else if (typeof value === "number" || typeof value === "boolean") values[key] = String(value);
  }
  return { values, body };
}

export function formatSkillFrontmatter(name: string, description: string): string {
  const body = stringifyYaml({ name, description }).trimEnd();
  return `---\n${body}\n---\n`;
}

export function validateSkill(name: string, description: string): string[] {
  const errors: string[] = [];
  if (name.length > MAX_NAME_LENGTH) {
    errors.push(`name exceeds ${MAX_NAME_LENGTH} characters (${name.length})`);
  }
  if (
    !/^[a-z0-9-]+$/.test(name) ||
    name.startsWith("-") ||
    name.endsWith("-") ||
    name.includes("--")
  ) {
    errors.push("name must be lowercase a-z, 0-9 and single hyphens, not at the edges");
  }
  if (description.length > MAX_DESCRIPTION_LENGTH) {
    errors.push(`description exceeds ${MAX_DESCRIPTION_LENGTH} characters (${description.length})`);
  }
  return errors;
}

export function describeSkillDocuments(
  documents: readonly { ref: string; text: string }[],
  conversation: string[],
) {
  const loaded: LoadSkillsResult = { skills: [], diagnostics: [] };
  for (const { ref, text } of documents) parseSkillDocument(ref, text, loaded);
  const byName = new Map<string, ReturnType<typeof scopedSkills>[number]>();
  for (const skill of scopedSkills("skills", "conversation", loaded.skills, {
    global: [],
    conversation,
  }))
    byName.set(skill.name, skill);
  const skills = [...byName.values()];
  return {
    skills: skills.map(({ name, description, enabled, directory, source }) => ({
      name,
      description,
      enabled,
      directory,
      source,
    })),
    prompt: {
      listed: skills.filter((s) => s.enabled && !s.disableModelInvocation).length,
      total: skills.length,
      chars: formatSkillsForPrompt(skills).length,
    },
  };
}
function parseSkillDocument(
  filePath: string,
  raw: string,
  { skills, diagnostics }: LoadSkillsResult,
): void {
  const { values, body } = parseFrontmatter(raw);
  const skillDir = dirname(filePath);
  const name = values.name || basename(skillDir);
  const description = values.description ?? "";

  if (!description.trim()) {
    diagnostics.push({ type: "warning", message: "description is required", path: filePath });
    return;
  }
  for (const error of validateSkill(name, description)) {
    diagnostics.push({ type: "warning", message: error, path: filePath });
  }

  skills.push({
    name,
    description,
    content: body.trim(),
    filePath,
    baseDir: skillDir,
    disableModelInvocation: values["disable-model-invocation"] === "true",
  });
}
function loadSkillFromFile(filePath: string, result: LoadSkillsResult): void {
  try {
    parseSkillDocument(filePath, readFileSync(filePath, "utf8"), result);
  } catch (error) {
    result.diagnostics.push({
      type: "warning",
      message: error instanceof Error ? error.message : "failed to parse skill file",
      path: filePath,
    });
  }
}

interface LoadSkillsFromDirOptions {
  dir: string;
  rejectSymlinks?: boolean;
}

export function loadSkillsFromDir(options: LoadSkillsFromDirOptions): LoadSkillsResult {
  const { dir } = options;
  const result: LoadSkillsResult = { skills: [], diagnostics: [] };
  if (options.rejectSymlinks === true && isSymlink(dir)) {
    result.diagnostics.push(symlinkDiagnostic(dir, "Skills directory is a symlink; skipped"));
  } else {
    walkSkills(dir, options, result);
  }
  return result;
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

function symlinkDiagnostic(
  path: string,
  message = "Skill entry is a symlink; skipped",
): SkillDiagnostic {
  return { type: "warning", code: "symlink", message, path };
}

function walkSkills(dir: string, root: LoadSkillsFromDirOptions, result: LoadSkillsResult): void {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  const rejectSymlinks = root.rejectSymlinks === true;
  const skillFile = entries.find(
    (entry) => entry.name === "SKILL.md" && isLike(dir, entry, "file"),
  );
  if (skillFile) {
    const path = join(dir, skillFile.name);
    if (rejectSymlinks && skillFile.isSymbolicLink())
      result.diagnostics.push(symlinkDiagnostic(path));
    else loadSkillFromFile(path, result);
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const fullPath = join(dir, entry.name);
    const directory = isLike(dir, entry, "directory");
    if (
      !directory &&
      !(dir === root.dir && entry.name.endsWith(".md") && isLike(dir, entry, "file"))
    )
      continue;
    if (rejectSymlinks && entry.isSymbolicLink())
      result.diagnostics.push(symlinkDiagnostic(fullPath));
    else if (directory) walkSkills(fullPath, root, result);
    else loadSkillFromFile(fullPath, result);
  }
}

function isLike(dir: string, entry: Dirent, kind: "file" | "directory"): boolean {
  const check = kind === "file" ? "isFile" : "isDirectory";
  if (entry[check]()) return true;
  if (!entry.isSymbolicLink()) return false;
  try {
    return statSync(join(dir, entry.name))[check]();
  } catch {
    return false;
  }
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function formatSkillsForPrompt(skills: MikanSkill[]): string {
  const visible = skills.filter(
    (skill) => !skill.disableModelInvocation && skill.enabled !== false,
  );
  if (visible.length === 0) return "";

  const groups = new Map<string, MikanSkill[]>();
  for (const skill of visible) {
    const dir = dirname(skill.baseDir);
    groups.set(dir, [...(groups.get(dir) ?? []), skill]);
  }
  const lines = [
    "\n\nThe following skills provide specialized instructions for specific tasks.",
    "Each line is `- <name>: <description>`; the skill's file is `<dir>/<name>/SKILL.md` unless the line names another file.",
    "Use the read tool to load a skill's file when the task matches its description.",
    "When a skill file references a relative path, resolve it against the skill directory (parent of SKILL.md / dirname of the path) and use that absolute path in tool commands.",
  ];
  for (const [dir, group] of groups) {
    lines.push("", `<available_skills dir="${escapeXml(dir)}">`);
    for (const skill of group) lines.push(formatSkillLine(skill, dir));
    lines.push("</available_skills>");
  }
  return lines.join("\n");
}

function formatSkillLine(skill: MikanSkill, dir: string): string {
  const conventionalFile = `${dir}/${skill.name}/SKILL.md`;
  const fileNote = skill.filePath === conventionalFile ? "" : ` (${escapeXml(skill.filePath)})`;
  return `- ${escapeXml(skill.name)}${fileNote}: ${escapeXml(skill.description)}`;
}

import type {
  RuntimeRoots,
  MikanSkill,
  SkillDiagnostic,
  LoadSkillsResult,
  SkillPatterns,
  SkillScope,
} from "./types.js";
import type { Office } from "../office/types.js";
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, matchesGlob, relative, sep } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { isRecord } from "../unknown-values.js";

import * as log from "../log.js";

function skippedSymlinkPaths(diagnostics: SkillDiagnostic[]): string[] {
  const skipped: string[] = [];
  for (const diagnostic of diagnostics) {
    if (diagnostic.code !== "symlink") continue;
    log.logWarning("Skipping conversation skill entry (symlink)", diagnostic.path);
    skipped.push(diagnostic.path);
  }
  return skipped;
}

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

export function loadOfficeSkills(options: LoadOfficeSkillsOptions): {
  skills: MikanSkill[];
  skippedSkillLinks: string[];
} {
  const byName = new Map<string, MikanSkill>();
  if (options.globalSkillsDir) {
    const loaded = loadSkillsFromDir({ dir: options.globalSkillsDir });
    for (const skill of scopedSkills(
      options.globalSkillsDir,
      "global",
      loaded.skills,
      options.patterns,
    ))
      byName.set(skill.name, skill);
  }
  const conversation = loadSkillsFromDir({
    dir: options.conversationSkillsDir,
    rejectSymlinks: true,
  });
  for (const skill of scopedSkills(
    options.conversationSkillsDir,
    "conversation",
    conversation.skills,
    options.patterns,
  ))
    byName.set(skill.name, skill);
  return {
    skills: [...byName.values()],
    skippedSkillLinks: skippedSymlinkPaths(conversation.diagnostics),
  };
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
  const rows = documents.flatMap((doc) => parseSkillDocument(doc.ref, doc.text).skills);
  const skills = [
    ...new Map(
      scopedSkills("skills", "conversation", rows, { global: [], conversation }).map((skill) => [
        skill.name,
        skill,
      ]),
    ).values(),
  ];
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
function parseSkillDocument(filePath: string, raw: string): LoadSkillsResult {
  const diagnostics: SkillDiagnostic[] = [];
  const { values, body } = parseFrontmatter(raw);
  const skillDir = dirname(filePath);
  const name = values.name || basename(skillDir);
  const description = values.description ?? "";

  if (!description.trim()) {
    diagnostics.push({ type: "warning", message: "description is required", path: filePath });
    return { skills: [], diagnostics };
  }
  for (const error of validateSkill(name, description)) {
    diagnostics.push({ type: "warning", message: error, path: filePath });
  }

  return {
    skills: [
      {
        name,
        description,
        content: body.trim(),
        filePath,
        baseDir: skillDir,
        disableModelInvocation: values["disable-model-invocation"] === "true",
      },
    ],
    diagnostics,
  };
}
function loadSkillFromFile(filePath: string): LoadSkillsResult {
  const diagnostics: SkillDiagnostic[] = [];
  try {
    return parseSkillDocument(filePath, readFileSync(filePath, "utf8"));
  } catch (error) {
    diagnostics.push({
      type: "warning",
      message: error instanceof Error ? error.message : "failed to parse skill file",
      path: filePath,
    });
    return { skills: [], diagnostics };
  }
}

interface LoadSkillsFromDirOptions {
  dir: string;
  rejectSymlinks?: boolean;
}

export function loadSkillsFromDir(options: LoadSkillsFromDirOptions): LoadSkillsResult {
  const rejectSymlinks = options.rejectSymlinks === true;
  if (rejectSymlinks && isSymlink(options.dir)) {
    return {
      skills: [],
      diagnostics: [
        {
          type: "warning",
          code: "symlink",
          message: "Skills directory is a symlink; skipped",
          path: options.dir,
        },
      ],
    };
  }
  return loadSkillsFromDirInternal(options.dir, true, rejectSymlinks);
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

function symlinkDiagnostic(path: string): SkillDiagnostic {
  return {
    type: "warning",
    code: "symlink",
    message: "Skill entry is a symlink; skipped",
    path,
  };
}

function loadSkillsFromDirInternal(
  dir: string,
  includeRootFiles: boolean,
  rejectSymlinks: boolean,
): LoadSkillsResult {
  const skills: LoadSkillsResult["skills"] = [];
  const diagnostics: SkillDiagnostic[] = [];
  if (!existsSync(dir)) return { skills, diagnostics };

  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return { skills, diagnostics };
  }

  const skillFile = entries.find((entry) => entry.name === "SKILL.md" && isFileLike(dir, entry));
  if (skillFile) {
    if (rejectSymlinks && skillFile.isSymbolicLink()) {
      diagnostics.push(symlinkDiagnostic(join(dir, skillFile.name)));
      return { skills, diagnostics };
    }
    return loadSkillFromFile(join(dir, skillFile.name));
  }

  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const fullPath = join(dir, entry.name);

    const directory = isDirectoryLike(dir, entry);
    if (!directory && !(includeRootFiles && entry.name.endsWith(".md") && isFileLike(dir, entry)))
      continue;
    if (rejectSymlinks && entry.isSymbolicLink()) {
      diagnostics.push(symlinkDiagnostic(fullPath));
      continue;
    }
    const result = directory
      ? loadSkillsFromDirInternal(fullPath, false, rejectSymlinks)
      : loadSkillFromFile(fullPath);
    skills.push(...result.skills);
    diagnostics.push(...result.diagnostics);
  }
  return { skills, diagnostics };
}

function isFileLike(
  dir: string,
  entry: { name: string; isFile(): boolean; isSymbolicLink(): boolean },
): boolean {
  if (entry.isFile()) return true;
  if (!entry.isSymbolicLink()) return false;
  try {
    return statSync(join(dir, entry.name)).isFile();
  } catch {
    return false;
  }
}

function isDirectoryLike(
  dir: string,
  entry: { name: string; isDirectory(): boolean; isSymbolicLink(): boolean },
): boolean {
  if (entry.isDirectory()) return true;
  if (!entry.isSymbolicLink()) return false;
  try {
    return statSync(join(dir, entry.name)).isDirectory();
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

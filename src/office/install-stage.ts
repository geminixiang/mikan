import { lstatSync, readdirSync, rmSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { pinDirectoryNoFollow, readTextFileNoFollowIfExists } from "../file-guards.js";
import * as log from "../log.js";
import { errorCode, isRecord } from "../unknown-values.js";
import { isOfficeKey } from "./index.js";

const stageRoot = ".mikan-install";
const stagePrefix = "stage-";
const claimFile = "claim.json";
const placeholderMode = 0o300;

function segments(directory: string) {
  if (directory === ".") return [];
  const parts = directory.split("/");
  return parts.every((part) => /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(part)) ? parts : undefined;
}
function descend(officeDir: string, parts: readonly string[]) {
  let dir = pinDirectoryNoFollow(officeDir);
  for (const part of parts) {
    try {
      const next = pinDirectoryNoFollow(dir.pathOf(part));
      dir.close();
      dir = next;
    } catch (error) {
      dir.close();
      throw error;
    }
  }
  return dir;
}

function releasePlaceholder(target: string) {
  try {
    const found = lstatSync(target, { throwIfNoEntry: false });
    if (found?.isDirectory() && (found.mode & 0o7777) === placeholderMode) rmdirSync(target);
  } catch {
    return;
  }
}

function releaseInterruptedClaim(root: string, dir: string) {
  const text = readTextFileNoFollowIfExists(join(dir, claimFile));
  if (!text || !lstatSync(join(dir, "candidate"), { throwIfNoEntry: false })) return;
  const claim: unknown = JSON.parse(text);
  if (!isRecord(claim) || !isOfficeKey(claim.office) || typeof claim.directory !== "string") return;
  const parts = segments(claim.directory);
  const { output } = claim;
  if (!parts || (output !== "node_modules" && output !== ".venv")) return;
  const project = descend(join(root, claim.office), parts);
  try {
    releasePlaceholder(project.pathOf(output));
  } finally {
    project.close();
  }
}
export function sweepInstallStages(root: string) {
  const base = join(root, stageRoot);
  let stages: string[];
  try {
    if (!lstatSync(base, { throwIfNoEntry: false })?.isDirectory()) return 0;
    stages = readdirSync(base, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith(stagePrefix))
      .map((entry) => entry.name);
  } catch (error) {
    log.logWarning("Install stages could not be listed", errorCode(error) ?? "unknown error");
    return 0;
  }
  let removed = 0;
  for (const name of stages) {
    const dir = join(base, name);
    try {
      releaseInterruptedClaim(root, dir);
    } catch (error) {
      const reason = errorCode(error) ?? "unreadable claim";
      log.logWarning("Interrupted install claim was not released", `${name}: ${reason}`);
    }
    try {
      rmSync(dir, { recursive: true, force: true });
      removed++;
    } catch (error) {
      const reason = errorCode(error) ?? "unknown error";
      log.logWarning("Install stage could not be removed", `${name}: ${reason}`);
    }
  }
  return removed;
}

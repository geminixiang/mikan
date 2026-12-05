import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));

function headingAnchors(file: string): Set<string> {
  const text = readFileSync(join(repositoryRoot, file), "utf8");
  const headings = [...text.matchAll(/^#{1,6} (.+)$/gm)].map(([, heading = ""]) =>
    heading
      .trim()
      .toLowerCase()
      .replace(/[`*_]/g, "")
      .replace(/[^\p{L}\p{N}\- ]/gu, "")
      .replaceAll(" ", "-"),
  );
  const ids = [...text.matchAll(/id="([^"]+)"/g)].map(([, id = ""]) => id);
  return new Set([...headings, ...ids]);
}

export function missingTarget(target: string, fragment: string | undefined): string | undefined {
  if (!existsSync(join(repositoryRoot, target))) return "missing file";
  if (fragment && target.endsWith(".md") && !headingAnchors(target).has(fragment)) {
    return "missing anchor";
  }
  return undefined;
}

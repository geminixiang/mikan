import { readFileSync } from "node:fs";

export function readMikanEnvFile(file: string): Record<string, string> {
  const env: Record<string, string> = Object.create(null);
  for (const line of readFileSync(file, "utf8").split("\n").toReversed()) {
    const trimmed = line.trim();
    const eq = trimmed.indexOf("=");
    if (eq <= 0 || trimmed.startsWith("#")) continue;
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim();
    const quoted =
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")));
    env[key] ??= quoted ? value.slice(1, -1) : value;
  }
  return env;
}

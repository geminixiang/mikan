import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { repositoryRoot } from "./doc-targets.js";

const slackIdShape = /\b[ABCDGTUW][A-Z0-9]{8,10}\b/g;
const slackHost = /\b([a-z0-9-]+)\.slack\.com\b/g;
const slackServiceHosts = new Set(["api", "app", "files", "hooks", "status", "acme", "example"]);
const binaryFile = /\.(png|jpe?g|gif|ico|woff2?|pdf)$|(^|\/)package-lock\.json$/;
const notAnId: Record<string, string> = {
  THREAD001: "a Discord thread label in src/test/discord-context.test.ts, not a Slack ID",
};

function isPlaceholderId(id: string): boolean {
  const body = id.slice(1);
  return (
    body === "0123456789" ||
    /^\d+$/.test(body) ||
    /^[A-Z]+$/.test(body) ||
    /(.)\1{3}/.test(body) ||
    id in notAnId
  );
}

function realLookingIdentifiers(text: string): string[] {
  const ids = [...text.matchAll(slackIdShape)]
    .map(([id]) => id)
    .filter((id) => !isPlaceholderId(id));
  const hosts = [...text.matchAll(slackHost)]
    .filter(([, name = ""]) => !slackServiceHosts.has(name))
    .map(([host]) => host);
  return [...ids, ...hosts];
}

function trackedTextFiles(): string[] {
  return execFileSync("git", ["ls-files"], { cwd: repositoryRoot, encoding: "utf8" })
    .trim()
    .split("\n")
    .filter((file) => file !== "" && !binaryFile.test(file));
}

describe("public repository placeholders", () => {
  test("recognizes real-looking Slack IDs and workspace hosts, not placeholders or words", () => {
    const real = ["C08", "QX4", "7RTL"].join("");
    expect(realLookingIdentifiers(`posted in ${real}`)).toEqual([real]);
    expect(realLookingIdentifiers(`<@U${real.slice(1)}> said`)).toEqual([`U${real.slice(1)}`]);
    const host = ["some-team", "slack", "com"].join(".");
    expect(realLookingIdentifiers(`https://${host}/archives/C0123456789/p1`)).toEqual([host]);
    expect(
      realLookingIdentifiers(
        "C0123456789 U0AAAAAA1 U0000000001 T0123456789 ANTHROPIC DEPRECATED https://acme.slack.com https://api.slack.com/apps OPENAI_API_KEY",
      ),
    ).toEqual([]);
  });

  test("tracked files name no real Slack workspace, channel, user, or app", () => {
    const files = trackedTextFiles();
    expect(files.length).toBeGreaterThan(500);
    const found = files.flatMap((file) =>
      realLookingIdentifiers(readFileSync(join(repositoryRoot, file), "utf8")).map(
        (identifier) => `${file}: ${identifier}`,
      ),
    );
    expect(
      found,
      "This repository is public: write C0123456789, U0123456789, T0123456789, or acme.slack.com. If the match is a word, add it to notAnId with the reason.",
    ).toEqual([]);
  });
});

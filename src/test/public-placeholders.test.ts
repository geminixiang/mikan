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
  const discordLinks = text.matchAll(
    /\bdiscord(?:app)?\.com\/channels\/(?:@me|\d{17,20})(?:\/\d{17,20}){1,2}(?!\d)/gi,
  );
  const snowflakes = [
    ...Array.from(text.matchAll(/<(?:@[!&]?|#)(\d{17,20})>/g), (match) => match[1] ?? ""),
    ...Array.from(discordLinks).flatMap(([link]) => link.match(/\d{17,20}/g) ?? []),
  ].filter((id) => !"12345678901234567890".startsWith(id) && !/^(\d)\1+$/.test(id));
  const githubNodes = text.match(/\b(?:PR|I|IC|DC|D|R|U|RE)_k[gw][A-Za-z0-9_-]{8,}/g) ?? [];
  return [...ids, ...hosts, ...snowflakes, ...githubNodes];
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

  test("flags Discord snowflakes in links and mentions without treating every number as an ID", () => {
    const snowflake = ["82473", "61903", "75410", "952"].join("");
    for (const mention of [
      `<@${snowflake}>`,
      `<@!${snowflake}>`,
      `<@&${snowflake}>`,
      `<#${snowflake}>`,
    ]) {
      expect(realLookingIdentifiers(mention)).toEqual([snowflake]);
    }
    expect(realLookingIdentifiers(`https://discord.com/channels/@me/${snowflake}`)).toEqual([
      snowflake,
    ]);
    expect(
      realLookingIdentifiers(
        `https://discord.com/channels/123456789012345678/${snowflake}/${snowflake}`,
      ),
    ).toEqual([snowflake, snowflake]);
    expect(realLookingIdentifiers(`duration ${snowflake} ns; <@123456789012345678>`)).toEqual([]);
  });

  test("flags opaque GitHub node IDs without treating public repository URLs as private", () => {
    const nodeId = ["PR_", "kwDO", "AbCdEf1234"].join("");
    expect(realLookingIdentifiers(`node_id: ${nodeId}`)).toEqual([nodeId]);
    expect(realLookingIdentifiers("https://github.com/acme/example/pull/123")).toEqual([]);
  });

  test("tracked files use placeholders for platform identifiers so examples do not identify users or conversations", () => {
    const files = trackedTextFiles();
    expect(files.length).toBeGreaterThan(500);
    const found = files.flatMap((file) =>
      realLookingIdentifiers(readFileSync(join(repositoryRoot, file), "utf8")).map(
        (identifier) => `${file}: ${identifier}`,
      ),
    );
    expect(
      found,
      "Public examples must not identify actual users, workspaces, or repository objects: use synthetic IDs and example hosts.",
    ).toEqual([]);
  });
});

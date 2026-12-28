import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { repositoryRoot } from "./doc-targets.js";

test("rendered docs resolve fragments on the linked page and require published files", () => {
  const cwd = mkdtempSync(join(tmpdir(), "docs-links-"));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  const site = join(cwd, "site-dist");
  mkdirSync(join(site, "ja"), { recursive: true });
  writeFileSync(
    join(site, "index.html"),
    '<link rel="canonical" href="https://example.com/"><h2 id="例">Example</h2>',
  );
  const check = (html: string) => {
    writeFileSync(join(site, "ja/index.html"), html);
    return spawnSync(process.execPath, [join(repositoryRoot, "scripts/check-docs-links.mjs")], {
      cwd,
      encoding: "utf8",
    });
  };
  const broken = check(`
    <h2 id="removed">Removed</h2>
    <a href="https://example.com/#removed">Other page</a>
    <a href="#例">Here</a>
    <a href="/missing/">Page</a>
    <a href="/ja.md">Markdown</a>
    <button data-markdown-url="/copy.md">Copy</button>
    <img src="logo.png" srcset="logo.png 1x ,logo-large.png 2x">
  `);
  expect(broken.status).toBe(1);
  for (const link of [
    "https://example.com/#removed",
    "#例",
    "/missing/",
    "/ja.md",
    "/copy.md",
    "logo.png",
    "logo-large.png",
  ]) {
    expect(broken.stderr).toContain(`/ja/: ${link}`);
  }
  writeFileSync(join(site, "ja.md"), "# Example");
  writeFileSync(join(site, "ja/logo.png"), "image");
  const valid = check(`
    <a href="../?q=test#%E4%BE%8B">Other page</a>
    <a href="#top">Top</a><a id="here" href="#here">Here</a>
    <a href="https://outside.example/missing/">External</a>
    <a href="/ja.md">Markdown</a>
    <img src="logo.png" srcset="data:image/png;base64,AAAA 1x, logo.png 2x">
  `);
  expect(valid.status, valid.stderr).toBe(0);
});

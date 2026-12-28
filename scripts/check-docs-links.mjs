import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { parse } from "parse5";

const root = "site-dist";
const files = new Set();
const pages = new Map();

function readPage(file) {
  const ids = new Set();
  const links = new Set();
  let canonical;
  function visit(node) {
    for (const { name, value } of node.attrs ?? []) {
      if (name === "id" || (node.tagName === "a" && name === "name")) ids.add(value);
      if (node.tagName === "a" && name === "href") links.add(value);
      if (node.tagName === "img" && name === "src") links.add(value);
      if (name === "data-markdown-url") links.add(value);
      if (name === "srcset") {
        for (const entry of value.split(/,\s+|\s+[\d.]+[wx]\s*,/)) {
          links.add(entry.trim().split(/\s+/)[0]);
        }
      }
      if (node.tagName === "link" && name === "rel" && value === "canonical") {
        canonical = node.attrs.find((attr) => attr.name === "href")?.value;
      }
    }
    for (const child of node.childNodes ?? []) visit(child);
  }
  visit(parse(readFileSync(file, "utf8")));
  return { ids, links, canonical };
}

for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
  if (!entry.isFile()) continue;
  const file = join(entry.parentPath, entry.name);
  const path = "/" + relative(root, file).split(sep).join("/");
  files.add(path);
  if (path.endsWith(".html")) pages.set(path, readPage(file));
}

const home = URL.parse(pages.get("/index.html")?.canonical);
if (!home) throw Error("Expected a canonical site URL in site-dist/index.html");

function problem(base, link) {
  const url = URL.parse(link, base);
  if (!url) return "invalid URL";
  if (url.origin !== home.origin) return;
  const path = decodeURIComponent(url.pathname);
  const file = files.has(path) ? path : path.replace(/\/?$/, "/index.html");
  if (!files.has(file)) return "missing file";
  const page = pages.get(file);
  const fragment = decodeURIComponent(url.hash.slice(1));
  if (page && fragment && fragment.toLowerCase() !== "top" && !page.ids.has(fragment))
    return "missing anchor";
}

for (const [file, page] of pages) {
  const path = file.replace(/\/index\.html$/, "/");
  const base = new URL(path, home);
  for (const link of page.links) {
    const error = problem(base, link);
    if (!error) continue;
    console.error(`${path}: ${link} (${error})`);
    process.exitCode = 1;
  }
}
console.log(`Checked links in ${pages.size} rendered pages.`);

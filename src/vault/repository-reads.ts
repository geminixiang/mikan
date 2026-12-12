import { createHash } from "node:crypto";
import {
  binaryText,
  fields,
  match,
  page,
  plan,
  positive,
  record,
  refused,
  text,
} from "./read-contract.js";
function path(v: unknown) {
  const p = match(v, /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/);
  if (
    p.length > 512 ||
    p.split("/").some((x) => x === "." || x === ".." || x.toLowerCase() === ".git")
  )
    return refused();
  return p;
}
function searchTerm(full: string, input: unknown) {
  const term = match(fields(input, "term").term, /^[A-Za-z0-9_]{1,64}$/);
  if (/^(and|or|not)$/i.test(term)) return refused();
  return `${term} repo:${full}`;
}
// All three constructor arguments are host-bound discovery results, never search qualifiers from the model.
export function repositoryReads(owner: string, repo: string, commit: string) {
  match(owner, /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/);
  match(repo, /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}$/);
  match(commit, /^[a-f0-9]{40}$/);
  const full = `${owner}/${repo}`;
  function issue(r: Record<string, unknown>, number: number, kind: "issues" | "pull") {
    if (r.number !== number || r.html_url !== `https://github.com/${full}/${kind}/${number}`)
      return refused();
    return { number, title: text(r.title), state: match(r.state, /^(open|closed)$/) };
  }
  return {
    issue(meta: unknown, input: unknown) {
      const issueNumber = positive(fields(input, "number").number);
      return plan("github.get_issue", meta, { owner, repo, issueNumber }, (r) =>
        issue(r, issueNumber, "issues"),
      );
    },
    pull(meta: unknown, input: unknown) {
      const pullNumber = positive(fields(input, "number").number);
      return plan("github.get_pull_request", meta, { owner, repo, pullNumber }, (r) =>
        issue(r, pullNumber, "pull"),
      );
    },
    changes(meta: unknown, input: unknown) {
      const pullNumber = positive(fields(input, "number").number);
      return plan(
        "github.list_pull_request_files",
        meta,
        { owner, repo, pullNumber, page: 1, perPage: 50 },
        (r) => ({
          files: page(r.files, (v) => ({
            path: path(v.filename),
            status: match(v.status, /^(added|removed|modified|renamed|copied|changed|unchanged)$/),
          })),
        }),
      );
    },
    file(meta: unknown, input: unknown) {
      const file = path(fields(input, "path").path);
      return plan(
        "github.get_file_contents",
        meta,
        { owner, repo, path: file, ref: commit },
        (r) => {
          if (
            r.path !== file ||
            r.type !== "file" ||
            r.encoding !== "base64" ||
            typeof r.size !== "number" ||
            !Number.isSafeInteger(r.size) ||
            r.size < 0 ||
            r.size > 8192 ||
            typeof r.content_base64 !== "string" ||
            r.content_base64.length > 10924
          )
            return refused();
          const b = Buffer.from(r.content_base64, "base64");
          if (
            b.length !== r.size ||
            b.toString("base64") !== r.content_base64 ||
            createHash("sha1").update(`blob ${b.length}\0`).update(b).digest("hex") !== r.sha
          )
            return refused();
          const s = new TextDecoder("utf-8", { fatal: true }).decode(b);
          if (binaryText(s)) return refused();
          return { path: file, ref: commit, text: text(s, 8192) };
        },
      );
    },
    issues(meta: unknown, input: unknown) {
      return plan(
        "github.search_issues_and_pull_requests",
        meta,
        { query: searchTerm(full, input), perPage: 50, page: 1 },
        (r) => ({
          items: page(r.items, (v) =>
            issue(v, positive(v.number), v.pull_request ? "pull" : "issues"),
          ),
        }),
      );
    },
    code(meta: unknown, input: unknown) {
      return plan(
        "github.search_code",
        meta,
        { query: searchTerm(full, input), perPage: 50, page: 1 },
        (r) => ({
          files: page(r.items, (v) => {
            if (record(v.repository).full_name !== full) return refused();
            return { path: path(v.path), sha: match(v.sha, /^[a-f0-9]{40}$/) };
          }),
        }),
      );
    },
  };
}

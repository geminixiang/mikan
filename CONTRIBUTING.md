# Contributing to mikan

This is the one page of working rules. A rule a check can hold is a test instead of a line here; the safety rules are in [AGENTS.md](AGENTS.md).

## Development setup

Requires `Node.js >=24.15.0`. See the [CI workflow](.github/workflows/ci.yml) for the host and container-engine test matrices. The Slack E2E workflow takes one host version per manual run.

```bash
git clone https://github.com/geminixiang/mikan.git
cd mikan
npm install
npm run build
```

For a fresh local installation, run the [setup wizard](README.md#quick-start) in a terminal under a dedicated development account. State lives in `~/.mikan` even when you specify a different workspace. Use the same new workspace path for setup and startup:

```bash
./dist/main.js onboard ~/mikan-dev-workspace
./dist/main.js --env-file ~/.mikan/mikan.env ~/mikan-dev-workspace
```

## Checks

```bash
npm run lint          # oxlint
npm run fmt:check     # oxfmt (npm run fmt fixes)
npm run knip          # unused dependencies and exports
npm run build         # clean dist/, type check, emit
npm run typecheck     # tsgo over src/ and e2e/
npm test              # unit and integration tests (vitest)
npm run duplication   # duplicated code
npm run docs:build    # build the site and check rendered links and anchors
```

Tests live in `src/test/`; add or update one for any behavior change, and write a failing reproduction first. Tool configuration lives in `.config/`; the build config is `src/tsconfig.build.json`. Husky's pre-commit hook runs lint, format check, knip, build, and tests, so a commit fails as CI would; fix the cause instead of passing `--no-verify`.

E2E tests (`npm run test:e2e`, `npm run test:e2e:slack`) hit real platforms and need owner approval and a dedicated workspace; see [`src/content/docs/slack-qa-test-plan.md`](src/content/docs/slack-qa-test-plan.md).

## Architecture

[Architecture overview](docs/architecture.md) describes the main blocks, data flow, and isolation boundaries. Add tests at the affected boundary when behavior changes. Use the [current decision index](docs/adr/README.md) for rationale. When a decision changes, update its callers and remove obsolete instructions rather than leaving conflicting guidance.

### Keep instructions current

Document a behavior where people look for it. Link to its owner instead of copying a configuration table, test inventory or release status. When behavior changes, update its guide, translations and affected decisions in the same change. The [2.0 checklist](docs/2.0.md) alone records release readiness.

Run `node scripts/docs-impact.mjs HEAD` for a working-tree change, or pass a base commit for a branch. The PR summary suggests unchanged guides that mention changed paths and translations sharing a page name. These are review hints, not proof of drift. Check what users can actually do, not just whether a link resolves. No documentation edit is required for an internal change that leaves instructions accurate.

`npm test -- src/test/doc-references.test.ts src/test/doc-facts.test.ts` checks repository links, accepted decisions, command names and the required Node version. Use `npm run docs:build` to validate the rendered pages offline. External URLs and the meaning of prose still need review.

## Design rules

- mikan delivers the model the best information about a task and the tools, with credentials, the task needs, and leaves judgement to the model. Code that judges for the model (relevance filters, traversal limits, ranking rules) needs a measured failure that better information or a model-driven tool cannot fix.
- Keep object shapes stable: write `field: condition ? value : undefined` when absent and `undefined` are equivalent; keep a conditional spread only where the property must be absent.
- Use a named options interface when a signature spans several lines; call the underlying function instead of adding a pass-through helper.
- Check preconditions first and return or throw early; use EAFP when check-then-act would race or duplicate expensive work. For subprocesses, handle both the startup `error` event and exit.
- Delegate session and agent semantics to public `pi-durable` interfaces. Where Pi lacks a public hook, document the small local exception, verify it against Pi's behavior, and remove it once upstream exposes the capability.
- Treat files whose format Pi defines, such as `models.json`, as Pi's schema; add no mikan-only field.
- Call models through pi-ai `Models` built from the daemon's `models.json`; a provider URL, model ID, or API key variable in code ties a feature to one vendor.
- Design for an outside user with any one provider key and for a private deployment behind its own gateway, through the same generic configuration.
- Write state that must not be partially visible with `atomicWritePrivateFile`.
- Name the need a comment would explain in a file or function instead.
- Solve the requested problem with the simplest design; leave unrelated behavior unchanged and add no speculative abstraction.

## Guards

Source guards live in `src/test/source-guards.*.test.ts` and the contract tests beside them, each with its reason. When a guard fails, follow the owner or budget it names; change a guard only with a recorded reason. When you give a fact an owner, add the guard and keep only the reason in prose.

### Changing a 2.x compatibility example

Keep the examples in `src/test/compatibility-v2.test.ts` passing without editing them for ordinary refactors. If the contract suite or its checker must change, stage a new `docs/adr/<number>-<name>.md` with nonempty `## Compatibility`, `## Migration`, `## Rollback` and `## Evidence` sections, plus `CHANGELOG.md` in the same commit. Explain the old and new behavior, who is affected, alternatives, upgrade and restoration steps, and observed results. Include `## Removal condition` as for other ADRs. A record is not permission to break 2.x. See [ADR 0039](docs/adr/0039-stable-2x-contract.md).

Run `node scripts/check-contract-change.mjs` to inspect the index or pass a full base commit SHA to compare that commit to HEAD. Run `npm test -- src/test/compatibility-v2.test.ts src/test/contract-change.test.ts` to check the behavior and the decision rule.

## Boundaries

- This repository is public. Commits, docs, tests, issues, PRs, and release notes use placeholders such as `acme` and `example.com` for real organizations, people, hosts, and platform IDs; `src/test/public-placeholders.test.ts` checks the identifiers it can.
- When a request turns out to need a design change, such as a new setting, a schema field, or changed behavior, record the options and the choice in the commit or an ADR. Before retiring a credential or dependency, list every reader.
- Before a real Slack E2E run, follow `docs/testing/slack-e2e.md`: another daemon on the same Slack app silently answers instead.
- Treat review comments from bots and review agents as evidence: fix those that identify a real bug, contract gap, security issue, or rule violation, and give a one-line reason for each one you decline.

## Submitting changes

1. Open an issue first for non-trivial work so we can agree on the approach.
2. Fork, branch, and open a PR against `main`. Keep PRs focused on one concern.
3. Reference the issue in the PR body and describe what you tested.
4. CI must pass before merge.

Commits follow [Conventional Commits](https://www.conventionalcommits.org/) loosely: `type(scope): summary`, imperative mood, under about 72 characters.

## Reporting bugs

Open an issue using the bug-report template. Include the mikan version (`mikan --version`), Node version, sandbox mode, and the smallest reproduction you can manage. Redact tokens before pasting logs.

## Code of conduct

Be respectful. Disagreements about technical direction are welcome; personal attacks are not. Maintainers may close or lock threads that violate this.

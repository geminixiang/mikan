# Contributing to mikan

This is the one page of working rules. A rule a check can hold is a test instead of a line here; the safety rules are in [AGENTS.md](AGENTS.md).

## Development setup

Requires Node.js >= 24.15.0.

```bash
git clone https://github.com/geminixiang/mikan.git
cd mikan
npm install
npm run build
```

To run mikan locally against your own working directory:

```bash
./dist/main.js --state-dir=~/.mikan-dev /path/to/workspace
```

Set the platform tokens you need before launching; see the [README](README.md#quick-start) for the env-var list.

## Checks

Run `npm run test:local` to verify the daemon, OCI workspace, Vault and GitHub egress locally. It requires a running Docker engine on a Unix socket, a checkout visible to Docker, and the `docker.io/library/debian:trixie-slim` image already present. The command uses disposable state and synthetic platform responses. It exercises daemon startup and shutdown, then runs the relevant OCI and Vault suites, including grant and revocation scenarios. It requires no platform accounts.

Run `npm run test:local:multiuser` for the faster multiuser scenarios. They use a simulated Slack socket and Web API, synthetic OpenConnector accounts, and disposable Office state. The suite checks two users' DM admission and reply routing, shared versus private Office access, and revocation of one owner's grant while another owner's grant stays usable. It runs without Docker or a Slack account. To rerun one scenario, pass a Vitest name filter, for example `npm run test:local:multiuser -- -t "two Slack users"`. Use `npm run test:local` for live OCI checks.

Use `mikan lab start` to start a foreground, disposable CLI lab. In another terminal, copy the socket path printed by the lab and run `mikan lab --socket <path> --as alice open`. Use the returned session ID with `send <session> <text>`, `attach <session> --follow`, or `github <session>`. Repeat as `bob` to try a separate private session. The lab operator can switch synthetic identities and run `forget` to retire that identity's GitHub grant or `revoke` to remove its lab access. Ctrl-C on the foreground server shuts it down and clears its state.

The lab keeps fixture transcripts in memory and uses Mikan's GitHub broker with a synthetic upstream. It uses a Unix socket in a private temporary directory and never starts the production daemon. Run `npm run test:e2e:lab` for the cross-process CLI scenario. Use the multiuser suite for actual Slack intake and Vault integration checks.

```bash
npm run lint          # oxlint
npm run fmt:check     # oxfmt (npm run fmt fixes)
npm run knip          # unused dependencies and exports
npm run build         # clean dist/, type check, emit
npm run typecheck     # tsgo over src/ and e2e/
npm test              # unit and integration tests (vitest)
npm run duplication   # duplicated code
npm run docs:build    # documentation site
```

Tests live in `src/test/`; add or update one for any behavior change, and write a failing reproduction first. Tool configuration lives in `.config/`; the build config is `src/tsconfig.build.json`. Husky's pre-commit hook runs lint, format check, knip, build, and tests, so a commit fails as CI would; fix the cause instead of passing `--no-verify`.

E2E tests (`npm run test:e2e`, `npm run test:e2e:slack`) hit real platforms and need owner approval and a dedicated workspace; see [`src/content/docs/slack-qa-test-plan.md`](src/content/docs/slack-qa-test-plan.md).

## Architecture

[Architecture overview](docs/architecture.md) describes the main blocks, data flow, and isolation boundaries. Add tests at the affected boundary when behavior changes. ADRs in `docs/adr/` record consequential decisions.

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

# mikan

Multi-platform AI coding agent for Slack, Telegram, Discord, and GitHub (`@geminixiang/mikan`).

## Core idea

mikan is a thin layer over three foundations: pi-durable is the agent runtime, OpenConnector provides tools with credentials, and an OCI container is the sandbox. mikan connects them to chat platforms.

A model completes a task when it has the best information about it and the tools, with credentials, the task needs. mikan's job is to deliver both and leave the judgement to the model: what is relevant, what to read next, when it has enough. Code that makes that judgement for the model, such as relevance filters, traversal limits, or ranking rules, is complexity a design must justify with a measured failure that better information or a tool the model drives cannot fix. Review every design against this first.

## Guards

A rule a check can hold is a test, not a line here: `src/test/source-guards.*.test.ts` and the contract tests beside them, each carrying its reason. When a guard fails, follow the owner or budget it names; change a guard only with a recorded reason. When you give a fact an owner, or write a rule a check could hold, add the guard and keep only the reason in prose.

## Design rules

- Keep object shapes stable: write `field: condition ? value : undefined` when absent and `undefined` are equivalent, and keep a conditional spread only where the property must be absent, such as for an `in` check.
- Put shared exported types in the module's `types.ts`. Use a named options interface when a signature spans several lines or crosses a module boundary; call the underlying function instead of adding a pass-through helper.
- Check preconditions first and return or throw early, keeping the happy path unnested; use EAFP when check-then-act would race or duplicate expensive work. For subprocesses, handle both the startup `error` event and exit, and keep the command or path in the error, because a missing executable otherwise escapes as an unhandled error.
- Delegate session and agent semantics to public `pi-durable` interfaces so mikan upgrades with Pi; a copy of Pi internals breaks on upgrade. Where Pi lacks a public hook, document the small local exception, verify it against native Pi behavior, and remove it once upstream exposes the capability.
- Treat files whose format Pi defines, such as `models.json`, as Pi's schema: reach a new need through a field Pi already documents (a built-in provider given only `baseUrl` and `apiKey` is Pi's proxy override), and add no mikan-only field. Where mikan's reader lags Pi, close the gap by matching Pi's behavior.
- Call models through pi-ai `Models`, built from the daemon's `models.json`: a classifier comes from pi-ai's built-in catalog, picked by which provider has a key, and generated text comes from the office's resolved `settings.json` model. A provider URL, model ID, or API key variable in code ties a feature to one vendor and leaves it outside the operator's routing.
- Design for two audiences, because the repository is public: an outside user with any one provider key, and a private deployment behind its own gateway. The private case is reached through the same generic configuration, never through code or settings shaped around one service.
- Derive office paths and vault keys from an `Office` value, never from raw platform conversation IDs (ADRs 0003–0005). Keep credential and mount isolation intact across sandbox backends, set secret file permissions explicitly, and write state that must not be partially visible with `atomicWritePrivateFile`.
- Name the need a comment would explain in a file or function instead; the urge to comment signals a split responsibility or unclear name.
- Solve the requested problem with the simplest design. Leave unrelated behavior unchanged, add no speculative abstraction or compatibility layer, and state consequential compatibility changes in the report.

## Boundaries

- This repository is public. Commits, docs, tests, issues, PRs, and release notes use placeholders such as `C0123456789`, `acme`, and `example.com` in place of real organizations, customers, people, hosts, and platform IDs or links; describe production evidence without identifiers.
- Other agents may share this checkout. Stage explicit paths for your own changes, and compare against a commit with `git worktree add`. `git add -A`, `git add .`, `git stash`, `git checkout .`, `git reset --hard`, and `git clean` capture or discard work you did not make.
- When a request turns out to need a design change, such as a new setting, a schema field, or changed behavior, record the options and the choice in the commit or an ADR; a published release cannot be taken back. Before retiring a credential or dependency, list every reader, including raw `fetch` calls and direct env reads.
- The owner approves what reaches outside the repository: production changes, spending, credentials, real-platform E2E, UI automation, and messages to people. Use the access path the owner requests. Before a real Slack E2E run, follow `docs/testing/slack-e2e.md`: another daemon on the same Slack app silently answers instead.
- Treat review comments from bots and review agents as evidence: fix those that identify a real bug, contract gap, security issue, or violation of these rules, and give a one-line reason for each one you decline.

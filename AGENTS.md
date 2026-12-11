# mikan

Working rules: [CONTRIBUTING.md](CONTRIBUTING.md). Architecture: [docs/architecture.md](docs/architecture.md), generated from `architecture.toml`. Decisions: `docs/adr/`.

## Safety rules

1. **Isolate shared-checkout work.** Other agents may share this checkout. Stage explicit paths for your own changes and compare against a commit with `git worktree add`; `git add -A`, `git add .`, `git stash`, `git checkout .`, `git reset --hard`, and `git clean` capture or discard work you did not make.
2. **Never expose credentials.** Do not print, log, commit, or paste a credential value, and do not call a service with someone else's token.
3. **Obtain owner approval for external actions.** The owner approves anything that reaches outside the repository: production changes, releases and publishing, spending, credentials, real-platform E2E, UI automation, and messages to people. Use the access path the owner requests.

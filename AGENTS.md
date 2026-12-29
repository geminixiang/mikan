# mikan

Working rules: [CONTRIBUTING.md](CONTRIBUTING.md). Architecture overview: [docs/architecture.md](docs/architecture.md). When behavior changes, [check affected guides](CONTRIBUTING.md#keep-instructions-current). For design changes, check the [current decisions](docs/adr/README.md). For release or cutover, check [2.0 gates](docs/2.0.md).

## Product shape

Decided by the owner on 2026-12-24 and confirmed on 2026-12-27. Build on it; do not reopen it or propose the opposite.

- **DM: your computer, your account.** Edit, push and open pull requests as yourself.
- **Channel: a shared computer and shared reading.** By default a channel uses only the team access an operator bound to it, such as a read-only GitHub App.
- **Channel work that needs a personal account continues in the requester's DM.** They confirm there, and they choose whether to post the result back.
- **Mikan is a framework.** These are defaults, not prohibitions. The sandbox is an ordinary computer: do not intercept or rewrite native tools, and do not stop someone who chooses to sign in there. Fixed boundaries are few: never act as another person, never expose credentials the host keeps, never repeat a write whose outcome is unknown.
- **Before adding a feature, check its fit.** Trace the existing flow, identify who owns the state and which behavior must stay intact, then extend that path where possible. If the request conflicts with a decision, explain the original rationale, new evidence and recommendation first.
- Before adding a restriction, name whom it protects and what breaks without it. If you cannot, leave it out.

## Safety rules

1. **Isolate shared-checkout work.** Other agents may share this checkout. Stage explicit paths for your own changes and compare against a commit with `git worktree add`; `git add -A`, `git add .`, `git stash`, `git checkout .`, `git reset --hard`, and `git clean` capture or discard work you did not make.
2. **Never expose credentials.** Do not print, log, commit, or paste a credential value, and do not call a service with someone else's token.
3. **Obtain owner approval for external actions.** The owner approves anything that reaches outside the repository: production changes, releases and publishing, spending, credentials, real-platform E2E, UI automation, and messages to people. Use the access path the owner requests.

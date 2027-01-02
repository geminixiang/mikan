---
title: Development
description: Install dependencies, build mikan, run focused checks, preview documentation, and execute real-platform E2E suites.
---

## Local setup

mikan requires `Node.js >=24.15.0`.

```bash
git clone https://github.com/geminixiang/mikan.git
cd mikan
npm install --ignore-scripts
npm run build
```

`npm install` without `--ignore-scripts` runs the repository's Husky `prepare` hook. Use it when you want local commit hooks.

## Repository layout

| Path                      | Contents                                                                            |
| ------------------------- | ----------------------------------------------------------------------------------- |
| `src/`                    | TypeScript source; each subdirectory has its own `README.md` describing its files   |
| `src/test/`               | The Vitest suite. `.config/vitest.config.ts` includes only `src/test/**/*.test.ts`  |
| `src/content/docs/`       | This documentation site (Starlight), plus the `ja/`, `zh-cn/`, and `zh-tw/` locales |
| `src/tsconfig.build.json` | The build's TypeScript project; the root `tsconfig.json` covers editor tooling      |
| `.config/`                | Tool configuration: Astro, Vitest (unit and E2E), oxlint, oxfmt                     |
| `deploy/`                 | Deployment assets: `pm2/`, `docker/`, and `examples/` (Slack app manifests)         |
| `e2e/`                    | Real-platform end-to-end suites, excluded from `npm test`                           |
| `docs/adr/`               | Architecture decision records                                                       |
| `scripts/`                | Maintenance and verification scripts invoked from npm scripts                       |

## Checks

```bash
npm run dev                  # TypeScript build in watch mode
npm test                     # unit/integration tests (Vitest)
npm run test:coverage        # test coverage report
npm run lint                 # oxlint
npm run fmt:check            # oxfmt check; npm run fmt fixes files
npm run build                # clean dist/, then type check + emit
npm run knip                 # dependency and export usage
npm run docs:build           # production documentation build
npm run docs:dev             # local documentation server
npm run docs:preview         # preview the built site after docs:build
```

Every script passes its config explicitly (for example `vitest --run --config .config/vitest.config.ts`), so the commands behave the same from any working directory.

Pass test file paths through to Vitest for a focused run:

```bash
npm test -- src/test/office-layout.test.ts src/test/workspace-projection.test.ts
```

Run the smallest relevant check while developing, then run lint, format check, tests, and build before a pull request.

## Docker-backed office check

```bash
npm run test:office:docker
```

This check runs outside `npm test` and needs a working Docker daemon. It creates two office directories but mounts only one, then checks that writes persist and symlinks cannot expose unmounted files. The container must also fetch `https://example.com` with `wget`. Set `MIKAN_OFFICE_TEST_IMAGE` to use an image other than `alpine:3.21`; the check fails if `wget` is missing or the request fails.

## Local runtime

Use a separate home directory to keep development state apart from production. For a fresh install, let `onboard` create the workspace and pass that same path to the daemon:

```bash
dev_home="$HOME/mikan-dev"
mkdir -p "$dev_home"
HOME="$dev_home" ./dist/main.js onboard "$dev_home/workspace"
HOME="$dev_home" ./dist/main.js --env-file "$dev_home/.mikan/mikan.env" --sandbox=oci "$dev_home/workspace"
```

Normal bot mode requires a complete set of credentials for at least one platform. With `--env-file`, existing shell variables take precedence, so check that they point to test accounts.

Conversation directories in that workspace are named by office key, not by raw platform id. `HOME="$HOME/mikan-dev" ./dist/main.js office list` prints the registry — which platform and raw conversation id each office belongs to.

## End-to-end tests

The E2E suites under `e2e/` call real platform APIs and are excluded from `npm test` (they use `.config/vitest.e2e.config.ts`, which matches `e2e/**/*.e2e.ts` and runs single-forked):

```bash
npm run test:e2e          # all configured platforms
npm run test:e2e:slack    # Slack only
```

Use an approved, dedicated Slack test workspace and the same test HOME as the daemon. See the [Slack QA](/slack-qa-test-plan/).

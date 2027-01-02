# Mikan Release

## Flow

### 1. Check state

```bash
git status --short
git branch --show-current
git remote -v
git tag --list | tail -20
```

Work from a clean, isolated release branch based on the reviewed main commit. If another agent shares the checkout, create a separate worktree before touching version files. Never include existing staged or unstaged edits, even in release files.

```bash
git worktree add -b release/<version> ../mikan-release-<version> <reviewed-main-sha>
cd ../mikan-release-<version>
npm ci
```

### 2. Sync version files

Preferred:

```bash
npm version <version> --no-git-tag-version
```

### 3. Update CHANGELOG

`CHANGELOG.md` follows Keep a Changelog with `### Added / Changed / Fixed / Removed / Security / Performance / Tests` subsections.

Gather user-visible changes since the previous tag:

```bash
git log --pretty=format:'%h %s' <previous-tag>..HEAD | grep -v "^[a-f0-9]* chore: bump version"
```

Then in `CHANGELOG.md`:

- Group entries by subsection; one bullet per user-visible change, imperative voice, no commit hashes.
- Skip pure internal refactors that don't change behavior unless they affect contributors (then list under `### Changed`).

If you generated draft release notes in step 5 first, copy the same wording into CHANGELOG — they should match.

### 4. Commit and push

Stage version files and CHANGELOG together — the bump and the changelog entry belong in the same commit.

```bash
node scripts/check-release.mjs && git add package.json package-lock.json CHANGELOG.md
git commit -m "chore: bump version to <version>"
git push origin HEAD:main
```

### 5. Draft release notes

Use the previous GitHub release as the style reference.

```bash
gh release list --repo geminixiang/mikan --limit 10
gh release view <previous-tag> --repo geminixiang/mikan --json tagName,name,body,url,publishedAt
git log --pretty=format:'%h %s' <previous-tag>..HEAD
git diff --stat <previous-tag>..HEAD
```

Write concise notes focused on user-visible changes, usually with:

- `## What's changed`
- `### Highlights`
- `### Notable changes`
- `### Docs and maintenance`
- `### Verification`

Write notes to `/tmp/mikan-release-<version>.md`. Keep them consistent with the CHANGELOG entry from step 3.

### 6. Create or update release

Prerelease:

```bash
gh release create <version> \
  --repo geminixiang/mikan \
  --target main \
  --title <version> \
  --notes-file /tmp/mikan-release-<version>.md \
  --prerelease
```

Stable:

```bash
gh release create <version> \
  --repo geminixiang/mikan \
  --target main \
  --title <version> \
  --notes-file /tmp/mikan-release-<version>.md
```

If it already exists, use `gh release edit <version> ...` and keep prerelease/stable intent consistent.

### 7. Watch the npm publish

Publishing the GitHub release triggers `.github/workflows/publish.yml`. Manual dispatch also publishes to npm. Both paths check the package, lockfile and changelog; only a release event supplies GitHub metadata to verify. If a run fails, confirm the version’s status on npm before considering an owner-approved retry. Never retry while publication is uncertain.

```bash
gh run list --repo geminixiang/mikan --workflow publish.yml --limit 3
```

Report the released version, the version-bump commit, the release URL, and the npm publish workflow status.

## Restarting a PM2-supervised mikan after a secret changes

A release or hotfix that rotates a secret needs the running instance restarted, and the restart reaches production: the owner approves it (`AGENTS.md`, Safety rules, item 3).

- Restart with `pm2 delete <app> && pm2 start <ecosystem-file> --only <app>`. `pm2 restart <app> --update-env`, and `pm2 stop` then `pm2 start` by app name, reapply the `env` object PM2 cached at the original start and do not load the ecosystem file again, so a rotated value in an env file read by `loadEnvFile()` is silently ignored.
- A stale cached env can fail on a variable you did not touch, such as `invalid_auth` for another token, because the whole object is stale. Check every credential the process loads before chasing the one you edited.
- Verify the rotation took effect: compare a short hash (not the raw value) of the env-file value with `pm2 env <id>`, or watch the log for the provider's own successful connection.

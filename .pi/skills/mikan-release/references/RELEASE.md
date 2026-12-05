# Mikan Release

The git tag and the GitHub release title are the `package.json` version. A version with `-alpha.`, `-beta.`, or `-rc.` is a prerelease.

## Flow

### 1. Check state

```bash
git status --short
git branch --show-current
git remote -v
git tag --list | tail -20
```

Leave unrelated modified files unstaged; another agent may share the checkout.

### 2. Sync version files

Preferred:

```bash
npm version <version> --no-git-tag-version
```

Use this to sync `package.json` and `package-lock.json` without creating an automatic commit or tag. If the user already edited `package.json`, just verify `package-lock.json` matches.

### 3. Update CHANGELOG

`CHANGELOG.md` follows Keep a Changelog with `### Added / Changed / Fixed / Removed / Security / Performance / Tests` subsections. The newest release sits at the top under an `## [Unreleased]` placeholder.

Gather user-visible changes since the previous tag:

```bash
git log --pretty=format:'%h %s' <previous-tag>..HEAD | grep -v "^[a-f0-9]* chore: bump version"
```

Then in `CHANGELOG.md`:

- Keep `## [Unreleased]` at the top as an empty placeholder.
- Insert a new section `## [<version>] - <YYYY-MM-DD>` (use today's date for stable, omit the date for prereleases to match the existing style).
- Group entries by subsection; one bullet per user-visible change, imperative voice, no commit hashes.
- Skip pure internal refactors that don't change behavior unless they affect contributors (then list under `### Changed`).

If you generated draft release notes in step 5 first, copy the same wording into CHANGELOG — they should match.

### 4. Commit and push

Stage version files and CHANGELOG together — the bump and the changelog entry belong in the same commit.

```bash
git add package.json package-lock.json CHANGELOG.md
git commit -m "chore: bump version to <version>"
git push origin main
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

Publishing the GitHub release is what ships the package: `.github/workflows/publish.yml` runs on `release: published`. A red workflow means the release exists but nothing reached npm.

```bash
gh run list --repo geminixiang/mikan --workflow publish.yml --limit 3
```

Report the released version, the version-bump commit, the release URL, and the npm publish workflow status.

## Restarting a PM2-supervised mikan after a secret changes

A release or hotfix that rotates a secret needs the running instance restarted, and the restart reaches production: the owner approves it (`AGENTS.md`, Boundaries).

- Restart with `pm2 delete <app> && pm2 start <ecosystem-file> --only <app>`. `pm2 restart <app> --update-env`, and `pm2 stop` then `pm2 start` by app name, reapply the `env` object PM2 cached at the original start and do not load the ecosystem file again, so a rotated value in an env file read by `loadEnvFile()` is silently ignored.
- A stale cached env can fail on a variable you did not touch, such as `invalid_auth` for another token, because the whole object is stale. Check every credential the process loads before chasing the one you edited.
- Verify the rotation took effect: compare a short hash (not the raw value) of the env-file value with `pm2 env <id>`, or watch the log for the provider's own successful connection.

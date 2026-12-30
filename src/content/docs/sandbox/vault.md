---
title: Personal accounts
description: Optionally connect personal accounts to your own DM through OpenConnector.
---

**You don't need OpenConnector to start mikan.** Leave both OpenConnector variables unset for chat, workspace files and local reminders. In this mode, `/login` replies “Personal accounts are not enabled here.” Setting up links for other web pages does not enable accounts.

In a Slack DM, ask “Help me sign in to Google Cloud” or name another configured personal OAuth service. Mikan can send a private sign-in button. Authorize in the browser, then return to the same conversation to check the account and confirm or cancel. If a button cannot be confirmed, follow the private instructions instead. Never paste credentials or login links into chat.

Signing in is not approval for an action. Only eligible GitHub requests can continue automatically. For other services, tell Mikan what to do next. Private dependency installation still needs a separate approval.

For example, ask Mikan to clone a private repository and set up the project. After you confirm GitHub, Mikan can offer Google Cloud sign-in in the same DM if the project uses private Artifact Registry packages. Confirm the Cloud account, then reply “Continue setup” there. If Cloud was already connected, Mikan can show the installation review directly. Check the directory and package source before approving. A first install needs a clean target; keep an existing `.venv` or `node_modules` until you decide what to do with it.

## Enable personal accounts

1. Use an OpenConnector installation with authenticated access. Set `OPENCONNECTOR_ENDPOINT` to its MCP endpoint, for example `https://oc.example.com/mcp`, and `OPENCONNECTOR_ADMIN_TOKEN` to its admin token in the daemon's private environment. Keep that token on the host.
2. Set `LINK_URL` to the mikan origin teammates can open, for example `https://bot.example.com`. Forward requests to the [link server](/deployment/). This is a different URL from the OpenConnector endpoint.
3. Restart mikan with the updated environment. If account setup fails, chat still works. Check the startup warning and the three settings before trying again.

## Re-link from a clean home after a startup refusal

A mint journal records runtime tokens that may still be live. If the warning names a deployment mismatch, check that the configured MCP endpoint and issuer are the intended ones. Do not edit the journal to make it match. If a journal cannot be read or reconciled, do not rename, delete or replace it to get past startup. Ordinary chat does not require the vault.

1. Before cutover, stop the old daemon **and its supervisor's automatic restart**. Confirm it is stopped. Leave its HOME, state, workspace, signing key and journals intact. This procedure starts a separate installation; it does not transfer history, files, schedules or grants.
2. With the **original issuing OpenConnector's operator**, account for outstanding personal and public runtime tokens using its administrative inventory (`GET /api/runtime-tokens`) and trusted issuance records. For each token proven to belong to the retiring installation, revoke that individual token by ID and verify it is absent from a fresh inventory. A name or prefix alone does not prove ownership. An unknown mint outcome and an empty inventory do not rule out a delayed issue. If provenance, revocation or a pending issuance cannot be verified, **stop here**. Do not bulk revoke, delete provider connections, or start a fresh daemon to skip this check.
3. Sign in as a separate OS user with a fresh HOME, an accessible container engine and the version-matched `mikan` CLI on PATH. Use a clean login shell with no inherited platform, model, OpenConnector, state or workspace overrides. In that shell run:

   ```sh
   cd "$HOME" && test ! -e .mikan && test ! -L .mikan && mikan onboard
   ```

   Use only credentials authorized for the new installation; use a dedicated chat app and separate OpenConnector deployment for a trial. Accept fresh state and workspace locations under the new HOME. Do not copy the old environment, databases or keys, or point links, mounts or CLI flags at the original directories. In the new private daemon environment set `OPENCONNECTOR_ENDPOINT`, `OPENCONNECTOR_ADMIN_TOKEN` and `LINK_URL` as described above. Configure the new link route and the intended OAuth provider before enrolling.

4. From that same login and HOME, run the wizard's printed start command (recommended image: `mikan --env-file "$HOME/.mikan/mikan.env" --sandbox=oci`). Keep the old daemon stopped. Send an ordinary DM and check for a reply, then have each person link **their own** service from their own DM using the commands below. Verify the displayed identity before confirming, then try a read-only account lookup. If setup fails, stop the new daemon before considering a return to the preserved installation; do not merge the two homes or run both daemons.

## Configure a provider OAuth app

This GitHub example uses OpenConnector v1.11.0 in mixed mode with local OAuth clients. Start with a fresh installation: the command replaces the installation’s GitHub client settings. OpenConnector’s public origin is `https://oc.example.com`; mikan’s link server is `https://bot.example.com`.

1. In GitHub, choose **Settings → Developer settings → OAuth Apps → New OAuth App**. Enter a name teammates will recognize and your homepage, for example `https://bot.example.com`.
2. Set **Authorization callback URL** to exactly `https://oc.example.com/oauth/callback`. Use the **OpenConnector origin** plus `/oauth/callback`, not mikan’s link URL or the `/mcp` endpoint. Register the app, copy its client ID and generate a client secret.
3. On the operator host, use your secret manager to supply `OPENCONNECTOR_ADMIN_TOKEN`, `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` to a private shell. The two GitHub variables are only for this command. Replace the origin below with your own before running it. Never put secrets in chat, shell history or the workspace.

```sh
node --input-type=module <<'JS'
const origin = "https://oc.example.com";
const { OPENCONNECTOR_ADMIN_TOKEN, GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET } = process.env;
if (!OPENCONNECTOR_ADMIN_TOKEN || !GITHUB_CLIENT_ID || !GITHUB_CLIENT_SECRET) {
  throw Error("Missing setup credentials");
}
const response = await fetch(origin + "/api/oauth/configs/github", {
  method: "PUT",
  redirect: "error",
  headers: {
    Authorization: "Bearer " + OPENCONNECTOR_ADMIN_TOKEN,
    "Content-Type": "application/json",
  },
  body: JSON.stringify({
    clientId: GITHUB_CLIENT_ID,
    clientSecret: GITHUB_CLIENT_SECRET,
    redirectUri: origin + "/oauth/callback",
    requestedScopes: ["repo", "workflow", "read:org", "read:user"],
  }),
});
if (!response.ok) throw Error("GitHub client setup failed: HTTP " + response.status);
console.log("GitHub client saved");
JS
```

These scopes let `git` and `gh` work on the private repositories each person can already access. Keep only `read:user` if you do not want that. A bot token or personal access token cannot replace the OAuth client.

### Check and link GitHub

1. In your own DM, send `/pi-login` on Slack or `/login` on Discord or Telegram. Look for `github` under **Configured local OAuth services**. This checks configuration without starting consent. It is not a list of all tools or previously connected accounts. An empty list means no complete local OAuth clients were found. If the check fails, verify admin access to `GET /api/oauth/configs`.
2. Send `/pi-login github` or `/login github`. Open your personal link, choose **Connect my account**, check the GitHub account and permissions, then authorize. If GitHub rejects the callback, compare the registered callback with the saved redirect URI.
3. Return to the same DM and thread. Check the provider-verified account identifier. Send the exact confirmation command shown there only if it matches. Otherwise use the forget command below. After confirmation, ask “Which GitHub account am I signed in as?”

## Workspace and Sentry account checks

A connection ID can survive an account change. For Workspace and Sentry, Mikan binds each personal MCP grant to the confirmed provider account ID as well. If the credential lacks a verified ID, sign in again in your DM and confirm the account. If Mikan reports an OpenConnector upgrade is needed, contact the operator instead.

**Operators: upgrade OpenConnector first.** Drain work, back up both systems and apply OC migration `0029_expected_accounts.sql`. Upgrade **every** OC worker before starting the new Mikan. Older workers can ignore restrictions even on tokens issued by a newer worker. Protect OC's token database, admin inventory and backups: account IDs may be email addresses.

Check that `/openapi.json` lists `expectedAccounts` on both `RuntimeTokenCreateRequest` and `RuntimeTokenSummary`. In rehearsal, verify an exact mint echo and a denied action after switching the account under the same ID. Other explicitly granted credential connections remain usable. Tokens with account bindings cannot use virtual `no_auth` connections.

If Mikan cannot verify both schemas at startup (including when OpenAPI is unavailable), it skips the personal execution grant. Restart Mikan after restoring access. If verification fails before minting, or a refused grant is safely retired, ordinary chat continues without personal MCP for that turn. Mikan logs a warning and does not retry without the account check. An uncertain revocation still stops the turn. Before rollback, drain work, reconcile and revoke the affected tokens, then restore matched versions and backups. Keep these accounts disconnected on any version that cannot enforce the check.

## Artifact Registry in Slack DMs

In your Slack DM, run `/pi-login google_cloud`, check the account and confirm it. Then ask “Is `projects/acme-lab/locations/us-central1/repositories/tools` an npm or Python repository?” Replace the example with the full resource name using a standard project ID, not a project number or domain-scoped ID. Mikan can return only that repository's name and format. This doesn't sign the sandbox into gcloud, enable ADC, or authorize an install.

Operators: use an authenticated OpenConnector build with verified Google Cloud identities and the scoped read route. On the dedicated `google_cloud` OAuth client, set `extra.garReadRepositories` to one exact HTTPS root per line, without a trailing slash, for example `https://us-central1-npm.pkg.dev/acme-lab/tools`. Leave the list empty to deny all lookups. This is separate from `garRepositories` for downloads. The user needs `artifactregistry.repositories.get` on the resource. Restart Mikan after upgrading the connector.

### Installing private dependencies

A sandbox `401` does not tell you whether your DM account is linked. Signing in on your laptop does not sign in the remote computer. Ask Mikan in your Slack DM to install the locked dependencies in the project directory. The operator must allow the exact repository root in `extra.garRepositories`; metadata access alone is not enough.

Review the project, account, source and lock before approving. The installer supports a first install with `uv sync --locked` (wheels only) or `npm ci` (no install scripts). It cannot replace an existing `.venv` or `node_modules`. Use a fresh checkout rather than deleting an environment to get past the check. A confirmation card is not an installation result. Wait for the host's reply.

After you press **Confirm installation**, look for an acceptance message and then a separate result in the same DM or thread. The Slack spinner alone does not mean the installer started. Approval expires after five minutes. If no result arrives, check the project and the original conversation before requesting another review.

Ask “Set up the environment for the project in scratch/demo”. Mikan can identify a single private repository from the lockfile and show it for approval, without asking you for a URL. A missing account in `gcloud auth list` or MCP discovery is normal for host-managed Cloud access. If a previous attempt left a partial `.venv`, check it first. You can ask to move it aside to an unused path before starting over. Scripts in the moved environment may still point to the original path.

## Link or disconnect in your DM

In your DM, use `/pi-login` on Slack or `/login` on Discord and Telegram. Add `<service>` to connect. Use `/pi-login forget <service>` on Slack or `/login forget <service>` on Discord and Telegram to stop Mikan using that service for you. The connection stays in your team’s OpenConnector; ask the operator if you want it removed. The enrollment link is personal, short-lived, and single-use. Never open someone else’s link. Never paste credentials or login links into chat.

Run `/pi-login` (Slack) or `/login` (Discord and Telegram) without arguments to check for accounts that need attention. If OpenConnector says your confirmed account needs a new login, follow the reconnect command shown in your DM and confirm your account again. Mikan does not replay the original request. Check the previous result before retrying.

If a personal MCP action requires a new login while Mikan is handling your Slack DM, Mikan can send the reconnect command directly in that conversation. Temporary refresh failures and scheduled tasks do not trigger this notice. If access was already unavailable before the action, check `/pi-login` yourself.

If Mikan can no longer verify a linked account when a personal MCP action finishes, it discards the result. The action may still have taken effect. Check with the provider before trying again.

Your accounts are for your own DM work, not channels or other people's DMs. The host keeps linked tokens out of sandbox files and environment variables. Include `~/.mikan/personal-vault/` and its signing key in restricted backups. See the [upgrade guide](/upgrade-2.0.0/) before moving from 1.8.

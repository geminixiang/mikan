---
title: Personal accounts
description: Optionally connect personal accounts to your own DM through OpenConnector.
---

**You don't need OpenConnector to start mikan.** Leave both OpenConnector variables unset for chat, workspace files and local reminders. In this mode, `/login` replies “Personal accounts are not enabled here.” Setting up links for other web pages does not enable accounts.

## Enable personal accounts

1. Use an OpenConnector installation with authenticated access. Set `OPENCONNECTOR_ENDPOINT` to its MCP endpoint, for example `https://oc.example.com/mcp`, and `OPENCONNECTOR_ADMIN_TOKEN` to its admin token in the daemon's private environment. Keep that token on the host.
2. Set `LINK_URL` to the mikan origin teammates can open, for example `https://bot.example.com`. Forward requests to the [link server](/deployment/). This is a different URL from the OpenConnector endpoint.
3. Restart mikan with the updated environment. If account setup fails, chat still works. Check the startup warning and the three settings before trying again.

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
    requestedScopes: ["read:user"],
  }),
});
if (!response.ok) throw Error("GitHub client setup failed: HTTP " + response.status);
console.log("GitHub client saved");
JS
```

This requests profile access (`read:user`), not private repository access. Review the scopes before granting more. A bot token or personal access token cannot replace the OAuth client.

### Check and link GitHub

1. In your own DM, send `/pi-login` on Slack or `/login` on Discord or Telegram. Look for `github` under **Configured local OAuth services**. This checks configuration without starting consent. It is not a list of all tools or previously connected accounts. An empty list means no complete local OAuth clients were found. If the check fails, verify admin access to `GET /api/oauth/configs`.
2. Send `/pi-login github` or `/login github`. Open your personal link, choose **Connect my account**, check the GitHub account and permissions, then authorize. If GitHub rejects the callback, compare the registered callback with the saved redirect URI.
3. Return to the same DM and thread. Check the provider-verified account identifier. Send the exact confirmation command shown there only if it matches. Otherwise use the forget command below. After confirmation, ask “Which GitHub account am I signed in as?”

## Link or disconnect in your DM

In your DM, use `/pi-login` on Slack or `/login` on Discord and Telegram. Add `<service>` to connect. Use `/pi-login forget <service>` on Slack or `/login forget <service>` on Discord and Telegram to stop Mikan using that service for you. The connection stays in your team’s OpenConnector; ask the operator if you want it removed. The enrollment link is personal, short-lived, and single-use. Never open someone else’s link. Never paste credentials or login links into chat.

Your accounts are for your own DM work, not channels or other people's DMs. The host keeps linked tokens out of sandbox files and environment variables. Include `~/.mikan/personal-vault/` and its signing key in restricted backups. See the [upgrade guide](/upgrade-2.0.0/) before moving from 1.8.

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

Register the OAuth app for your installation in the provider's developer settings. For GitHub, choose **Settings → Developer settings → OAuth Apps → New OAuth App**. The callback is the **OpenConnector origin** plus `/oauth/callback`, for example `https://oc.example.com/oauth/callback`. Don't use the mikan link URL or include `/mcp` in that path.

Save the client ID, client secret, matching redirect URI and required scopes in OpenConnector's administrator settings for the service. A bot token or personal access token does not configure an OAuth app.

## Link or disconnect in your DM

In your DM, use `/pi-login` on Slack or `/login` on Discord and Telegram. Add `<service>` to connect. Use `/pi-login forget <service>` on Slack or `/login forget <service>` on Discord and Telegram to stop Mikan using that service for you. The connection stays in your team’s OpenConnector; ask the operator if you want it removed. The enrollment link is personal, short-lived, and single-use. Never open someone else’s link. After connecting, the DM confirms the provider account when the provider returns its identity. Never paste credentials or login links into chat.

Your accounts are for your own DM work, not channels or other people's DMs. The host keeps linked tokens out of sandbox files and environment variables. Include `~/.mikan/personal-vault/` and its signing key in restricted backups. See the [upgrade guide](/upgrade-2.0.0/) before moving from 1.8.

---
title: Google Workspace CLI OAuth setup
description: Configure Google Workspace CLI OAuth so mikan can store and project Google Workspace credentials.
sidebar:
  order: 3
  label: Google Workspace CLI
---

> Note: mikan stores the Google authorized_user JSON in the vault as `gws.json`, and the runtime target is inferred from that file name. The `oci` sandbox automatically projects the file to that target inside the runtime.

## 1. Create a Google OAuth Client

In Google Cloud Console, go to:

```text
APIs & Services → Credentials → Create Credentials → OAuth client ID
```

Configure:

- Application type: `Web application`
- Authorized redirect URI: `<LINK_URL>/oauth/callback`

Example:

```text
LINK_URL=https://mikan.example.com
Redirect URI=https://mikan.example.com/oauth/callback
```

If the OAuth app is still in testing mode, add users at:

```text
OAuth consent screen → Test users
```

## 2. Set environment variables

```bash
export LINK_URL="https://mikan.example.com"
export GOOGLE_WORKSPACE_CLI_CLIENT_ID="<client-id>"
export GOOGLE_WORKSPACE_CLI_CLIENT_SECRET="<client-secret>"
```

If `LINK_PORT` is not set, mikan listens on `8181` by default when `LINK_URL` exists.

Optional: override default scopes:

```bash
export GOOGLE_WORKSPACE_CLI_OAUTH_SCOPES="https://www.googleapis.com/auth/drive https://mail.google.com/ https://www.googleapis.com/auth/calendar"
```

## 3. Use `/login`

Later runtime executions automatically project this credential file to `/run/mikan/credentials/<run>/google_workspace_cli/gws.json` (`GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE`) (via `GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE`). Start mikan:

```bash
mikan --sandbox=oci:mikan-sandbox:tools /path/to/workspace
```

In a DM with the bot, type:

```text
/login
```

Open the link returned by mikan and choose Google Workspace CLI OAuth.

After success, mikan stores the authorized user credential as a vault file, for example:

```json
{
  "client_id": "...",
  "client_secret": "...",
  "refresh_token": "...",
  "type": "authorized_user"
}
```

The target path inferred from the `gws.json` name is:

```text
/run/mikan/credentials/<run>/google_workspace_cli/gws.json
```

## Notes

- mikan uses a web OAuth callback, so the Google OAuth client must be `Web application`, not a desktop app.
- If Google does not return a `refresh_token`, revoke the existing consent and run `/login` again. mikan requests `access_type=offline` and `prompt=consent`, but Google may still omit the refresh token because of existing authorization.
- The sandbox projects `gws.json` to `/run/mikan/credentials/<run>/google_workspace_cli/gws.json` (`GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE`) (via `GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE`) automatically.

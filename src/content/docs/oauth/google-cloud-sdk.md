---
title: Google Cloud SDK OAuth setup
description: Configure Google Cloud SDK OAuth so gcloud inside the sandbox can use the logged-in user credential.
sidebar:
  order: 2
  label: Google Cloud SDK
---

> Note: mikan stores the Google `authorized_user` JSON in the vault as `gcloud-adc.json`, and the runtime target is inferred from that file name. The `oci` sandbox automatically projects the file to that target inside the runtime.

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
export GOOGLE_CLOUD_SDK_CLIENT_ID="<client-id>"
export GOOGLE_CLOUD_SDK_CLIENT_SECRET="<client-secret>"
```

If `LINK_PORT` is not set, mikan listens on `8181` by default when `LINK_URL` exists.

Optional: override default scopes:

```bash
export GOOGLE_CLOUD_SDK_OAUTH_SCOPES="openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/cloud-platform"
```

## 3. Use `/pi-login`

Later runtime executions automatically project the credential file to `/run/mikan/credentials/<run>/google_cloud_sdk/gcloud-adc.json`. Start mikan:

```bash
mikan --sandbox=oci:mikan-sandbox:tools /path/to/workspace
```

In a DM with the bot, type:

```text
/pi-login
```

Open the link returned by mikan and choose **Google Cloud SDK (gcloud)**.

After success, mikan:

- stores vault file: `gcloud-adc.json`
- projects it in the sandbox to: `/run/mikan/credentials/<run>/google_cloud_sdk/gcloud-adc.json`
- sets env:
  - `GOOGLE_APPLICATION_CREDENTIALS=/run/mikan/credentials/<run>/google_cloud_sdk/gcloud-adc.json`
  - `CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE=/run/mikan/credentials/<run>/google_cloud_sdk/gcloud-adc.json`

`CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE` makes `gcloud` prefer this credential file.

## Notes

- mikan uses a web OAuth callback, so the Google OAuth client must be `Web application`, not a desktop app.
- If Google does not return a `refresh_token`, revoke the existing consent and run `/pi-login` again. mikan requests `access_type=offline` and `prompt=consent`, but Google may still omit the refresh token because of existing authorization.
- The sandbox projects the credential file to `/run/mikan/credentials/<run>/google_cloud_sdk/gcloud-adc.json` automatically.

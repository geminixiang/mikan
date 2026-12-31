---
title: Google Cloud
---

In your own Slack DM, ask Mikan to connect Google Cloud or send `/pi-login google_cloud`. Before confirming, check the account and review [Artifact Registry access](/sandbox/vault/#artifact-registry-in-slack-dms). While linked, **any process on that DM computer** can read packages from the repositories your operator allows, without approval for each install.

This connection does not grant general Cloud access, sign in `gcloud` or set up Application Default Credentials. To stop new reads, send `/pi-login forget google_cloud`. Downloaded files and caches may remain.

This link cannot read Cloud Logging, inspect Cloud Run services or list IAM policies. An empty MCP search is expected. It says nothing about your IAM roles.

See [Personal accounts](/sandbox/vault/) and [Upgrade to 2.0](/upgrade-2.0.0/).

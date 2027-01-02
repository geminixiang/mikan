---
title: Portal auth and capability model
description: Short-lived capability token permission model used by the mikan admin, login, and session portals.
---

The admin, login, and session portals use separate links. Treat each link as a secret.

The examples use Discord and Telegram slash commands. On Slack use `/pi-admin`, `/pi-login`, `/pi-compact`, `/pi-desktop` and `/pi-session`.

In a Slack DM bound to an [SSH project](/sandbox/ssh-projects/), Session View is read-only. Admin keeps model settings and session links but no workspace or skill access. The portals cannot change the target or sign in there.

## Admin portal

Run `/admin` in your DM. The link manages only that DM: its conversation settings, local skills, workspace preview, and events. It does not grant access to another conversation or let you edit installation settings, skills, models, or MCP servers. Edit installation-wide settings on the host; see [Configuration](/configuration/).

In 1.8 a DM admin link could change installation-wide skills. Version 2.0 removes that access.

## Login portal

Run `/login` in your DM. Add the service name to connect. The enrollment link is short-lived, single-use, and personal. Never open another person’s link or share yours. The DM confirms the provider account when the provider reports it; otherwise the confirmation says that the provider did not report an identity. If personal accounts are unavailable, `/login` says so.

Login connects a personal OpenConnector account. It does not authorize other portals or place tokens in the sandbox. See [Personal accounts](/sandbox/vault/).

## Session view

A session link opens the transcript it was issued for. Where sending messages through the view is available, the link still does not authorize personal account actions. A verified owner button is different: it is bound to the DM, owner, confirmed message, and action, and can be used only once before expiry.

Send chat commands such as `/compact`, `/desktop` and `/session` in the original chat app. Session View rejects them before starting a turn and keeps your draft. A link alone should not change the session or send a private reply to the person who requested the link. You can still ask about a command in a message, for example, “What does `/compact` do?”

A `202` response means the viewer accepted a message, not that the agent ran it. If the view says “outcome unknown,” check what happened before repeating any action. Reopening the session does not resend the message. Retrying the same submission through the same link returns `409` while its outcome is unknown. A new link opens the same transcript but treats a send as a new request.

Session and desktop command replies go to the chat platform but are not written to Office history. Office redacts registered link tokens when writing new log entries, including backfill; it does not rewrite existing entries. Treat all portal and desktop links as secrets.

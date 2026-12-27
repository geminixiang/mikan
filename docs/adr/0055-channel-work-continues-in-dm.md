---
status: accepted
---

# ADR 0055: Channel work that needs a personal account continues in the requester's DM

Date: 2026-12-27

Implements the third point of the product shape in `AGENTS.md` for Slack. Until now the channel prompt asked the model to write a sentence the person could paste into their direct messages.

## Decision

1. **The model asks, the host sends.** A live human message in an internal Slack channel mounts `continue_in_dm` (`repository`, `task`, `summary`). The host checks that the call belongs to this turn and that the requester is a full member, as for Team GitHub reads in [ADR 0045](0045-team-github-app.md), and sends 1 card per message to the requester's direct messages. It does not parse commands or intercept native tools. Schedules, viewers, bots, guests and shared channels have no such tool.
2. **The card.** It shows the requester's words, a link to the source message, up to 4 earlier thread messages and the model's summary (both marked as quoted context, not instructions) and the repository, and says that nothing runs with the requester's account until they press Start. It does not name the account: the host only has the connection's ID, which means nothing to a person. Each part is its own block, cut to Slack's 3,000-character limit with a note. It has Start and Cancel and expires after 24 hours. If Slack refuses the card, the tool tells the model to ask for the request in a direct message; if the outcome is unknown, to say the card may have arrived, and the card works if it did.
3. **Start is the owner's own message.** A tap that Slack attributes to the DM's verified peer is submitted to that DM as the owner's message, with the card as its occurrence. From there it is ordinary DM work: the existing session, journal, outbox and recovery, and `request_github_login` with its continuation when no account is connected, so connecting needs no second Start. The journal records the card once, so a card starts at most 1 run. A DM message carries only text, so the prompt puts every line of channel text and of the model's summary behind `> ` and the owner's words last; a quoted line cannot pose as a heading. A Start that could not be submitted leaves the button usable; pressing it again cannot start a second run, because the journal already holds that card.
4. **Report back.** From the moment Start is submitted, and while that handoff exists for the DM, the model has `report_to_channel` (`pull_request`, a URL). The host takes the repository and number from the URL, finds the latest handoff of that DM for that repository, reads the pull request through the DM computer's GitHub connection and requires status 200 and the expected base repository before it offers a button. On the tap it checks again that the owner is a full member of the channel and in its member list, then posts the title and link in the source thread, once. A post Slack refuses leaves the button usable; a post with an unknown outcome retires it and tells the owner to check the channel.
5. **State is in memory.** Cards, started handoffs and report buttons are lost on restart, like pending install approvals in [ADR 0052](0052-approved-private-install.md). A started run continues from the journal; only the report button is lost, and the owner can paste the link. This avoids a table and a migration for something a person can ask again.

The channel prompt now names the tool, no longer suggests a sentence to paste, and neither proposes nor forbids a member signing in on the channel's computer themselves.

## Limits

Both steps depend on the model calling a tool. The channel sentence is relayed by the model from the tool result. Only GitHub pull requests are reported. The cases "cannot access" and "try again" from the product specification are not built. Slack only.

## Evidence

A live Slack run with a real model went from a channel request to a card, Start, a pushed branch, a pull request authored by the requester and 1 post in the source thread. Synthetic: 25 tests cover the card, taps by another person, another DM, another workspace or with an unknown value, Cancel, expiry, one start per card, an admitted DM run from a real Slack listener and journal, the report checks, two handoffs in one DM, refused and unconfirmed posts, hostile quoted text, long Chinese text and membership loss.

## Removal condition

Review on 2027-06-30. Remove the report button if fewer than 5 reports were posted in the previous 90 days.

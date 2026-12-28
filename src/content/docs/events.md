---
title: Events
description: Event formats and processing flow for scheduled agent runs managed through the event tool.
---

## Where events live

Event records live host-side under `~/.mikan/conversations/<office-key>/events/`, never inside the workspace or any sandbox mount. Agents manage them only through the `event` tool, and the tool only reaches the current office's records: another office's filename reads as "not found", `list` returns only this office's events, and `create` never overwrites an existing file. Deleting a record cancels its timer or cron immediately.

Run `mikan migrate` only with the 1.8.x binary before upgrading. Version 2.0 has no migration command. [1.8.x → 2.0](/upgrade-2.0.0/#0-finish-state-migrations-on-18x)

## Event types

### Immediate

Runs as soon as the record is created — a hand-off the agent schedules for itself at the end of a turn, for example.

```json
{
  "type": "immediate",
  "platform": "slack",
  "conversationId": "C123",
  "conversationKind": "shared",
  "userId": "U123",
  "text": "New GitHub issue opened"
}
```

### One-shot

Trigger once at a specified time. This is useful for reminders and future callbacks.

```json
{
  "type": "one-shot",
  "platform": "slack",
  "conversationId": "C123",
  "conversationKind": "shared",
  "userId": "U123",
  "text": "Remind Mario about dentist",
  "at": "2025-12-15T09:00:00+01:00"
}
```

`at` must be an ISO 8601 timestamp ending in `Z` or an explicit `±HH:MM` UTC offset.

### Periodic

Trigger on a cron schedule. The file stays in place until it is deleted.

```json
{
  "type": "periodic",
  "platform": "slack",
  "conversationId": "C123",
  "conversationKind": "shared",
  "userId": "U123",
  "text": "Check inbox and summarize",
  "schedule": "0 9 * * 1-5",
  "timezone": "Asia/Taipei"
}
```

Cron format: `minute hour day-of-month month day-of-week`

Common schedules:

- `0 9 * * *` — every day at 09:00
- `0 9 * * 1-5` — weekdays at 09:00
- `0 0 1 * *` — midnight on the first day of every month

## Routing fields

`type`, `conversationId`, and `text` are required in every event file; the rest are optional, and per-type fields (`at`, `schedule` + `timezone`) are required for their own type. `src/events/index.ts` owns the schema — every reader and writer goes through its parser and builder.

| Field              | Description                                                                                                                   |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| `platform`         | Target bot platform, for example `slack`. Omitting it makes the file ambiguous when two platforms share a raw conversation id |
| `conversationId`   | Raw platform channel or DM ID to send to — not an office key                                                                  |
| `conversationKind` | `"shared"` (channel) or `"direct"` (DM)                                                                                       |
| `userId`           | Requesting platform user ID. Not proof of account access.                                                                     |

## Session binding

Write self-contained event text. In the office scheduler, immediate and one-shot events use the main session. Each periodic tick gets a new session with its own queue but shares the office computer and files. Its `event-run-` suffix is not a platform thread. Personal DM schedules are handled separately.

## Thread target

Events are delivered as top-level messages. They should not be buried inside old threads or reply chains.

The agent's `event` tool fills routing fields automatically. Use it instead of hand-writing JSON.

## Lifecycle

- Immediate and one-shot records retire when the queue accepts the event, not when a reply arrives. If admission fails or is unconfirmed, inspect the logs and check the outcome before rescheduling.
- A one-shot event whose time passed while mikan was stopped fires as soon as mikan starts, late rather than never.
- Periodic records remain until canceled through the `event` tool.

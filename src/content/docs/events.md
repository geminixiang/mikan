---
title: Events
description: Event formats and processing flow for scheduled agent runs managed through the event tool.
---

Tell Mikan what to do, when, in which time zone and whether to repeat it. For example: “Every weekday at 17:38 Taipei time, remind me here to send the report.” To correct a time, ask to change the existing reminder. If you’re unsure whether it was saved, ask Mikan to list your events before scheduling another one.

Slack DMs bound to an [SSH project](/sandbox/ssh-projects/) cannot run scheduled events. Cancel existing reminders before binding the DM or startup will fail.

## Where events live

Event records live host-side under `~/.mikan/conversations/<office-key>/events/`, never inside the workspace or any sandbox mount. Agents manage them only through the `event` tool, and the tool only reaches the current office's records: another office's filename reads as "not found", `list` returns only this office's events, and `create` never overwrites an existing file. Deleting a record cancels its timer or cron immediately.

Run `mikan migrate` only with the 1.8.x binary before upgrading. Version 2.0 has no migration command. [1.8.x → 2.0](/upgrade-2.0.0/#0-finish-state-migrations-on-18x)

## Event types

The examples below show ordinary office event files, not tool arguments. The host supplies the destination.

### Immediate

Joins the queue as soon as the record is created. For example, the agent can schedule a follow-up while finishing its current turn.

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
  "thread": "1700000000.000001",
  "text": "Remind the team to post daily updates here.",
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
| `thread`           | Optional [session](/sessions/) suffix for a thread, reply or topic. The host records only the suffix, not the full key.       |
| `parentMessageId`  | For Discord message replies, the host stores the suffix here instead of `thread`.                                             |
| `userId`           | Requesting platform user ID. Not proof of account access.                                                                     |

## Session binding

Immediate, one-shot and periodic office events enter the same queue as human messages in the DM, channel, thread or topic where you created them. They run one turn at a time and reply there. A busy session can delay a reminder, and a long report can delay your next turn.

Each event is a system notice, not a message from you. It sees the session history and adds to it without inheriting the last speaker’s personal tools. Commands still have any access granted to the whole computer.

The same `event` tool manages personal schedules. Office events are the default even in DMs. If the task needs your personal account, say so in your verified DM. Mikan uses `personal: true` when creating that one-shot or recurring task. The host checks the owner and delivers it through the private turn journal. Use `update` to edit an existing personal schedule, including one created by an older version. It keeps its owner and destination. Editing an office event cannot make it personal.

Edit or cancel a personal schedule as its owner in the original DM or thread. If you need to edit it again, list the schedules first to get its current filename.

## Thread target

Ask for a reminder in the thread where you want the reply. The host fills in the route for the `event` tool. Editing the reminder elsewhere does not move it. To move it, cancel it first and recreate it in the destination session.

Existing files without `thread` still target the top level. Earlier periodic runs remain available in `history`.

## Lifecycle

These rules apply to office events. For personal recurring tasks, Mikan reports missed runs after downtime instead of replaying them.

- Immediate and one-shot records retire when the queue accepts the event, not when a reply arrives. If admission fails or is unconfirmed, inspect the logs and check the outcome before rescheduling.
- A one-shot event whose time passed while mikan was stopped fires as soon as mikan starts, late rather than never.
- Periodic records remain until canceled through the `event` tool.

import { defineTool } from "@earendil-works/pi-durable";
import { type Static, Type } from "typebox";
import type { ConversationKind } from "../../office/types.js";
import {
  buildEventPayload,
  EventTypeSchema,
  upcomingRuns,
  validateEventFilename,
} from "../../events/index.js";
import type { EventPayload, EventStore } from "../../events/types.js";
import * as log from "../../log.js";
import type { MikanToolRunContext } from "./types.js";
import { optionalString, choiceParameter, textToolResult } from "./host-fn-tool.js";

const eventSchema = Type.Object({
  action: Type.Optional(
    choiceParameter(
      ["create", "list", "read", "update", "delete"],
      "CRUD action. Defaults to create for backward compatibility.",
    ),
  ),
  filename: optionalString("Event filename for read, update, or delete actions"),
  label: optionalString("Brief description of the event you're scheduling (shown to user)"),
  type: Type.Optional(EventTypeSchema),
  text: optionalString(
    "A self-contained task for the future run. Include the necessary context, tone, and constraints in the text itself.",
  ),
  at: optionalString("ISO 8601 timestamp with offset, required for one-shot events"),
  schedule: optionalString("Cron schedule, required for periodic events"),
  timezone: optionalString("IANA timezone, required for periodic events"),
  personal: Type.Optional(
    Type.Boolean({
      description:
        "Only for creating a one-shot or periodic task needing the DM owner's linked account. Omit for ordinary reminders and updates; updates keep the original access.",
    }),
  ),
  filenamePrefix: optionalString("Optional filename prefix for an ordinary event file"),
});

interface EventToolContext {
  platform: string;
  conversationId: string;
  thread?: string;
  parentMessageId?: string;
  conversationKind: ConversationKind;
  userId: string;
  schedule?: MikanToolRunContext["schedule"];
}

interface EventInvocation extends EventToolContext {
  taskId: number;
  signal?: AbortSignal;
}

type EventToolParams = Static<typeof eventSchema>;

const WRITE_VERBS = {
  create: { present: "Writing", past: "Wrote", infinitive: "write" },
  update: { present: "Updating", past: "Updated", infinitive: "update" },
} as const;

export function createEventTool(eventStore: EventStore) {
  let eventContext: EventToolContext | null = null;

  const tool = defineTool({
    name: "event",
    description:
      "CRUD tool for scheduled events owned by the current office. Other offices' events cannot be listed, read, changed, or deleted. New events run in the current session, including its thread or topic. Updates keep the original session. Event text must be self-contained.",
    parameters: eventSchema,
    execute: async (params, api, { abortSignal: signal }) => {
      signal?.throwIfAborted();
      if (!eventContext) {
        throw new Error("Event context not configured");
      }
      if (
        eventStore.address.platform !== eventContext.platform ||
        eventStore.address.conversationId !== eventContext.conversationId
      )
        throw new Error("Event context does not match the current office");
      return textToolResult(
        await runEventAction(eventStore, params, { ...eventContext, taskId: api.taskId, signal }),
      );
    },
  });

  return {
    tool,
    setEventContext: (context: EventToolContext) => {
      eventContext = context;
    },
  };
}

async function runEventAction(
  eventStore: EventStore,
  params: EventToolParams,
  context: EventInvocation,
): Promise<string> {
  const action = params.action ?? "create";
  if (action === "list") {
    const events = await eventStore.list();
    return JSON.stringify({ conversationId: context.conversationId, events }, null, 2);
  }
  if (action === "read") {
    const event = await eventStore.read(requireFilename(params));
    return JSON.stringify(event, null, 2);
  }
  if (action === "delete") {
    const filename = requireFilename(params);
    const writer =
      context.conversationKind === "direct" ? context.schedule?.(context.taskId) : undefined;
    await eventStore.delete(filename, writer);
    return `Deleted event ${filename}`;
  }
  const { schedule, taskId, signal, ...destination } = context;
  const payload = buildToolEventPayload(params, destination);
  const original = action === "update" ? await eventStore.read(requireFilename(params)) : undefined;
  signal?.throwIfAborted();
  const personal = original ? original.personalSchedule === true : params.personal === true;
  if (params.personal !== undefined && params.personal !== personal)
    throw new Error("An update cannot change personal access");
  if (personal) {
    if (payload.type === "immediate") throw new Error("Personal events cannot be immediate");
    if (destination.conversationKind !== "direct" || !schedule)
      throw new Error("Personal scheduling requires a verified DM owner for this turn");
    const write = schedule(taskId);
    const filename = original ? write(payload, original.filename) : write(payload);
    return formatEventWriteResult(action, filename, payload);
  }
  const filename =
    original?.filename ??
    newEventFilename(eventStore.address, params.filenamePrefix || payload.type);
  return writeOfficeEvent(eventStore, action, filename, payload);
}

async function writeOfficeEvent(
  eventStore: EventStore,
  action: "create" | "update",
  filename: string,
  payload: EventPayload,
): Promise<string> {
  const verbs = WRITE_VERBS[action];

  log.logInfo(
    `${verbs.present} event file via control plane store: ${filename} (type=${payload.type}, platform=${payload.platform}, conversation=${payload.conversationId})`,
  );

  try {
    const result =
      action === "update"
        ? await eventStore.update(filename, payload)
        : await eventStore.create(filename, payload);
    log.logInfo(
      `${verbs.past} event file via control plane store: ${filename} (${result.size} bytes)`,
    );
  } catch (err) {
    log.logWarning(
      `Failed to ${verbs.infinitive} event file via control plane store: ${filename}`,
      String(err),
    );
    throw err;
  }

  return formatEventWriteResult(action, filename, payload);
}

function buildToolEventPayload(params: EventToolParams, context: EventToolContext): EventPayload {
  if (!params.type) {
    throw new Error("`type` is required for create and update actions");
  }
  if (!params.text?.trim()) {
    throw new Error("`text` is required for create and update actions");
  }

  const payload = buildEventPayload({
    ...context,
    type: params.type,
    text: params.text,
    at: params.at,
    schedule: params.schedule,
    timezone: params.timezone,
  });

  if (payload.type === "one-shot" && new Date(payload.at).getTime() <= Date.now()) {
    throw new Error(
      `\`at\` must be in the future; got ${payload.at} (now=${new Date().toISOString()}). Check the timezone offset.`,
    );
  }

  return payload;
}

function formatEventWriteResult(
  action: "create" | "update",
  filename: string,
  payload: EventPayload,
): string {
  const scheduledVerb = action === "update" ? "Updated" : "Scheduled";
  const immediateVerb = action === "update" ? "Updated" : "Queued";
  const office = payload.platform
    ? `${payload.platform}/${payload.conversationId}`
    : payload.conversationId;
  const suffix = payload.thread ?? payload.parentMessageId;
  const target =
    action === "update" ? `${office} (original session)` : suffix ? `${office}:${suffix}` : office;
  switch (payload.type) {
    case "periodic":
      return `${scheduledVerb} periodic event ${filename} for ${target} (${payload.schedule} ${payload.timezone}). ${formatUpcomingRuns(payload.schedule, payload.timezone)}`;
    case "one-shot":
      return `${scheduledVerb} one-shot event ${filename} for ${target} at ${payload.at}`;
    case "immediate":
      return `${immediateVerb} immediate event ${filename} for ${target}`;
  }
}

function formatUpcomingRuns(schedule: string, timezone: string): string {
  const format = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    weekday: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const runs = upcomingRuns(schedule, timezone, 3).map((run) => {
    const part = (type: Intl.DateTimeFormatPartTypes) =>
      format.formatToParts(run).find((p) => p.type === type)?.value;
    return `${part("weekday")} ${part("year")}-${part("month")}-${part("day")} ${part("hour")}:${part("minute")}`;
  });
  return `Next runs: ${runs.join(", ")} (${timezone})`;
}

function requireFilename(params: EventToolParams): string {
  if (!params.filename) {
    throw new Error("`filename` is required for read, update, and delete actions");
  }
  return validateEventFilename(params.filename);
}

let filenameTime: number | undefined;
const filenameCounts = new Map<string, number>();

function newEventFilename(address: EventStore["address"], value: string): string {
  const now = Date.now();
  if (now !== filenameTime) {
    filenameTime = now;
    filenameCounts.clear();
  }
  const prefix = sanitizeFileSegment(value);
  const key = JSON.stringify([address.platform, address.conversationId, prefix]);
  const count = filenameCounts.get(key) ?? 0;
  filenameCounts.set(key, count + 1);
  return `${prefix}-${now}${count ? `-${count}` : ""}.json`;
}

function sanitizeFileSegment(value: string): string {
  const sanitized = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (sanitized === "work" || sanitized.startsWith("work-")) return `event-${sanitized}`;
  return sanitized || "event";
}

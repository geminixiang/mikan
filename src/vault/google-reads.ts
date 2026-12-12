import { fields, match, page, plan, record, refused, text } from "./read-contract.js";
const opaque = (v: unknown) => {
  const s = match(v, /^[a-zA-Z0-9_-]{1,128}$/);
  return text(s) === s ? s : refused();
};
function term(v: unknown) {
  return match(v, /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,99}$/u);
}
function message(m: Record<string, unknown>) {
  return {
    messageId: opaque(m.messageId),
    threadId: opaque(m.threadId),
    subject: text(m.subject),
    sender: text(m.sender),
    to: text(m.to),
    date: text(m.messageTimestamp),
    snippet: m.snippet === undefined ? "" : text(m.snippet, 2048),
  };
}
export const mailboxReads = {
  search(meta: unknown, input: unknown) {
    const query = term(fields(input, "query").query);
    return plan(
      "gmail.fetch_emails",
      meta,
      { query, detail: "summary", maxResults: 50, includeSpamTrash: false },
      (r) => ({ messages: page(r.messages, message) }),
    );
  },
  get(meta: unknown, input: unknown) {
    const messageId = opaque(fields(input, "messageId").messageId);
    return plan("gmail.get_message", meta, { messageId }, (r) => {
      if (r.messageId !== messageId) return refused();
      return {
        messageId,
        threadId: opaque(r.threadId),
        subject: text(r.subject),
        from: text(r.from),
        to: text(r.to),
        date: text(r.date),
        body: text(r.body, 8192),
      };
    });
  },
  thread(meta: unknown, input: unknown) {
    const threadId = opaque(fields(input, "threadId").threadId);
    return plan("gmail.fetch_message_by_thread_id", meta, { threadId }, (r) => {
      if (r.threadId !== threadId) return refused();
      return {
        threadId,
        messages: page(r.messages, (m) => {
          if (m.threadId !== threadId) return refused();
          return { ...message(m), body: text(m.messageText ?? "", 8192) };
        }),
      };
    });
  },
};
function when(v: unknown) {
  const r = record(v);
  if ((r.date === undefined) === (r.dateTime === undefined)) return refused();
  return {
    time:
      r.date === undefined
        ? match(r.dateTime, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/)
        : match(r.date, /^\d{4}-\d\d-\d\d$/),
    zone: r.timeZone === undefined ? null : match(r.timeZone, /^[A-Za-z][A-Za-z0-9_+/-]{0,63}$/),
  };
}
function event(r: Record<string, unknown>) {
  return {
    id: opaque(r.id),
    title: text(r.summary ?? ""),
    start: when(r.start),
    end: when(r.end),
    location: text(r.location ?? ""),
  };
}
export const calendarReads = {
  list(meta: unknown, input: unknown) {
    fields(input);
    return plan(
      "googlecalendar.list_events",
      meta,
      { calendarId: "primary", maxResults: 50, showDeleted: false },
      (r) => ({ events: page(r.items, event) }),
    );
  },
  get(meta: unknown, input: unknown) {
    const eventId = opaque(fields(input, "eventId").eventId);
    return plan("googlecalendar.get_event", meta, { calendarId: "primary", eventId }, (r) =>
      r.id === eventId ? event(r) : refused(),
    );
  },
};
const doc = "application/vnd.google-apps.document";
function file(r: Record<string, unknown>) {
  if (r.mimeType !== doc || r.driveId != null) return refused();
  return { id: opaque(r.id), name: text(r.name), mimeType: doc };
}
export const driveReads = {
  search(meta: unknown, input: unknown) {
    const name = term(fields(input, "name").name);
    return plan(
      "googledrive.files.list",
      meta,
      {
        q: `trashed = false and mimeType = '${doc}' and name contains '${name}'`,
        spaces: "drive",
        corpora: "user",
        pageSize: 50,
        includeItemsFromAllDrives: false,
        supportsAllDrives: false,
      },
      (r) => ({ files: page(r.files, file) }),
    );
  },
  get(meta: unknown, input: unknown) {
    const fileId = opaque(fields(input, "fileId").fileId);
    return plan("googledrive.files.get", meta, { fileId, includeSharedDrives: false }, (r) =>
      r.id === fileId ? file(r) : refused(),
    );
  },
};

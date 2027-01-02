import MarkdownIt from "markdown-it";
import { errorMessage } from "../../../unknown-values.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { SessionViewToken, SessionViewInteractiveOptions } from "./types.js";
import { InMemoryTokenStore } from "../token-store.js";
import { SessionLinkUnavailable } from "../../../runtime/session-inspection.js";
import type { ConversationResponder } from "../../../runtime/types.js";
import type { SessionViewTokenCreateOptions } from "../../../harness/types.js";
import { createOfficeAddress } from "../../../office/index.js";
import * as log from "../../../log.js";
import {
  escapeHtml as esc,
  jsonResponse as json,
  readJsonBody,
  writePortalPage,
} from "../portal-shell.js";
import { renderSessionPage, renderSessionUnavailable } from "./page.js";
import { reportUserFacingError } from "../../../observability/index.js";
import { createHash } from "node:crypto";
import { connectPublicListener } from "../../public-occurrence.js";
import {
  commandForms,
  commandMatcher,
  HANDLER_NAMES,
  isRetiredNewCommand,
  matchCommand,
  slashForms,
} from "../../commands/manifest.js";
import { matchMagicWord } from "../../intake.js";
import { Type } from "typebox";
import { Value } from "typebox/value";
import {
  assertSessionKeyBelongsToConversation,
  threadSuffixOf,
} from "../../../sessions/session-key.js";

const chatCommands = HANDLER_NAMES.flatMap(commandForms);
const matchAdmin = commandMatcher("admin", { stripMention: true });
const stopCommands = slashForms("stop");

const SessionMessageBodySchema = Type.Object({
  submissionId: Type.String({ pattern: "^[0-9a-f]{32}$" }),
  token: Type.Optional(Type.String()),
  text: Type.Optional(Type.String()),
  session: Type.Optional(Type.String()),
  sessionKey: Type.Optional(Type.String()),
});

const SESSION_VIEW_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

type ViewerOrigin = Pick<SessionViewTokenCreateOptions, "office" | "origin" | "sessionKey">;

interface ViewerReader extends Pick<SessionViewToken, "current" | "inspectSession"> {
  captured: string | Promise<string | undefined>;
  admitted(request: string): Promise<boolean>;
}
const projectNotice =
  "This SSH project is read-only in Session View. Send requests in your Slack DM.";
const interruptedMessage =
  "Session message interrupted; outcome unknown. Do not repeat it. Check what happened first.";

export class InMemorySessionViewTokenStore extends InMemoryTokenStore<SessionViewToken> {
  protected override readonly portal = "session view";
  readonly #origins = new WeakMap<SessionViewToken, ViewerOrigin>();
  readonly #bind;
  constructor(
    issueLinkToken: () => string,
    connect: (
      verify: (actual: SessionViewToken) => ViewerOrigin | undefined,
    ) => (actual: SessionViewToken) => ViewerReader,
  ) {
    super(issueLinkToken);
    this.#bind = connect((actual) => (this.valid(actual) ? this.#origins.get(actual) : undefined));
  }
  private valid(record: SessionViewToken) {
    return this.tokens.get(record.token) === record && Date.now() <= record.expiresAt;
  }
  create(options: SessionViewTokenCreateOptions): SessionViewToken {
    const { office, sessionKey } = options;
    if (
      office &&
      (office.address.platform !== options.platform ||
        office.address.conversationId !== options.conversationId)
    )
      throw new Error("Session viewer office mismatch");
    assertSessionKeyBelongsToConversation(sessionKey, options.conversationId);

    const record: SessionViewToken = this.createRecord(SESSION_VIEW_TOKEN_TTL_MS, {
      platform: options.platform,
      platformUserId: options.platformUserId,
      platformUserName: options.platformUserName || undefined,
      conversationId: options.conversationId,
      sessionKey: options.sessionKey,
      inspectSession: (...args) => viewer.inspectSession(...args),
      current: async () => this.valid(record) && (await viewer.current()) && this.valid(record),
    });
    this.#origins.set(record, Object.freeze({ office, origin: options.origin, sessionKey }));
    const viewer = this.#bind(record);
    submissions.set(
      record,
      Promise.resolve(viewer.captured).then((instance) =>
        instance
          ? new SessionSubmissions(
              JSON.stringify({ session: [record.platform, sessionKey], instance }),
              instance,
              viewer.admitted,
              record.current,
            )
          : undefined,
      ),
    );
    return Object.freeze(record);
  }
}

type SessionStreamEvent =
  | { type: "status"; running: boolean }
  | {
      type: "snapshot" | "refresh";
      timelineHtml: string;
      entryCount: number;
      running: boolean;
    }
  | { type: "error"; message: string; running: boolean };

type Settlement = (sender: SessionSubmissions, error?: string) => void;
const viewers = new Map<string, Map<Settlement, SessionSubmissions>>();
class SessionSubmissions {
  revision = 0;
  pending = 0;
  private lastId?: string;
  constructor(
    readonly scope: string,
    readonly instance: string,
    readonly admitted: ViewerReader["admitted"],
    readonly current: ViewerReader["current"],
  ) {}

  subscribe(listener: Settlement) {
    const group = viewers.get(this.scope) ?? new Map<Settlement, SessionSubmissions>();
    viewers.set(this.scope, group);
    group.set(listener, this);
    return () => {
      if (group.delete(listener) && !group.size) viewers.delete(this.scope);
    };
  }

  start(id: string) {
    if (id !== this.lastId) {
      this.lastId = id;
      this.revision++;
    }
    this.pending++;
    return this.revision;
  }

  private *readers() {
    yield this;
    for (const viewer of viewers.get(this.scope)?.values() ?? []) {
      if (viewer !== this) yield viewer;
    }
  }

  async interrupted(
    check: NonNullable<SessionViewInteractiveOptions["interruptedViewer"]>,
    occurrence: string,
  ) {
    for (const reader of this.readers()) {
      try {
        return await check(reader, occurrence);
      } catch (error) {
        if (!(error instanceof SessionLinkUnavailable)) throw error;
      }
    }
    return false;
  }

  finish(error?: string) {
    this.pending--;
    for (const listener of viewers.get(this.scope)?.keys() ?? []) listener(this, error);
  }
}

const submissions = new WeakMap<SessionViewToken, Promise<SessionSubmissions | undefined>>();
export async function handleSessionViewRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  sessionViewTokenStore?: InMemorySessionViewTokenStore,
  interactive?: SessionViewInteractiveOptions,
): Promise<boolean> {
  if (req.method === "POST" && url.pathname === "/session/message") {
    try {
      await handleSessionMessageRequest(req, res, sessionViewTokenStore, interactive);
    } catch (error) {
      if (!(error instanceof SessionLinkUnavailable)) throw error;
      json(res, 400, { ok: false, error: error.message });
    }
    return true;
  }

  const stream = url.pathname === "/session/stream";
  if (req.method !== "GET" || (!stream && url.pathname !== "/session")) return false;
  if (stream && !interactive) {
    streamError(res, 503, "Session stream is not configured.");
    return true;
  }
  const target = await resolveSessionRequestTarget(
    sessionViewTokenStore,
    url.searchParams.get("token"),
    url.searchParams.get("session"),
  );
  if (!target.ok) {
    if (stream) streamError(res, target.status, target.message);
    else writePortalPage(res, target.status, () => renderSessionUnavailable(target.message));
    return true;
  }
  const { entry, state } = target;
  if (stream && interactive) {
    openSessionStream(req, res, entry, interactive, state);
    return true;
  }

  try {
    const model = await loadSessionViewModel(entry, interactive);
    const address = createOfficeAddress(entry.platform, entry.conversationId);
    const isRunning = interactive?.handler.isRunning(address, entry.sessionKey) ?? false;
    writePortalPage(res, 200, () =>
      renderSessionPage({
        timelineHtml: renderTimelineItems(model),
        entryCount: model.entryCount,
        readOnlyMessage: interactive?.project?.(address) ? projectNotice : undefined,
        entry,
        isRunning: isRunning || state.pending > 0,
      }),
    );
  } catch (error) {
    if (error instanceof SessionLinkUnavailable) {
      writePortalPage(res, 400, () => renderSessionUnavailable(error.message));
      return true;
    }
    reportSessionError(
      error,
      entry,
      "render_session",
      `Failed to render session ${entry.sessionKey}`,
    );
    writePortalPage(res, 500, () =>
      renderSessionUnavailable("The session could not be loaded right now."),
    );
  }

  return true;
}

type SessionRequestTarget =
  | { ok: true; entry: SessionViewToken; state: SessionSubmissions }
  | { ok: false; status: 400 | 503; message: string };

async function resolveSessionRequestTarget(
  sessionViewTokenStore: InMemorySessionViewTokenStore | undefined,
  rawToken: string | null | undefined,
  requestedSession: string | null | undefined,
): Promise<SessionRequestTarget> {
  if (!sessionViewTokenStore) {
    return { ok: false, status: 503, message: "Session view is not configured." };
  }
  const token = rawToken?.trim() ?? "";
  const entry = token ? sessionViewTokenStore.peek(token) : undefined;
  if (!entry) {
    return {
      ok: false,
      status: 400,
      message:
        "This session link is invalid or has expired. Send /pi-session again in the original conversation.",
    };
  }
  const requested = requestedSession?.trim() || entry.sessionKey;
  const state = await submissions.get(entry);
  if (!state || requested !== entry.sessionKey || !(await entry.current())) {
    return {
      ok: false,
      status: 400,
      message:
        "This link cannot open the selected session. Send /pi-session again in the original conversation.",
    };
  }
  return { ok: true, entry, state };
}

function streamError(res: ServerResponse, status: number, message: string) {
  res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" });
  res.end(message);
}

function openSessionStream(
  req: IncomingMessage,
  res: ServerResponse,
  entry: SessionViewToken,
  interactive: SessionViewInteractiveOptions,
  state: SessionSubmissions,
) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-store",
    Connection: "keep-alive",
  });
  const address = createOfficeAddress(entry.platform, entry.conversationId);
  const isRunning = () => interactive.handler.isRunning(address, entry.sessionKey);

  let writes = Promise.resolve();
  const send = (event: SessionStreamEvent | Promise<SessionStreamEvent>) => {
    const { revision, pending } = state;
    writes = writes
      .then(async () => {
        if (res.destroyed || res.writableEnded) return;
        const payload = await event;
        if (!(await entry.current())) {
          res.end();
          return;
        }
        const running = pending > 0 || payload.running;
        res.write(`data: ${JSON.stringify({ ...payload, revision, running })}\n\n`);
      })
      .catch(() => {
        res.end();
      });
  };
  const refresh = (type: "snapshot" | "refresh", active: boolean) =>
    send(
      refreshTimeline(entry, type, active, interactive).catch(
        (): SessionStreamEvent => ({
          type: "error",
          message: "Session no longer available",
          running: active,
        }),
      ),
    );
  const active = isRunning();
  send({ type: "status", running: active });
  refresh("snapshot", active);
  const unsubscribe = state.subscribe((sender, message) => {
    if (sender !== state && !message) return;
    send(
      message
        ? { type: "error", message, running: isRunning() }
        : { type: "status", running: isRunning() },
    );
  });
  const unsubscribeRun = interactive.runEvents.subscribe(address, entry.sessionKey, (event) => {
    if (event.type === "run_started") send({ type: "status", running: true });
    if (event.type === "run_ended") refresh("refresh", false);
  });
  const heartbeat = setInterval(() => {
    res.write(": keep-alive\n\n");
  }, 15000);

  req.on("close", () => {
    clearInterval(heartbeat);
    unsubscribe();
    unsubscribeRun();
  });
}

function requiresChatApp(text: string) {
  return (
    matchCommand(text, chatCommands) ||
    matchAdmin(text) ||
    isRetiredNewCommand(text) ||
    (matchMagicWord(text) && matchCommand(text, stopCommands, { stripMention: true }))
  );
}

async function handleSessionMessageRequest(
  req: IncomingMessage,
  res: ServerResponse,
  sessionViewTokenStore?: InMemorySessionViewTokenStore,
  interactive?: SessionViewInteractiveOptions,
): Promise<void> {
  const reject = (status: number, error: string) => json(res, status, { ok: false, error });
  if (!interactive) return reject(503, "Session chat is not configured.");
  const body = await readJsonBody(req, res, 1024 * 1024);
  if (!body) return;
  if (!Value.Check(SessionMessageBodySchema, body))
    return reject(400, "Missing or invalid submission ID.");
  const token = body.token?.trim();
  const text = body.text?.trim();
  if (!token || !text) return reject(400, "Missing token or text.");
  const target = await resolveSessionRequestTarget(sessionViewTokenStore, token, body.session);
  if (!target.ok) return reject(target.status, target.message);
  const { entry, state } = target;
  const requested = body.sessionKey?.trim();
  if (requested && requested !== entry.sessionKey) return reject(400, "Session target mismatch.");
  if (interactive.project?.(createOfficeAddress(entry.platform, entry.conversationId)))
    return reject(403, projectNotice);
  if (requiresChatApp(text))
    return reject(400, "Send commands in the original chat app, not in Session View.");
  const bot = interactive.botsByPlatform[entry.platform];
  if (!bot) return reject(503, `No bot configured for ${entry.platform}.`);

  const conversationKind = bot.conversationKindOf(entry.conversationId);
  const ts = `viewer:${createHash("sha256").update(entry.token).digest("hex")}:${body.submissionId}`;
  const { interruptedViewer } = interactive;
  if (!interruptedViewer) return reject(503, "Session view messages are unavailable.");
  const interrupted = await interruptedViewer(state, ts);
  if (!(await entry.current())) return reject(400, "Session link no longer available.");
  if (interrupted) return reject(409, interruptedMessage);
  const { users } = bot.getMessagingInfo();
  const actor = entry.platformUserId;
  const user = entry.platformUserName
    ? undefined
    : users.find((candidate) => candidate.id === actor);
  const platformUserName =
    entry.platformUserName || user?.userName || user?.displayName || "unknown";
  const responder: ConversationResponder = {
    respond: ignoreResponse,
    replaceResponse: ignoreResponse,
    respondDiagnostic: ignoreResponse,
    setTyping: ignoreResponse,
    setWorking: ignoreResponse,
    uploadFile: ignoreResponse,
    deleteResponse: ignoreResponse,
  };
  const commit =
    interactive.connectPublic &&
    connectPublicListener(
      entry.platform,
      interactive.connectPublic,
      () => "session-view",
    )({
      conversation: entry.conversationId,
      thread: threadSuffixOf(entry.sessionKey) ?? undefined,
      kind: conversationKind,
      type: "session_view",
      viewerSubmission: Object.freeze({
        scope: state.scope,
        instance: state.instance,
        current: state.current,
      }),
      occurrence: ts,
      nativeId: ts,
      actor,
      actorName: platformUserName,
      text,
      materialize: async () => [],
      responder,
      bot,
    });
  if (!commit) return reject(503, "Session view messages are unavailable.");
  const revision = state.start(body.submissionId);
  const report = (error: unknown) => {
    reportSessionError(error, entry, "interactive_message", "Session view message failed", {
      messageId: ts,
      textLength: text.length,
    });
    return "Session message failed";
  };
  void commit()
    .catch(report)
    .then(async (failure) => {
      if (await state.interrupted(interruptedViewer, ts)) return interruptedMessage;
      return typeof failure === "string" ? failure : undefined;
    })
    .then(
      (message) => state.finish(message),
      (error) => state.finish(report(error)),
    );

  res.setHeader("Mikan-Submission-Revision", revision);
  json(res, 202, { ok: true, accepted: true });
}

function reportSessionError(
  error: unknown,
  entry: SessionViewToken,
  operation: "render_session" | "interactive_message",
  message: string,
  details?: { messageId: string; textLength: number },
): void {
  log.logWarning(`[${entry.conversationId}] ${message}`, errorMessage(error));
  reportUserFacingError(error, {
    domain: "session_view",
    surface: "session_view",
    operation,
    severity: "error",
    platform: entry.platform,
    context: { conversationId: entry.conversationId, sessionKey: entry.sessionKey, ...details },
  });
}

async function ignoreResponse(): Promise<void> {}

async function refreshTimeline(
  entry: SessionViewToken,
  type: "snapshot" | "refresh",
  running: boolean,
  interactive: SessionViewInteractiveOptions,
): Promise<SessionStreamEvent> {
  const model = await loadSessionViewModel(entry, interactive);
  return {
    type,
    timelineHtml: renderTimelineItems(model),
    entryCount: model.entryCount,
    running,
  };
}

type SessionViewModel = Awaited<ReturnType<typeof loadSessionViewModel>>;
type SessionViewItem = SessionViewModel["items"][number];

const markdown = new MarkdownIt({
  html: false,
  linkify: true,
  breaks: true,
});

const defaultLinkOpen = markdown.renderer.rules.link_open;
markdown.renderer.rules.link_open = (tokens, idx, options, env, self) => {
  const token = tokens[idx];
  token?.attrSet("target", "_blank");
  token?.attrSet("rel", "noreferrer noopener");
  return defaultLinkOpen
    ? defaultLinkOpen(tokens, idx, options, env, self)
    : self.renderToken(tokens, idx, options);
};

function renderTimelineItems({ items, interrupted }: SessionViewModel): string {
  const timeline = items.map(renderItem);
  if (interrupted)
    timeline.push(
      `<div class="system-event" role="alert"><span class="event-text">${esc(interruptedMessage)}</span></div>`,
    );
  return timeline.length > 0
    ? timeline.join("\n")
    : `<div class="system-event"><span class="event-dot"></span><span class="event-text">No messages yet — send one to the bot, then refresh.</span></div>`;
}

export function parseUserBody(raw: string): {
  timestamp: string | null;
  username: string | null;
  threadTs: string | null;
  header: string | null;
  content: string;
} {
  const match = raw.match(
    /^(?:\[([0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}[+-][0-9]{2}:[0-9]{2})\]\s*)?\[([^\]]+)\](?:\s*\[in-thread:([^\]]+)\])?:\s*([\s\S]*)$/,
  );
  if (!match)
    return { timestamp: null, username: null, threadTs: null, header: null, content: raw };
  const [, timestamp, username, threadTs, content] = match;
  const header = [
    timestamp ? `[${timestamp}]` : "",
    `[${username}]`,
    threadTs ? `[in-thread:${threadTs}]` : "",
  ]
    .filter(Boolean)
    .join(" ");
  return {
    timestamp: timestamp ?? null,
    username: username ?? null,
    threadTs: threadTs ?? null,
    header,
    content: content ?? "",
  };
}

const copyButton = `<div class="msg-actions"><button class="copy-action-btn" type="button" data-copy-button data-copy-label="Copy message" aria-label="Copy message" title="Copy message"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2" stroke="currentColor" stroke-width="1.8"></rect><path d="M6 15H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v1" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"></path></svg></button></div>`;

function renderItem(item: SessionViewItem): string {
  if (item.kind === "tool") {
    const body = item.body ? `<pre class="tool-output">${esc(item.body)}</pre>` : "";
    return `<div class="tool-block">
  <div class="tool-header">
    <span class="tool-icon"><svg width="10" height="10" viewBox="0 0 10 10" fill="none"><path d="M1.5 2L5 5.5 1.5 9" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/><path d="M6 9h2.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg></span>
    <span class="tool-name">${esc(item.title)}</span>
  </div>
  ${body}
</div>`;
  }

  if (item.kind === "user") {
    const { username, threadTs, header, content } = parseUserBody(item.body);
    const initial = username ? esc(username.slice(0, 2).toUpperCase()) : "U";
    const rawHeader = header ? `<div class="msg-raw-header">${esc(header)}</div>` : "";
    const body = content ? renderMarkdownBlock(content, "user") : "";
    const threadBadge = threadTs
      ? `<div class="thread-badge" title="Thread ${esc(threadTs)}">Thread · <code>${esc(threadTs)}</code></div>`
      : "";
    return `<div class="msg-row msg-user copy-host">
  <div class="msg-main user-main">
    <div class="user-bubble">
      ${rawHeader}
      ${threadBadge}
      ${body}
    </div>
    ${copyButton}
  </div>
  <div class="msg-avatar user-avatar" title="${username ? esc(username) : "User"}">${initial}</div>
</div>`;
  }

  const body = item.body ? renderMarkdownBlock(item.body, "assistant") : "";
  return `<div class="msg-row msg-assistant copy-host">
  <div class="msg-avatar asst-avatar" aria-hidden="true">A</div>
  <div class="msg-main asst-main">
    <div class="asst-card">
      ${body}
    </div>
    ${copyButton}
  </div>
</div>`;
}

function renderMarkdownBlock(text: string, variant: "user" | "assistant"): string {
  return `<div class="msg-body markdown-body markdown-${variant}">${markdown.render(text)}</div>`;
}

export async function loadSessionViewModel(
  token: SessionViewToken,
  interactive?: SessionViewInteractiveOptions,
) {
  const state = await submissions.get(token);
  if (!state) throw new SessionLinkUnavailable();
  const interrupted = await interactive?.interruptedViewer?.(state);
  const lines = await token.inspectSession({ offset: 0, limit: Number.MAX_SAFE_INTEGER });
  const titles = { user: "User", assistant: "Assistant", tool: "Tool result" };
  return {
    sessionKey: token.sessionKey,
    title: "Session",
    interrupted,
    entryCount: lines.length,
    items: lines.map(({ kind, text }) => ({ kind, title: titles[kind], body: text })),
  };
}

import { PRODUCT_NAME } from "../../messages.js";
import { escapeHtml as esc, renderPortalShell, renderPortalError } from "../portal-shell.js";
import { sessionViewScript, sessionViewStyles } from "./client-assets.js";
import type { SessionViewToken } from "./types.js";

interface SessionPageOptions {
  entryCount: number;
  timelineHtml: string;
  entry: SessionViewToken;
  isRunning: boolean;
  readOnlyMessage?: string;
}

export function renderSessionPage({
  entryCount,
  timelineHtml,
  entry,
  isRunning,
  readOnlyMessage,
}: SessionPageOptions): string {
  const { token, expiresAt, sessionKey, conversationId } = entry;

  const body = `<header class="page-head">
      <div>
        <p class="eyebrow">Session</p>
        <h2 class="page-title">Session</h2>
        <p class="page-desc">
          <span><strong data-session-entries>${entryCount}</strong> entries</span>
        </p>
      </div>
      <div class="session-side">
        <span class="session-badge session-badge-status${isRunning ? " is-running" : ""}"><span class="session-badge-dot"></span><strong data-session-status>${esc(isRunning ? "Running" : "Idle")}</strong></span>
        <span class="session-badge">${esc(sessionKey === conversationId ? "Channel" : "Thread")}</span>
      </div>
    </header>

    <div class="session-detail-row">
      <span class="session-detail"><span class="session-detail-label">Session</span><code>${esc(sessionKey)}</code></span>
      <span class="session-detail"><span class="session-detail-label">Expires</span><span>${esc(new Date(expiresAt).toLocaleString())}</span></span>
    </div>

    <div class="timeline-shell">
      <div class="timeline-list" data-timeline-list>
        ${timelineHtml}
      </div>
    </div>

    <button class="jump-latest-btn" type="button" hidden data-jump-latest aria-label="Jump to latest" title="Jump to latest">↓</button>

    ${readOnlyMessage ? `<p class="composer-card">${esc(readOnlyMessage)}</p>` : renderComposer(token, sessionKey)}`;

  const bodyAttributes: Record<string, string> = {
    "data-session-running": isRunning ? "true" : "false",
  };
  if (readOnlyMessage)
    bodyAttributes["data-session-stream"] =
      `/session/stream?${new URLSearchParams({ token, session: sessionKey })}`;
  return renderPortalShell({
    activeView: "session",
    pageTitle: "Session",
    body,
    extraStyles: sessionViewStyles,
    bodyAttributes,
    inlineScript: sessionViewScript,
  });
}

function renderComposer(token: string, sessionKey: string) {
  return `<section class="composer-card">
      <form class="composer-form" data-session-composer>
        <input type="hidden" name="token" value="${esc(token)}">
        <input type="hidden" name="session" value="${esc(sessionKey)}">
        <input type="hidden" name="sessionKey" value="${esc(sessionKey)}">
        <textarea name="text" rows="1" placeholder="Ask mikan in this session… (replies stay in Session View)" required></textarea>
        <span class="composer-status" role="status" data-earlier-failure></span>
        <div class="composer-actions">
          <span class="composer-status" data-composer-status></span>
          <button class="composer-send-btn" type="submit" aria-label="Send" title="Send">↑</button>
        </div>
      </form>
    </section>`;
}

export function renderSessionUnavailable(message: string): string {
  return renderPortalError({
    activeView: "session",
    pageTitle: "Session",
    extraStyles: sessionViewStyles,
    eyebrow: PRODUCT_NAME,
    title: "Session unavailable",
    message,
  });
}

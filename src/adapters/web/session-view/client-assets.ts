export const sessionViewScript = `
    const form = document.querySelector('[data-session-composer]');
    const timelineList = document.querySelector('[data-timeline-list]');
    const jumpLatestBtn = document.querySelector('[data-jump-latest]');
    const statusEl = document.querySelector('[data-session-status]');
    const entriesEl = document.querySelector('[data-session-entries]');
    const composerStatus = form?.querySelector('[data-composer-status]');
    const textarea = form?.querySelector('textarea[name="text"]');
    const submitButton = form?.querySelector('button[type="submit"]');
    let running = document.body.dataset.sessionRunning === 'true';
    let sending = false;
    let draft;
    let revision = 0;
    const earlierFailure = form?.querySelector('[data-earlier-failure]');

    const isNearMessagingBottom = () => window.innerHeight + window.scrollY >= document.body.offsetHeight - 120;
    const scrollToLatest = (behavior = 'smooth') => window.scrollTo({ top: document.body.scrollHeight, behavior });
    const toggleJumpButton = () => {
      if (!jumpLatestBtn) return;
      jumpLatestBtn.hidden = isNearMessagingBottom();
    };
    const updateFollowState = () => {
      if (isNearMessagingBottom()) scrollToLatest('smooth');
      else toggleJumpButton();
    };
    const canSubmit = () => !sending && !running && Boolean(textarea?.value.trim());
    const updateSubmitButtonState = () => {
      if (submitButton) submitButton.disabled = !canSubmit();
    };
    const setRunning = (value, label = 'Running') => {
      running = value;
      document.body.dataset.sessionRunning = value ? 'true' : 'false';
      if (statusEl) statusEl.textContent = value ? label : 'Idle';
      updateSubmitButtonState();
      if (!value && composerStatus && ['Thinking…', 'Checking submission…'].includes(composerStatus.textContent)) {
        composerStatus.textContent = '';
      }
    };

    jumpLatestBtn?.addEventListener('click', () => {
      scrollToLatest('smooth');
      toggleJumpButton();
    });
    document.addEventListener('click', async (event) => {
      const button = event.target instanceof Element ? event.target.closest('[data-copy-button]') : null;
      if (!(button instanceof HTMLButtonElement)) return;
      const label = button.dataset.copyLabel || 'Copy message';
      const source = button.closest('.msg-actions')?.previousElementSibling;
      const text = source instanceof HTMLElement ? (source.innerText || source.textContent || '').trim() : '';
      if (!text) return;
      const setState = (state, transient) => {
        button.dataset.copyState = state;
        button.title = transient;
        button.setAttribute('aria-label', transient);
        window.setTimeout(() => {
          if (!button.isConnected) return;
          delete button.dataset.copyState;
          button.title = label;
          button.setAttribute('aria-label', label);
        }, 1200);
      };
      try {
        await navigator.clipboard.writeText(text);
        setState('done', 'Copied');
      } catch {
        setState('error', 'Copy failed');
      }
    });
    window.addEventListener('scroll', toggleJumpButton, { passive: true });

    if (textarea) {
      const resize = () => {
        textarea.style.height = 'auto';
        textarea.style.height = Math.min(textarea.scrollHeight, 240) + 'px';
      };
      textarea.addEventListener('input', () => {
        draft = undefined;
        resize();
        updateSubmitButtonState();
      });
      textarea.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' || event.shiftKey) return;
        if (event.isComposing || event.keyCode === 229) return;
        event.preventDefault();
        if (!running && !sending) form?.requestSubmit();
      });
      resize();
    }

    setRunning(running);

    const streamUrl = form
      ? '/session/stream?token=' + encodeURIComponent(form.token.value) + '&session=' + encodeURIComponent(form.session.value)
      : document.body.dataset.sessionStream;
    if (streamUrl) {
      const source = new EventSource(streamUrl);
      source.onmessage = (event) => {
        const payload = JSON.parse(event.data);
        if (payload.type === 'snapshot' || payload.type === 'refresh') {
          if (timelineList) timelineList.innerHTML = payload.timelineHtml;
          if (entriesEl) entriesEl.textContent = String(payload.entryCount);
          updateFollowState();
        }
        if (payload.revision < revision) {
          if (payload.type === 'error' && earlierFailure) earlierFailure.textContent = 'An earlier session message failed.';
          return;
        }
        if (earlierFailure && !payload.running) earlierFailure.textContent = '';
        if (payload.type === 'error' && composerStatus) composerStatus.textContent = payload.message || 'Something went wrong';
        revision = payload.revision;
        setRunning(Boolean(payload.running));
        if (payload.type === 'status' && running && composerStatus) composerStatus.textContent = 'Thinking…';
      };
    }

    form?.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!composerStatus || !canSubmit()) return;
      const retry = draft !== undefined;
      const submissionId = draft ??= Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
      const text = textarea.value.trim();
      sending = true;
      composerStatus.textContent = 'Sending…';
      updateSubmitButtonState();
      try {
        const response = await fetch('/session/message', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ submissionId, token: form.token.value, session: form.session.value, sessionKey: form.sessionKey.value, text }),
        });
        const payload = await response.json();
        if (!response.ok || !payload.ok) throw new Error(payload.error || 'Request failed');
        if (draft === submissionId) {
          draft = undefined;
          textarea.value = '';
          textarea.style.height = 'auto';
        }
        const accepted = Number(response.headers.get('Mikan-Submission-Revision'));
        if (accepted > revision) {
          revision = accepted;
          composerStatus.textContent = retry ? 'Checking submission…' : 'Thinking…';
          setRunning(true, retry ? 'Pending' : 'Running');
        }
        if (composerStatus.textContent === 'Sending…') composerStatus.textContent = '';
        scrollToLatest('smooth');
      } catch (err) {
        composerStatus.textContent = err && err.message ? err.message : String(err);
      } finally {
        sending = false;
        updateSubmitButtonState();
      }
    });

    toggleJumpButton();
`;

export const sessionViewStyles = `
  :root {
    --user-bg: #18181b;
    --user-text: #fafafa;

    --asst-border: #22c55e;
    --asst-avatar-bg: #f0fdf4;
    --asst-avatar-text: #16a34a;

    --tool-bg: #0d1117;
    --tool-header: #161b22;
    --tool-text: #c9d1d9;
    --tool-accent: #58a6ff;
  }

  body {

    padding-bottom: calc(140px + env(safe-area-inset-bottom, 0px));
    overflow-x: hidden;
  }

  .session-side {
    display: flex; flex-direction: column; align-items: flex-end; gap: 8px;
    flex-shrink: 0;
  }
  .session-badge {
    display: inline-flex; align-items: center; gap: 8px;
    padding: 6px 11px; border: 1px solid var(--border); border-radius: 999px;
    background: rgba(255,255,255,0.7); font-size: 0.78rem; color: var(--muted);
    line-height: 1;
  }
  .session-badge strong { color: var(--text); font-weight: 600; }
  .session-badge-status.is-running {
    background: #fff7ed; border-color: rgba(217, 119, 6, 0.18); color: #9a3412;
  }
  .session-badge-dot {
    width: 7px; height: 7px; border-radius: 50%;
    background: #a1a1aa; flex-shrink: 0;
  }
  .session-badge-status.is-running .session-badge-dot {
    background: #d97706; box-shadow: 0 0 0 4px rgba(217, 119, 6, 0.14);
  }

  .session-detail-row {
    display: flex; flex-wrap: wrap; gap: 8px;
    padding: 12px 14px; border: 1px solid var(--border); border-radius: 14px;
    background: rgba(255,255,255,0.6);
  }
  .session-detail {
    display: inline-flex; align-items: center; gap: 8px; min-width: 0;
    padding: 4px 10px; border-radius: 10px; background: rgba(0, 0, 0, 0.025);
    color: var(--muted); font-size: 0.78rem;
  }
  .session-detail-label {
    text-transform: uppercase; letter-spacing: 0.08em;
    font-size: 0.68rem; color: var(--subtle);
  }
  .session-detail code {
    min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    font-size: 0.74rem; padding: 0;
  }

  .timeline-shell {
    padding: 20px 0;
  }

  .timeline-list {
    display: flex;
    flex-direction: column;
    gap: 14px;
    min-width: 0;
  }

  .copy-host {
    position: relative;
  }

  .msg-actions {
    height: 32px;
    display: flex;
    align-items: center;
    gap: 8px;
    margin-top: 8px;
    opacity: 0;
    visibility: hidden;
    transition: opacity 140ms ease, visibility 140ms ease;
  }

  .copy-host:is(:hover, :focus-within) .msg-actions,
  .timeline-list > .copy-host:last-child .msg-actions,
  .copy-action-btn[data-copy-state] {
    opacity: 1;
    visibility: visible;
  }

  .copy-action-btn {
    width: 24px;
    height: 24px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border: 0;
    border-radius: 0;
    background: transparent;
    color: rgba(63,63,70,0.8);
    transition: color 140ms ease, opacity 140ms ease;
    cursor: pointer;
    padding: 0;
    appearance: none;
  }

  .copy-action-btn:hover,
  .copy-action-btn[data-copy-state='done'] {
    color: rgba(24,24,27,0.96);
  }

  .copy-action-btn[data-copy-state='done'] svg {
    position: absolute;
    opacity: 0;
    transform: scale(0.6);
    pointer-events: none;
  }

  .copy-action-btn svg {
    transition: opacity 140ms ease, transform 140ms ease;
  }

  .copy-action-btn[data-copy-state='done']::before {
    content: '';
    width: 14px;
    height: 14px;
    background-color: currentColor;
    -webkit-mask: url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2.5' stroke-linecap='round' stroke-linejoin='round'><polyline points='4 12 10 18 20 6'/></svg>") center / contain no-repeat;
            mask: url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2.5' stroke-linecap='round' stroke-linejoin='round'><polyline points='4 12 10 18 20 6'/></svg>") center / contain no-repeat;
    animation: copy-check-in 200ms ease-out both;
  }

  @keyframes copy-check-in {
    from { opacity: 0; transform: scale(0.6); }
    to { opacity: 1; transform: scale(1); }
  }

  @media (prefers-reduced-motion: reduce) {
    .copy-action-btn svg,
    .copy-action-btn[data-copy-state='done']::before {
      transition: none;
      animation: none;
    }
  }

  .copy-action-btn[data-copy-state='error'] {
    color: var(--err-text);
  }

  .msg-row {
    display: flex;
    align-items: flex-end;
    gap: 8px;
    padding: 4px 0;
    min-width: 0;
  }

  .msg-user {
    justify-content: flex-end;
  }

  .msg-main {
    min-width: 0;
    display: flex;
    flex-direction: column;
  }

  .user-main {
    max-width: 85%;
    align-items: flex-end;
  }

  .user-bubble {
    max-width: 100%;
    min-width: 0;
    padding: 12px 16px;
    border-radius: 18px 18px 4px 18px;
    background: var(--user-bg);
    color: var(--user-text);
    box-shadow: 0 1px 2px rgba(0,0,0,0.12);
  }

  .msg-raw-header {
    margin-bottom: 8px;
    color: rgba(250, 250, 250, 0.72);
    font-family: 'JetBrains Mono', ui-monospace, monospace;
    font-size: 0.72rem;
    line-height: 1.5;
    white-space: pre-wrap;
    word-break: break-word;
  }

  .thread-badge {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    margin-bottom: 8px;
    padding: 4px 10px;
    border-radius: 999px;
    background: rgba(255,255,255,0.22);
    color: var(--user-text);
    font-size: 0.68rem;
    font-weight: 700;
    letter-spacing: 0.01em;
  }

  .thread-badge code {
    font-size: 0.66rem;
    background: rgba(255,255,255,0.16);
    padding: 1px 6px;
    border-radius: 999px;
    color: inherit;
  }

  .msg-avatar {
    flex: 0 0 28px;
    width: 28px;
    height: 28px;
    border-radius: 50%;
    font-size: 0.68rem;
    font-weight: 700;
    display: flex;
    align-items: center;
    justify-content: center;
    letter-spacing: 0;
  }

  .user-avatar {
    background: #eff6ff;
    border: 1.5px solid #93c5fd;
    color: #1d4ed8;
  }

  .asst-avatar {
    background: var(--asst-avatar-bg);
    border: 1.5px solid var(--asst-border);
    color: var(--asst-avatar-text);
    margin-bottom: 2px;
  }

  .msg-assistant {
    max-width: 85%;
  }

  .asst-main {
    max-width: 100%;
    align-items: flex-start;
  }

  .asst-card {
    min-width: 0;
    max-width: 100%;
    padding: 14px 18px;
    border: 1px solid var(--border);
    border-radius: 18px 18px 18px 4px;
    background: var(--surface);
    box-shadow: 0 1px 3px rgba(0,0,0,0.04);
  }

  .tool-name, .tool-output, .markdown-body code {
    font-family: 'JetBrains Mono', 'Fira Code', ui-monospace, monospace;
  }

  .tool-block {
    max-width: 92%;
    border-radius: 10px;
    overflow: hidden;
    border: 1px solid rgba(255,255,255,0.06);
    box-shadow: 0 2px 8px rgba(0,0,0,0.16);
    margin: 2px 0;
  }

  .tool-header {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 14px;
    background: var(--tool-header);
    border-bottom: 1px solid rgba(255,255,255,0.06);
    overflow: hidden;
  }

  .tool-icon {
    color: var(--tool-accent);
    flex-shrink: 0;
    display: flex;
    align-items: center;
  }

  .tool-name {
    flex: 1;
    font-size: 0.75rem;
    font-weight: 500;
    color: var(--tool-accent);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .tool-output {
    padding: 12px 14px;
    background: var(--tool-bg);
    color: var(--tool-text);
    font-size: 0.78rem;
    line-height: 1.6;
    white-space: pre-wrap;
    word-break: break-word;
    overflow: auto;
    max-height: 400px;
  }


  .markdown-body {
    font-family: 'DM Sans', system-ui, sans-serif;
    font-size: 0.9rem;
    line-height: 1.65;
    word-break: break-word;
  }

  .markdown-body > *:first-child { margin-top: 0; }
  .markdown-body > *:last-child { margin-bottom: 0; }
  .markdown-body :is(p, ul, ol, blockquote, pre, table, hr) {
    margin: 0 0 0.85em;
  }

  .markdown-body :is(h1, h2, h3, h4, h5, h6) {
    margin: 0 0 0.55em;
    line-height: 1.25;
    font-weight: 700;
    letter-spacing: -0.01em;
  }

  .markdown-body h1 { font-size: 1.4rem; }
  .markdown-body h2 { font-size: 1.22rem; }
  .markdown-body h3 { font-size: 1.08rem; }
  .markdown-body :is(h4, h5, h6) { font-size: 0.95rem; }

  .markdown-body :is(ul, ol) {
    padding-left: 1.3em;
  }

  .markdown-body li + li {
    margin-top: 0.22em;
  }

  .markdown-body blockquote {
    padding-left: 12px;
    border-left: 3px solid rgba(34, 197, 94, 0.35);
    opacity: 0.95;
  }

  .markdown-body a {
    color: inherit;
    text-decoration: underline;
    text-underline-offset: 2px;
  }

  .markdown-body code {
    font-size: 0.82em;
    padding: 0.16em 0.38em;
    background: var(--inline-code, #f4f4f5);
    color: var(--code-color, #27272a);
    border-radius: 6px;
  }

  .markdown-body pre {
    background: var(--code-block, #0f172a);
    overflow-x: auto;
    border-radius: 12px;
    padding: 12px 14px;
  }

  .markdown-body pre code {
    display: block;
    padding: 0;
    border-radius: 0;
    background: transparent;
    color: inherit;
    font-size: 0.82rem;
    line-height: 1.6;
  }

  .markdown-body table {
    width: 100%;
    border-collapse: collapse;
    font-size: 0.85rem;
  }

  .markdown-body :is(th, td) {
    padding: 8px 10px;
    border: 1px solid var(--border);
    text-align: left;
    vertical-align: top;
  }

  .markdown-body img {
    max-width: 100%;
    border-radius: 12px;
  }

  .markdown-user {
    --inline-code: rgba(255,255,255,0.14);
    --code-color: var(--user-text);
    --code-block: rgba(255,255,255,0.08);
  }
  .markdown-user pre { border: 1px solid var(--code-block); }
  .markdown-user table :is(th, td) { border-color: rgba(255,255,255,0.16); }

  .markdown-assistant pre { color: #e5e7eb; }

  .system-event {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    padding: 10px 0;
    color: var(--subtle);
    font-size: 0.775rem;
  }

  .event-dot {
    width: 4px;
    height: 4px;
    border-radius: 50%;
    background: var(--subtle);
    flex-shrink: 0;
    opacity: 0.6;
  }

  .event-text {
    color: var(--muted);
  }

  p { color: var(--muted); font-size: 0.9rem; line-height: 1.5; }

  .status.err { border: 1px solid rgba(185, 28, 28, 0.12); }

  .composer-card, .jump-latest-btn {
    position: fixed;
    left: calc(72px + (100vw - 72px) / 2);
    transform: translateX(-50%);
    border: 1px solid var(--border);
  }

  .composer-card {
    bottom: calc(16px + env(safe-area-inset-bottom, 0px));
    width: min(960px, calc(100vw - 96px));
    padding: 10px 12px 10px 14px;
    border-radius: 22px;
    background: rgba(250, 248, 244, 0.92);
    box-shadow: 0 12px 36px rgba(0,0,0,0.10), 0 2px 6px rgba(0,0,0,0.04);
    backdrop-filter: blur(14px);
    -webkit-backdrop-filter: blur(14px);
    z-index: 20;
  }

  .composer-form {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .jump-latest-btn {
    bottom: calc(env(safe-area-inset-bottom, 0px) + 120px);
    z-index: 25;
    width: 42px;
    height: 42px;
    border-radius: 999px;
    background: var(--bg);
    color: var(--text);
    font: 700 1rem/1 'DM Sans', sans-serif;
    box-shadow: 0 10px 30px rgba(0,0,0,0.12);
    cursor: pointer;
    backdrop-filter: blur(10px);
    outline: none;
    appearance: none;
    -webkit-tap-highlight-color: transparent;
  }

  .jump-latest-btn:hover {
    transform: translateX(-50%) translateY(-1px);
    background: #e8e3d9;
  }

  .jump-latest-btn:focus,
  .jump-latest-btn:active {
    outline: none;
  }

  .jump-latest-btn:focus-visible {
    box-shadow: 0 10px 30px rgba(0,0,0,0.12), 0 0 0 3px rgba(0,0,0,0.08);
  }

  .composer-form textarea {
    width: 100%;
    resize: none;
    overflow-y: auto;
    min-height: 28px;
    max-height: 200px;
    padding: 6px 6px 2px;
    border: 0;
    border-radius: 0;
    font: inherit;
    color: var(--text);
    background: transparent;
  }

  .composer-form textarea::placeholder {
    color: rgba(63,63,70,0.55);
  }

  .composer-form textarea:focus {
    outline: none;
  }

  .composer-actions {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }

  .composer-status { color: var(--muted); font-size: 13px; }
  [data-earlier-failure]:empty { display: none; }

  .composer-send-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 32px;
    height: 32px;
    border: none;
    border-radius: 999px;
    background: #d97706;
    color: #ffffff;
    font: 700 1rem/1 'DM Sans', sans-serif;
    cursor: pointer;
    box-shadow: 0 10px 24px rgba(217, 119, 6, 0.26);
    transition: transform 120ms, filter 120ms, box-shadow 120ms, background 120ms;
  }

  .composer-send-btn:hover:not(:disabled) {
    transform: translateY(-1px);
    filter: saturate(1.06) brightness(0.98);
    box-shadow: 0 12px 28px rgba(217, 119, 6, 0.32);
  }

  .composer-send-btn:focus-visible {
    outline: 2px solid rgba(217, 119, 6, 0.28);
    outline-offset: 3px;
  }

  .composer-send-btn:disabled {
    background: #d4d4d8;
    color: rgba(24, 24, 27, 0.45);
    box-shadow: none;
    transform: none;
    filter: none;
    cursor: wait;
    opacity: 0.55;
  }

  @media (max-width: 900px) {
    .composer-card {
      left: 50%;
      width: min(960px, calc(100vw - 24px));
    }
    .jump-latest-btn { left: 50%; }
  }

  @media (max-width: 600px) {
    body { padding-bottom: calc(130px + env(safe-area-inset-bottom, 0px)); }

    .composer-card {
      width: calc(100vw - 16px);
      bottom: calc(8px + env(safe-area-inset-bottom, 0px));
      padding: 8px 10px;
      border-radius: 18px;
    }

    .session-side { align-items: flex-start; flex-direction: row; }

    .msg-assistant,
    .tool-block { max-width: 100%; }

    .asst-avatar { display: none; }

    .asst-card { border-radius: 4px 14px 14px 14px; }
  }
`;

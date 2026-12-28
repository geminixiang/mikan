import { THINKING_LEVELS } from "../../../settings/index.js";

export const ADMIN_API_PREFIX = "/admin/api/";

export const adminViewFunctionsScript = `    const conversationSep = defaultConversationKey.indexOf(':');
    const conversationScope = {
      conversationId: defaultConversationKey.slice(conversationSep + 1),
      platform: defaultConversationKey.slice(0, conversationSep),
    };
    const byId = id => document.getElementById(id);
    function escHtml(str) {
      return String(str).replace(/[&<>"']/g, (c) => (
        {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]
      ));
    }
    async function copyToClipboard(text) {
      try { await navigator.clipboard.writeText(text); } catch { prompt('Copy this link:', text); }
    }
    document.addEventListener('click', (event) => {
      const target = event.target instanceof Element
        ? event.target.closest('[data-admin-action]')
        : null;
      if (!target) return;
      switch (target.dataset.adminAction) {
        case 'preview-file':
          void previewFile(target.dataset.filePath || '');
          break;
        case 'copy-link':
          void copyToClipboard(target.dataset.copyText || '');
          break;
        case 'delete-event':
          void deleteEvent(target.dataset.eventName || '', target);
          break;
      }
    });
    function apiGet(path, params = {}) {
      const query = Object.entries({ ...conversationScope, ...params, token: adminToken })
        .map(([key, value]) => key + '=' + encodeURIComponent(value)).join('&');
      return requestAdminJson('${ADMIN_API_PREFIX}' + path + '?' + query);
    }
    function apiPost(path, body) {
      return requestAdminJson('${ADMIN_API_PREFIX}' + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: adminToken, ...conversationScope, ...body }),
      });
    }
    async function requestAdminJson(url, options) {
      const r = await (options ? fetch(url, options) : fetch(url));
      const data = await r.json();
      if (!r.ok) throw new Error(data.error || ('HTTP ' + r.status));
      return data;
    }
    function parseModelRef(value) {
      const slash = value.indexOf('/');
      if (slash <= 0 || slash === value.length - 1) return { provider: '', model: '' };
      return { provider: value.slice(0, slash), model: value.slice(slash + 1) };
    }
    const unloadedPanes = new Map([
      ['settings', loadSettings],
      ['workspace', loadWorkspace],
      ['skills', loadSkills],
      ['events', loadConversationEvents],
    ]);

    function selectPane(key) {
      document.querySelectorAll('[data-pane]').forEach((node) => {
        const active = node.dataset.pane === key;
        node.classList.toggle('active', active);
        if (node.hasAttribute('aria-current')) node.setAttribute('aria-current', active ? 'page' : 'false');
      });
      const loader = unloadedPanes.get(key);
      if (loader) {
        unloadedPanes.delete(key);
        loader();
      }
    }

    function initRailNav() {
      document.querySelectorAll('.rail-link').forEach((btn) => {
        btn.addEventListener('click', () => selectPane(btn.dataset.pane));
      });
      selectPane('settings');
    }


    const loadingMessage = '<div class="loading-msg">Loading…</div>';

    async function loadPanel(id, path, display, { preview, params, loading = loadingMessage } = {}) {
      const container = byId(id);
      container.innerHTML = loading;
      if (preview) {
        const pane = byId(preview.id);
        if (pane) pane.innerHTML = '<div class="placeholder-msg">' + preview.hint + '</div>';
      }
      try {
        container.innerHTML = display(await apiGet(path, params));
      } catch (err) {
        container.innerHTML = '<div class="err-msg">' + escHtml(err.message) + '</div>';
      }
    }

    function loadSettings() {
      return loadPanel('settings-content', 'conversation-state', renderSettings);
    }

    function renderConfigCard(title, content, action, buttonLabel, resultId) {
      return '<div class="config-block"><h3 class="card-subtitle">' + title + '</h3>' + content +
        '<button class="primary-action-btn" onclick="' + action + '(this)">' + buttonLabel + '</button>' +
        '<div id="' + resultId + '" class="inline-result" style="display:none"></div></div>';
    }

    function renderOptions(choices, selected) {
      return choices.map((value) => {
        const label = escHtml(value);
        return '<option value="' + label + '"' + (selected === value ? ' selected' : '') + '>' + label + '</option>';
      }).join('');
    }
    function renderSettings(data) {
      const modelRef = data.provider && data.model ? data.provider + '/' + data.model : '';
      const thinkingOpts = renderOptions(${JSON.stringify(THINKING_LEVELS)}, data.thinkingLevel);
      const replyModeOpts = renderOptions(['top-level','thread'], data.slack?.replyMode || 'top-level');
      return [
        '<div class="config-grid">',
          renderConfigCard('Model', [
            '<div class="config-row config-row-stack"><label>Model</label><input id="m-model-ref" placeholder="provider/model" value="' + escHtml(modelRef) + '"></div>',
            '<div class="config-row"><label>Thinking</label><select id="m-thinking">' + thinkingOpts + '</select></div>',
          ].join(''), 'saveModel', 'Save model', 'model-save-result'),

          renderConfigCard('Slack', [
            '<div class="config-row"><label>Reply mode</label><select id="m-slack-reply-mode">' + replyModeOpts + '</select></div>',
          ].join(''), 'saveSlack', 'Save Slack', 'slack-save-result'),
        '</div>',
      ].join('');
    }

    async function saveModel(btn) {
      const { provider, model } = parseModelRef(byId('m-model-ref').value.trim());
      const thinkingLevel = byId('m-thinking').value;
      const result = byId('model-save-result');
      if (!provider || !model) {
        return showSettingResult(result, 'err', 'Provider and model are required');
      }
      await saveConversationSetting(btn, result, 'model', { provider, model, thinkingLevel }, 'Save model');
    }

    async function saveSlack(btn) {
      const replyMode = byId('m-slack-reply-mode').value;
      const result = byId('slack-save-result');
      await saveConversationSetting(btn, result, 'slack', { replyMode }, 'Save Slack');
    }

    function saveConversationSetting(btn, result, setting, values, label, onSaved) {
      return saveSetting(btn, result, 'conversations/' + setting, values, label, onSaved);
    }

    function showSettingResult(result, status, text) {
      result.style.display = 'block';
      result.className = 'inline-result ' + status;
      result.textContent = text;
    }

    async function saveSetting(btn, result, path, values, label, onSaved) {
      btn.disabled = true; btn.textContent = 'Saving…'; result.style.display = 'none';
      try {
        await apiPost(path, values);
        showSettingResult(result, 'ok', 'Saved ✓');
        if (onSaved) onSaved();
      } catch (err) {
        showSettingResult(result, 'err', err.message);
      } finally {
        btn.disabled = false; btn.textContent = label;
      }
    }


    function loadWorkspace() {
      const tree = data => data.tree
        ? '<ul class="tree-root">' + renderTreeChildren(data.tree) + '</ul>'
        : '<div class="empty-state">No files</div>';
      return loadPanel('workspace-tree', 'workspace/tree', tree, {
        preview: { id: 'workspace-preview', hint: 'Click a file to preview' },
      });
    }

    function renderTreeChildren(node) {
      if (node.type === 'file') {
        return '<li><button class="tree-file" data-admin-action="preview-file" data-file-path="' + escHtml(node.path) + '">' + escHtml(node.name) + '</button></li>';
      }
      if (!node.children || node.children.length === 0) {
        return '<li><span class="tree-dir empty">' + escHtml(node.name || '.') + '/</span></li>';
      }
      return node.children.map((child) => child.type === 'file'
        ? renderTreeChildren(child)
        : '<li><details open><summary class="tree-dir">' + escHtml(child.name) + '/</summary><ul>' + renderTreeChildren(child) + '</ul></details></li>'
      ).join('');
    }

    function loadPreview(id, path, params, name, label = name) {
      const loading = '<div class="loading-msg">Loading ' + escHtml(name) + '…</div>';
      return loadPanel(id, path, data => {
        const meta = '<div class="preview-meta">' + escHtml(label) + ' · ' + data.size + ' bytes';
        return data.binary
          ? meta + ' · binary</div><div class="placeholder-msg">Binary file — preview not available</div>'
          : meta + '</div><pre class="preview-body">' + escHtml(data.content || '') + '</pre>';
      }, { params, loading });
    }

    function previewFile(path) {
      return loadPreview('workspace-preview', 'workspace/file', { path }, path);
    }

    let skillsCache = [];
    let skillsPrompt = null;

    function skillGroup(directory) {
      const slash = directory.lastIndexOf('/');
      return slash < 0 ? '' : directory.slice(0, slash);
    }

    function skillDisplay(skill) {
      if (skill.conversationRule === '+') {
        return { checkbox: '[+]', suffix: 'conversation load', next: 'unload' };
      }
      if (skill.conversationRule === '-') {
        return { checkbox: '[-]', suffix: 'conversation unload', next: 'inherit' };
      }
      const suffix = skill.conversationRule === '!' ? 'excluded by pattern'
        : skill.source === 'global' ? 'inherited global' : '';
      return { checkbox: skill.enabled ? '[x]' : '[ ]', suffix, next: 'load' };
    }

    function renderAllSkills() {
      const container = byId('skills-content');
      if (container) container.innerHTML = renderSkills();
    }

    function renderSkills() {
      const filterEl = byId('skills-filter');
      const query = filterEl ? filterEl.value.trim().toLowerCase() : '';
      const filtered = query
        ? skillsCache.filter((s) => (s.name + ' ' + s.directory + ' ' + s.description).toLowerCase().includes(query))
        : skillsCache;
      const summaryEl = byId('skills-summary');
      if (summaryEl) {
        summaryEl.textContent = skillsPrompt
          ? 'In prompt: ' + skillsPrompt.listed + ' / ' + skillsPrompt.total + ' skills · ' + skillsPrompt.chars.toLocaleString() + ' chars'
          : '';
      }
      if (!filtered.length) return '<div class="empty-state">No skills available</div>';
      const groups = new Map();
      for (const s of filtered) {
        const key = (s.source === 'conversation' ? 'conversation:' : '') + skillGroup(s.directory);
        groups.set(key, [...(groups.get(key) || []), s]);
      }
      return '<div class="skills-list">' +
        [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([key, items]) =>
          '<div class="skill-group">' + escHtml(key.startsWith('conversation:') ? 'This conversation' + (key.length > 13 ? ' · ' + key.slice(13) : '') : key || 'skills/') + '</div>' +
          items.map((s) => {
            const { checkbox, suffix, next } = skillDisplay(s);
            const dimmed = s.source === 'global' && !s.conversationRule;
            return '<div class="skill-row' + (dimmed ? ' skill-row-dim' : '') + '" data-source="' + escHtml(s.source) + '" data-directory="' + escHtml(s.directory) + '" data-name="' + escHtml(s.name) + '">' +
              '<button class="skill-toggle" title="Cycle inherit / + / -" data-skill-action="toggle" data-state="' + next + '">' + checkbox + '</button>' +
              '<button class="skill-row-btn" data-skill-action="preview">' +
                '<div class="skill-name">' + escHtml(s.name) + '<span class="skill-source skill-source-' + s.source + '">' + s.source + '</span>' + (suffix ? '<span class="skill-state">' + escHtml(suffix) + '</span>' : '') + '</div>' +
                (s.description ? '<div class="skill-desc">' + escHtml(s.description) + '</div>' : '') +
              '</button>' +
              (s.editable ?
                '<div class="skill-row-actions">' +
                  '<button class="mcp-btn" data-skill-action="edit">Edit</button>' +
                  '<button class="mcp-btn mcp-btn-danger" data-skill-action="delete">Delete</button>' +
                '</div>' : '') +
            '</div>';
          }).join('')
        ).join('') + '</div>';
    }

    function applySkillsData(data) {
      skillsCache = Array.isArray(data.skills) ? data.skills : [];
      skillsPrompt = data.prompt || null;
      return renderSkills();
    }

    function loadSkills() {
      return loadPanel('skills-content', 'skills', applySkillsData, {
        preview: { id: 'skills-preview', hint: 'Click a skill to preview SKILL.md' },
      });
    }

    async function toggleSkill(scope, source, directory, state) {
      try {
        const data = await apiPost('skills/toggle', { scope, source, directory, state });
        byId('skills-content').innerHTML = applySkillsData(data);
      } catch (err) {
        alert(err.message);
      }
    }

    function previewSkill(source, directory, name) {
      const preview = byId('skills-preview');
      if (!preview) return;
      if (!source || !directory) {
        preview.innerHTML = '<div class="err-msg">Missing skill source or directory</div>';
        return;
      }
      return loadPreview('skills-preview', 'skills/file', { source, directory },
        name || directory, source + '/' + directory + '/SKILL.md');
    }

    async function deleteSkill(source, directory, name) {
      if (!confirm('Delete skill "' + (name || directory) + '" (' + source + ')?')) return;
      try {
        await apiPost('skills/mutate', { action: 'delete', source, directory });
        await loadSkills();
      } catch (err) {
        alert(err.message);
      }
    }

    byId('skills-content')?.addEventListener('click', (event) => {
      const button = event.target.closest('[data-skill-action]');
      if (!button) return;
      const { source, directory, name } = button.closest('.skill-row').dataset;
      switch (button.dataset.skillAction) {
        case 'toggle': return void toggleSkill('conversation', source, directory, button.dataset.state);
        case 'preview': return void previewSkill(source, directory, name);
        case 'delete': return void deleteSkill(source, directory, name);
        case 'edit': {
          const skill = skillsCache.find(s => s.source === source && s.directory === directory);
          if (skill) void openSkillDialog(skill.source, skill);
        }
      }
    });

    let skillSource = null;

    async function openSkillDialog(scope, existing) {
      byId('skill-dialog-eyebrow').textContent = scope === 'global' ? 'Global skill' : 'Conversation skill';
      byId('skill-dialog-title').textContent = existing ? 'Edit skill' : 'New skill';
      const dirInput = byId('skill-dialog-directory');
      dirInput.value = existing ? existing.directory : '';
      dirInput.disabled = Boolean(existing);
      byId('skill-dialog-name').value = existing ? existing.name : '';
      byId('skill-dialog-description').value = existing ? existing.description : '';
      const contentEl = byId('skill-dialog-content');
      contentEl.value = '';
      const dialogError = byId('skill-dialog-error');
      dialogError.style.display = 'none';
      dialogError.textContent = '';
      skillSource = existing ? existing.source : scope;
      if (existing) {
        contentEl.value = 'Loading…';
        try {
          const data = await apiGet('skills/file', { source: existing.source, directory: existing.directory });
          contentEl.value = data.binary ? '' : (data.content || '').replace(/^---[\\s\\S]*?---\\n?/, '').trim();
        } catch (err) {
          contentEl.value = '';
          dialogError.textContent = 'Failed to load current content: ' + err.message;
          dialogError.style.display = 'block';
        }
      }
      byId('skill-dialog').showModal();
    }

    function closeSkillDialog() {
      skillSource = null;
      byId('skill-dialog').close();
    }

    async function submitSkillDialog(btn) {
      const dialogError = byId('skill-dialog-error');
      dialogError.style.display = 'none';
      dialogError.textContent = '';
      const directory = byId('skill-dialog-directory').value.trim();
      const name = byId('skill-dialog-name').value.trim() || directory;
      const description = byId('skill-dialog-description').value.trim();
      const content = byId('skill-dialog-content').value;
      if (!directory) { dialogError.textContent = 'Directory is required'; dialogError.style.display = 'block'; return; }
      if (!description) { dialogError.textContent = 'Description is required'; dialogError.style.display = 'block'; return; }
      btn.disabled = true;
      btn.textContent = 'Saving…';
      try {
        await apiPost('skills/mutate', {
          action: 'save', source: skillSource, directory, name, description, content,
        });
        closeSkillDialog();
        await loadSkills();
      } catch (err) {
        dialogError.textContent = err.message;
        dialogError.style.display = 'block';
      } finally {
        btn.disabled = false;
        btn.textContent = 'Save';
      }
    }


    async function openSessionView(silent) {
      const result = byId('session-link-result');
      if (silent) { result.style.display = 'none'; return; }
      result.style.display = 'block'; result.className = 'link-result loading'; result.textContent = 'Generating link…';
      try {
        const data = await apiPost('conversations/session-link');
        result.className = 'link-result ok';
        result.innerHTML =
          '<a href="' + escHtml(data.url) + '" target="_blank" rel="noopener">' + escHtml(data.url) + '</a>' +
          '<button class="copy-link-btn" data-admin-action="copy-link" data-copy-text="' + escHtml(data.url) + '">Copy</button>';
        window.open(data.url, '_blank', 'noopener');
      } catch (err) {
        result.className = 'link-result err'; result.textContent = err.message;
      }
    }


    function loadConversationEvents() {
      if (!byId('events-content')) return;
      return loadPanel('events-content', 'conversations/events', data => data.events.length === 0
        ? '<div class="empty-state">沒有關聯此對話的 event</div>'
        : '<div class="events-list">' + data.events.map(renderEventRow).join('') + '</div>');
    }

    function renderEventRow(e) {
      const meta = [e.type, e.platform, e.conversationId, e.schedule || e.at]
        .filter(Boolean).map(escHtml).join(' · ');
      const preview = e.text ? '<div class="event-text">' + escHtml(e.text.length > 240 ? e.text.slice(0, 237) + '…' : e.text) + '</div>' : '';
      const deleteBtn = '<button class="event-delete-btn" data-admin-action="delete-event" data-event-name="' + escHtml(e.name) + '">Delete</button>';
      return '<div class="event-row">' +
        '<div class="event-row-top">' +
          '<div class="event-name"><code>' + escHtml(e.name) + '</code></div>' +
          deleteBtn +
        '</div>' +
        '<div class="event-meta">' + meta + '</div>' +
        preview +
      '</div>';
    }

    async function deleteEvent(name, btn) {
      if (!confirm('Delete event "' + name + '"?')) return;
      btn.disabled = true; btn.textContent = 'Deleting…';
      try {
        await apiPost('conversations/events/delete', { name });
        await loadConversationEvents();
      } catch (err) {
        btn.disabled = false; btn.textContent = 'Delete';
        alert(err.message);
      }
    }


  `;

export const adminViewStyles = `

  .shell { max-width: 1180px; }



  .settings-shell {
    display: grid;
    grid-template-columns: 216px 1fr;
    align-items: start;
    gap: 22px;
  }

  .settings-rail {
    position: sticky;
    top: 28px;
    display: flex;
    flex-direction: column;
    gap: 16px;
  }

  .rail-nav { display: flex; flex-direction: column; gap: 1px; }
  .rail-nav[hidden] { display: none; }
  .rail-link {
    display: flex; align-items: center; gap: 10px;
    padding: 8px 10px; border: none; border-radius: 9px;
    background: transparent; color: var(--muted); text-align: left;
    font: 500 0.86rem/1.2 'DM Sans', sans-serif; cursor: pointer;
    transition: background 120ms, color 120ms;
  }
  .rail-link svg { flex-shrink: 0; opacity: 0.75; }
  .rail-link:hover { background: rgba(0,0,0,0.045); color: var(--text); }
  .rail-link:hover svg { opacity: 1; }
  .rail-link.active {
    background: var(--text); color: #fafafa; font-weight: 600;
  }
  .rail-link.active svg { opacity: 1; }
  .rail-link:focus-visible { outline: 2px solid var(--text); outline-offset: 1px; }

  .settings-panels { min-width: 0; }
  .tab-panel { display: none; flex-direction: column; gap: 0; }
  .tab-panel.active { display: flex; }



  .pane { display: none; padding: 30px 0; border-bottom: 1px solid var(--border); }
  .pane:last-child { border-bottom: none; }
  .pane.active { display: block; animation: pane-in 180ms ease; }
  @keyframes pane-in { from { opacity: 0; transform: translateY(3px); } to { opacity: 1; transform: none; } }

  .pane-head {
    display: flex; align-items: flex-start; justify-content: space-between;
    gap: 16px; margin-bottom: 22px; flex-wrap: wrap;
  }
  .pane-title {
    font-family: 'Lora', Georgia, serif; font-size: 1.32rem; font-weight: 600;
    letter-spacing: -0.01em; line-height: 1.25; margin-bottom: 5px;
  }
  .pane-desc { color: var(--muted); font-size: 0.88rem; line-height: 1.55; max-width: 52ch; }
  .pane-actions { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }
  .pane-body { display: flex; flex-direction: column; gap: 14px; }

  .card-desc { color: var(--muted); font-size: 0.9rem; line-height: 1.55; margin-bottom: 12px; }

  .link-result {
    margin-top: 12px; padding: 10px 14px; border-radius: 10px;
    display: flex; gap: 10px; align-items: center; flex-wrap: wrap;
    font-size: 0.84rem;
  }
  .link-result.ok { background: var(--ok-bg); border: 1px solid var(--ok-border); }
  .link-result.err { background: var(--err-bg); border: 1px solid var(--err-border); color: var(--err-text); }
  .link-result.loading { background: rgba(0,0,0,0.025); border: 1px solid var(--border); color: var(--muted); }
  .link-result a {
    color: var(--ok-text);
    font-family: 'JetBrains Mono', ui-monospace, monospace;
    font-size: 0.78rem; word-break: break-all; flex: 1; min-width: 0;
  }
  .copy-link-btn {
    padding: 5px 12px; border: 1px solid var(--ok-border); border-radius: 7px;
    background: rgba(255,255,255,0.7); color: var(--ok-text);
    font: 500 0.78rem/1.2 'DM Sans', sans-serif;
    cursor: pointer; flex-shrink: 0;
  }

  .config-grid {
    display: grid; grid-template-columns: 1fr 1fr; gap: 18px;
  }
  .config-block { display: flex; flex-direction: column; gap: 10px; }

  .config-block .primary-action-btn { align-self: flex-start; min-width: 132px; justify-content: center; }
  .config-row { display: grid; grid-template-columns: 110px 1fr; gap: 10px; align-items: center; }
  .config-row.config-row-stack { grid-template-columns: 1fr; }
  .config-row label { font-size: 0.82rem; color: var(--muted); }
  .config-row input, .config-row select {
    padding: 7px 10px; border: 1px solid var(--border); border-radius: 8px;
    font-family: inherit; font-size: 0.84rem; width: 100%;
  }
  .refresh-btn {
    flex-shrink: 0; padding: 6px 12px;
    border: 1px solid var(--border); border-radius: 10px;
    background: rgba(0,0,0,0.025); color: var(--muted);
    font: 500 0.8rem/1.2 'DM Sans', sans-serif; cursor: pointer;
    transition: background 120ms, color 120ms;
  }
  .refresh-btn:hover { background: rgba(0,0,0,0.06); color: var(--text); }



  .workspace-split {
    display: grid; grid-template-columns: 260px 1fr; gap: 14px;
    min-height: 360px;
  }
  .workspace-tree {
    border: 1px solid var(--border); border-radius: 12px; padding: 10px;
    background: rgba(0,0,0,0.02); overflow: auto; max-height: 480px;
    font-family: 'JetBrains Mono', ui-monospace, monospace;
    font-size: 0.78rem;
  }
  .workspace-tree ul { list-style: none; padding-left: 12px; margin: 0; }
  .workspace-tree .tree-root { padding-left: 0; }
  .workspace-tree details { margin: 1px 0; }
  .workspace-tree summary { cursor: pointer; padding: 2px 4px; border-radius: 4px; }
  .workspace-tree summary:hover { background: rgba(0,0,0,0.05); }
  .tree-dir { color: var(--text); font-weight: 600; }
  .tree-dir.empty { color: var(--subtle); font-weight: 400; }
  .tree-file {
    display: block; width: 100%; text-align: left;
    background: transparent; border: none; cursor: pointer;
    padding: 2px 4px; border-radius: 4px;
    font-family: inherit; font-size: inherit; color: var(--muted);
  }
  .tree-file:hover { background: rgba(0,0,0,0.05); color: var(--text); }

  .workspace-preview {
    border: 1px solid var(--border); border-radius: 12px;
    background: #fff; padding: 12px; overflow: auto; max-height: 480px;
  }
  .preview-meta {
    font-size: 0.74rem; color: var(--subtle);
    margin-bottom: 8px; padding-bottom: 8px; border-bottom: 1px solid var(--border);
    font-family: 'JetBrains Mono', ui-monospace, monospace;
  }
  .preview-body {
    margin: 0; white-space: pre-wrap; word-break: break-word;
    font-family: 'JetBrains Mono', ui-monospace, monospace;
    font-size: 0.78rem; color: var(--text);
  }
  .placeholder-msg { color: var(--subtle); font-size: 0.86rem; padding: 24px 8px; text-align: center; }



  .skills-list, .events-list { display: flex; flex-direction: column; gap: 8px; }
  .skill-row, .event-row {
    padding: 10px 12px; border: 1px solid var(--border); border-radius: 10px;
    background: rgba(0,0,0,0.02);
  }
  .skill-row {
    display: flex; flex-direction: row; align-items: flex-start; gap: 10px;
  }
  .skill-row-dim { opacity: 0.6; }
  .skill-toggle {
    flex-shrink: 0; cursor: pointer; border: none; background: transparent; padding: 0;
    font-family: 'JetBrains Mono', ui-monospace, monospace; font-size: 0.85rem; color: var(--text);
  }
  .skill-group {
    margin-top: 8px; font-family: 'JetBrains Mono', ui-monospace, monospace;
    font-size: 0.75rem; color: var(--subtle);
  }
  .skill-state { font-size: 0.72rem; font-weight: 500; color: var(--subtle); }
  .skills-toolbar { display: flex; align-items: center; gap: 12px; margin-bottom: 10px; }
  .skills-filter {
    flex: 0 1 260px; padding: 6px 10px; border: 1px solid var(--border); border-radius: 8px;
    background: var(--card); font-size: 0.82rem; color: var(--text);
  }
  .skills-summary { font-size: 0.8rem; color: var(--muted); }
  .skill-row-btn {
    flex: 1 1 auto; min-width: 0; text-align: left; cursor: pointer; font-family: inherit;
    background: transparent; border: none; padding: 0;
  }
  .skill-row-btn:hover .skill-name { color: var(--accent); }
  .skill-row-actions { display: flex; gap: 6px; flex-shrink: 0; justify-content: flex-end; }
  .skill-name {
    font-weight: 650; font-size: 0.9rem; color: var(--text);
    display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
  }
  .skill-source {
    padding: 1px 8px; border-radius: 999px; font-size: 0.7rem;
    font-weight: 600; letter-spacing: 0.04em; text-transform: uppercase;
  }
  .skill-source-global { background: rgba(59,130,246,0.1); color: #1d4ed8; }
  .skill-source-conversation { background: rgba(217,119,6,0.1); color: var(--accent); }
  .skill-desc { color: var(--muted); font-size: 0.82rem; margin-top: 4px; line-height: 1.5; }



  .form-input {
    flex: 1 1 240px; min-width: 0; padding: 8px 10px;
    border: 1px solid var(--border); border-radius: 8px; background: var(--card);
    font-family: 'JetBrains Mono', ui-monospace, monospace; font-size: 0.8rem; color: var(--text);
  }
  .mcp-btn {
    padding: 4px 10px; border: 1px solid var(--border); border-radius: 7px;
    background: var(--card); color: var(--text); font-size: 0.76rem; cursor: pointer;
  }
  .mcp-btn:hover { background: rgba(0,0,0,0.05); }
  .mcp-btn-danger { color: #b91c1c; }
  .mcp-field { display: grid; gap: 5px; }
  .mcp-field span { font-size: 0.78rem; font-weight: 650; color: var(--muted); }
  .mcp-json {
    width: 100%; box-sizing: border-box; font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 0.8rem; line-height: 1.45; resize: vertical;
  }
  .mcp-dialog {
    width: min(620px, calc(100vw - 28px)); max-height: calc(100vh - 40px);
    border: 1px solid var(--border); border-radius: 18px; padding: 22px;
    color: var(--text); background: #fbfaf6; box-shadow: 0 28px 90px rgba(18,18,16,0.24);

    position: fixed; top: 50%; left: 50%; transform: translate(-50%, -50%); margin: 0;
  }
  .mcp-dialog::backdrop { background: rgba(20,20,18,0.5); backdrop-filter: blur(3px); }
  .mcp-dialog-head {
    display: flex; align-items: flex-start; justify-content: space-between; gap: 18px;
    padding-bottom: 14px; border-bottom: 1px solid var(--border);
  }
  .mcp-dialog-head .card-title { margin: 4px 0 0; }
  .mcp-dialog-close {
    border: 0; background: transparent; color: var(--muted); cursor: pointer;
    font-size: 1.6rem; line-height: 1; padding: 2px 5px;
  }
  .mcp-secret-note {
    color: var(--subtle); font-size: 0.72rem; line-height: 1.45;
    margin: 14px 0 8px;
  }
  .mcp-dialog-actions {
    display: flex; justify-content: flex-end; gap: 8px; margin-top: 20px;
    padding-top: 14px; border-top: 1px solid var(--border);
  }



  .event-row-top {
    display: flex; align-items: center; justify-content: space-between;
    gap: 10px;
  }
  .event-name { min-width: 0; flex: 1; word-break: break-all; }
  .event-name code { font-size: 0.82rem; background: transparent; padding: 0; }
  .event-meta { font-size: 0.74rem; color: var(--muted); margin-top: 3px; }
  .event-text {
    font-size: 0.82rem; color: var(--text); margin-top: 6px;
    font-family: 'JetBrains Mono', ui-monospace, monospace;
    white-space: pre-wrap; word-break: break-word;
  }
  .event-delete-btn {
    flex-shrink: 0; padding: 4px 10px;
    border-radius: 7px; border: 1px solid rgba(185, 28, 28, 0.18);
    background: rgba(0,0,0,0.03); color: var(--err-text);
    font: 500 0.76rem/1.2 'DM Sans', sans-serif; cursor: pointer;
  }
  .event-delete-btn:hover:not(:disabled) {
    background: var(--err-bg); border-color: rgba(185, 28, 28, 0.28);
  }
  .event-delete-btn:disabled { opacity: 0.5; cursor: wait; }



  @media (max-width: 860px) {
    .settings-shell { grid-template-columns: 1fr; }
    .settings-rail { position: static; }

    .rail-nav {
      flex-direction: row; flex-wrap: nowrap; gap: 6px;
      overflow-x: auto; padding-bottom: 6px;

      min-width: 0; max-width: 100%;
      scrollbar-width: thin; -webkit-overflow-scrolling: touch;
    }
    .settings-rail { min-width: 0; }
    .rail-link { flex: 0 0 auto; padding: 7px 11px; }
    .rail-link span { white-space: nowrap; }
  }

  @media (max-width: 640px) {
    .config-grid { grid-template-columns: 1fr; }
    .config-row { grid-template-columns: 1fr; gap: 4px; }
    .workspace-split { grid-template-columns: 1fr; }
    .workspace-tree, .workspace-preview { max-height: 260px; }
    .mcp-dialog { padding: 18px; }
  }
`;

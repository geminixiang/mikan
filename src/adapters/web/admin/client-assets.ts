import { THINKING_LEVELS } from "../../../settings/index.js";

export const adminViewFunctionsScript = `    const activeConversationKey = defaultConversationKey;
    function scopeOf(key) {
      const sep = key.indexOf(':');
      return { platform: key.slice(0, sep), conversationId: key.slice(sep + 1) };
    }
    function scopeQuery() {
      const scope = scopeOf(activeConversationKey);
      return 'conversationId=' + encodeURIComponent(scope.conversationId) +
        '&platform=' + encodeURIComponent(scope.platform);
    }
    function scopeBody() {
      const scope = scopeOf(activeConversationKey);
      return { conversationId: scope.conversationId, platform: scope.platform };
    }
    function escHtml(str) {
      return String(str).replace(/[&<>"']/g, (c) => (
        {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]
      ));
    }
    const escAttr = escHtml;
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
    async function apiGet(path) {
      const url = path + (path.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(adminToken);
      const r = await fetch(url);
      const data = await r.json();
      if (!r.ok) throw new Error(data.error || ('HTTP ' + r.status));
      return data;
    }
    async function apiPost(path, body) {
      const r = await fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: adminToken, ...body }),
      });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error || ('HTTP ' + r.status));
      return data;
    }
    function modelRef(provider, model) {
      return provider && model ? provider + '/' + model : '';
    }
    function parseModelRef(value) {
      const slash = value.indexOf('/');
      if (slash <= 0 || slash === value.length - 1) return { provider: '', model: '' };
      return { provider: value.slice(0, slash), model: value.slice(slash + 1) };
    }
    const railNavConversation = document.getElementById('rail-nav-conversation');
    function paneLoader(key) {
      switch (key) {
        case 'settings': return loadSettings;
        case 'workspace': return loadWorkspace;
        case 'skills': return loadSkills;
        case 'events': return loadConversationEvents;
        default: return undefined;
      }
    }
    const paneLoaded = new Set();

    function ensurePaneLoaded(key) {
      if (paneLoaded.has(key)) return;
      const loader = paneLoader(key);
      if (!loader) return;
      paneLoaded.add(key);
      loader();
    }

    function selectPane(scope, key) {
      const nav = railNavConversation;
      const panel = document.getElementById('panel-conversation');
      nav.querySelectorAll('.rail-link').forEach((btn) => {
        const active = btn.dataset.pane === key;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-current', active ? 'page' : 'false');
      });
      panel.querySelectorAll('.pane').forEach((pane) => {
        pane.classList.toggle('active', pane.dataset.pane === key);
      });
      ensurePaneLoaded(key);
    }

    function initRailNav() {
      document.querySelectorAll('.rail-link').forEach((btn) => {
        btn.addEventListener('click', () => {
          const nav = btn.closest('.rail-nav');
          const scope = nav.dataset.scope;
          selectPane(scope, btn.dataset.pane);
        });
      });
      selectPane('conversation', 'settings');
    }


    const loadSettings = () => loadSettingsPanel('settings-content', () => '/admin/api/conversation-state?' + scopeQuery(), renderSettings);
    async function loadSettingsPanel(id, path, render) {
      const container = document.getElementById(id);
      container.innerHTML = '<div class="loading-msg">Loading…</div>';
      try {
        const data = await apiGet(path());
        container.innerHTML = render(data);
      } catch (err) {
        container.innerHTML = '<div class="err-msg">' + escHtml(err.message) + '</div>';
      }
    }

    function renderConfigCard(title, content, action, buttonLabel, resultId) {
      return '<div class="config-block"><h3 class="card-subtitle">' + title + '</h3>' + content +
        '<button class="primary-action-btn" onclick="' + action + '(this)">' + buttonLabel + '</button>' +
        '<div id="' + resultId + '" class="inline-result" style="display:none"></div></div>';
    }

    function renderOptions(choices, selected) {
      return choices.map(([value, label]) =>
        '<option value="' + escAttr(value) + '"' + (selected === value ? ' selected' : '') + '>' + escHtml(label) + '</option>'
      ).join('');
    }
    function renderThinkingOptions(value) {
      return renderOptions(${JSON.stringify(THINKING_LEVELS)}.map((t) => [t, t]), value);
    }
    function renderReplyOptions(slack) {
      return renderOptions(['top-level','thread'].map((m) => [m, m]), (slack && slack.replyMode) || 'top-level');
    }
    function renderSettings(data) {
      const thinkingOpts = renderThinkingOptions(data.thinkingLevel);
      const replyModeOpts = renderReplyOptions(data.slack);
      return [
        '<div class="config-grid">',
          renderConfigCard('Model', [
            '<div class="config-row config-row-stack"><label>Model</label><input id="m-model-ref" placeholder="provider/model" value="' + escAttr(modelRef(data.provider,data.model)) + '"></div>',
            '<div class="config-row"><label>Thinking</label><select id="m-thinking">' + thinkingOpts + '</select></div>',
          ].join(''), 'saveModel', 'Save model', 'model-save-result'),

          renderVisibilityCard(data),
          renderConfigCard('Slack', [
            '<div class="config-row"><label>Reply mode</label><select id="m-slack-reply-mode">' + replyModeOpts + '</select></div>',
          ].join(''), 'saveSlack', 'Save Slack', 'slack-save-result'),
        '</div>',
      ].join('');
    }

    async function saveModel(btn) {
      const selectedModel = parseModelRef(document.getElementById('m-model-ref').value.trim());
      const provider = selectedModel.provider;
      const model = selectedModel.model;
      const thinkingLevel = document.getElementById('m-thinking').value;
      const result = document.getElementById('model-save-result');
      if (!provider || !model) {
        result.style.display = 'block'; result.className = 'inline-result err';
        result.textContent = 'Provider and model are required';
        return;
      }
      await saveConversationSetting(btn, result, 'model', { provider, model, thinkingLevel }, 'Save model');
    }

    async function saveSlack(btn) {
      const replyMode = document.getElementById('m-slack-reply-mode').value;
      const result = document.getElementById('slack-save-result');
      await saveConversationSetting(btn, result, 'slack', { replyMode }, 'Save Slack');
    }

    function renderVisibilityCard(data) {
      const hidden = data.officeVisibilityOverride === 'private';
      const canChoose = data.officeVisibilitySource === 'platform' ? data.officeVisibility === 'public' : hidden;
      if (!canChoose) {
        const why = data.officeVisibilitySource === 'platform'
          ? 'This is a DM, a private channel, or a conversation on a platform other than Slack, so its files are hidden from every other office. The platform decides this; it cannot be opened up here.'
          : 'Slack has not reported what kind of conversation this is yet, so it is treated as hidden until it does.';
        return '<div class="config-block"><h3 class="card-subtitle">Who can see the files in this office</h3>' +
          '<p><strong>Hidden</strong> — only this office.</p><p class="muted-note">' + why + '</p></div>';
      }
      return renderConfigCard('Who can see the files in this office', [
        '<div class="config-row"><label><input type="checkbox" id="m-visibility"' + (hidden ? ' checked' : '') + '> Hide the files in this channel from other offices</label></div>',
        '<p>' + (hidden
          ? '<strong>Hidden</strong> — other offices cannot read the files in this channel, and it can read shared MEMORY.md and skills but not change them.'
          : '<strong>Shared</strong> — every other office can read the files in this channel (read-only), and this channel may update shared MEMORY.md and skills.') + '</p>',
        '<p class="muted-note">Slack says this is a public channel, which is why sharing is the default. Hiding is the only change allowed; nothing can be made more visible than Slack allows.</p>',
      ].join(''), 'saveVisibility', 'Save', 'mount-save-result');
    }

    async function saveVisibility(btn) {
      const visibility = document.getElementById('m-visibility').checked ? 'private' : 'default';
      const result = document.getElementById('mount-save-result');
      await saveConversationSetting(btn, result, 'visibility', { visibility }, 'Save visibility', loadSettings);
    }

    function saveConversationSetting(btn, result, setting, values, label, onSaved) {
      return saveSetting(btn, result, 'conversations/' + setting, { ...scopeBody(), ...values }, label, onSaved);
    }

    async function saveSetting(btn, result, path, values, label, onSaved) {
      btn.disabled = true; btn.textContent = 'Saving…'; result.style.display = 'none';
      try {
        await apiPost('/admin/api/' + path, values);
        result.style.display = 'block'; result.className = 'inline-result ok'; result.textContent = 'Saved ✓';
        if (onSaved) onSaved();
      } catch (err) {
        result.style.display = 'block'; result.className = 'inline-result err'; result.textContent = err.message;
      } finally {
        btn.disabled = false; btn.textContent = label;
      }
    }


    async function loadWorkspace() {
      const treeEl = document.getElementById('workspace-tree');
      const previewEl = document.getElementById('workspace-preview');
      treeEl.innerHTML = '<div class="loading-msg">Loading…</div>';
      previewEl.innerHTML = '<div class="placeholder-msg">Click a file to preview</div>';
      try {
        const data = await apiGet('/admin/api/workspace/tree?' + scopeQuery());
        if (!data.tree) {
          treeEl.innerHTML = '<div class="empty-state">No files</div>';
          return;
        }
        treeEl.innerHTML = '<ul class="tree-root">' + renderTreeChildren(data.tree) + '</ul>';
      } catch (err) {
        treeEl.innerHTML = '<div class="err-msg">' + escHtml(err.message) + '</div>';
      }
    }

    function renderTreeChildren(node) {
      if (node.type === 'file') {
        return '<li><button class="tree-file" data-admin-action="preview-file" data-file-path="' + escAttr(node.path) + '">' + escHtml(node.name) + '</button></li>';
      }
      if (!node.children || node.children.length === 0) {
        return '<li><span class="tree-dir empty">' + escHtml(node.name || '.') + '/</span></li>';
      }
      const inner = node.children.map((c) =>
        c.type === 'file'
          ? '<li><button class="tree-file" data-admin-action="preview-file" data-file-path="' + escAttr(c.path) + '">' + escHtml(c.name) + '</button></li>'
          : '<li><details open><summary class="tree-dir">' + escHtml(c.name) + '/</summary><ul>' + renderTreeChildren(c) + '</ul></details></li>'
      ).join('');
      return inner;
    }

    function renderPreviewFileResult(previewEl, label, data) {
      if (data.binary) {
        previewEl.innerHTML = '<div class="preview-meta">' + escHtml(label) + ' · ' + data.size + ' bytes · binary</div><div class="placeholder-msg">Binary file — preview not available</div>';
        return;
      }
      previewEl.innerHTML =
        '<div class="preview-meta">' + escHtml(label) + ' · ' + data.size + ' bytes</div>' +
        '<pre class="preview-body">' + escHtml(data.content || '') + '</pre>';
    }

    async function previewFile(path) {
      const previewEl = document.getElementById('workspace-preview');
      previewEl.innerHTML = '<div class="loading-msg">Loading ' + escHtml(path) + '…</div>';
      try {
        const data = await apiGet('/admin/api/workspace/file?' + scopeQuery() + '&path=' + encodeURIComponent(path));
        renderPreviewFileResult(previewEl, path, data);
      } catch (err) {
        previewEl.innerHTML = '<div class="err-msg">' + escHtml(err.message) + '</div>';
      }
    }


    let skillsCache = [];
    let skillsPrompt = null;

    function skillGroup(directory) {
      const slash = directory.lastIndexOf('/');
      return slash < 0 ? '' : directory.slice(0, slash);
    }

    function skillCheckbox(s, scope) {
      if (scope === 'global') return s.globalEnabled ? '[x]' : '[ ]';
      if (s.conversationRule === '+') return '[+]';
      if (s.conversationRule === '-') return '[-]';
      return s.enabled ? '[x]' : '[ ]';
    }

    function skillSuffix(s, scope) {
      if (scope === 'global') return s.globalRule === '!' ? 'excluded by pattern' : '';
      if (s.conversationRule === '+') return 'conversation load';
      if (s.conversationRule === '-') return 'conversation unload';
      if (s.conversationRule === '!') return 'excluded by pattern';
      return s.source === 'global' ? 'inherited global' : '';
    }

    function nextSkillState(s, scope) {
      if (scope === 'global') return s.globalEnabled ? 'unload' : 'load';
      if (s.conversationRule === '+') return 'unload';
      if (s.conversationRule === '-') return 'inherit';
      return 'load';
    }

    function renderSkillsInto(containerId, skills, scope) {
      const container = document.getElementById(containerId);
      if (!container) return;
      const filterEl = document.getElementById(scope === 'global' ? 'global-skills-filter' : 'skills-filter');
      const query = filterEl ? filterEl.value.trim().toLowerCase() : '';
      const scoped = scope === 'global' ? skills.filter((s) => s.source === 'global') : skills;
      const filtered = query
        ? scoped.filter((s) => (s.name + ' ' + s.directory + ' ' + s.description).toLowerCase().includes(query))
        : scoped;
      const summaryEl = document.getElementById(scope === 'global' ? 'global-skills-summary' : 'skills-summary');
      if (summaryEl) {
        summaryEl.textContent = scope === 'global'
          ? 'Enabled globally: ' + scoped.filter((s) => s.globalEnabled).length + ' / ' + scoped.length
          : skillsPrompt ? 'In prompt: ' + skillsPrompt.listed + ' / ' + skillsPrompt.total + ' skills · ' + skillsPrompt.chars.toLocaleString() + ' chars' : '';
      }
      if (filtered.length === 0) {
        container.innerHTML = '<div class="empty-state">No skills available</div>';
        return;
      }
      const groups = new Map();
      for (const s of filtered) {
        const key = (s.source === 'conversation' ? 'conversation:' : '') + skillGroup(s.directory);
        groups.set(key, [...(groups.get(key) || []), s]);
      }
      container.innerHTML = '<div class="skills-list">' +
        [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([key, items]) =>
          '<div class="skill-group">' + escHtml(key.startsWith('conversation:') ? 'This conversation' + (key.length > 13 ? ' · ' + key.slice(13) : '') : key || 'skills/') + '</div>' +
          items.map((s) => {
            const suffix = skillSuffix(s, scope);
            const dimmed = scope === 'conversation' && s.source === 'global' && !s.conversationRule;
            return '<div class="skill-row' + (dimmed ? ' skill-row-dim' : '') + '">' +
              '<button class="skill-toggle" title="' + (scope === 'global' ? 'Toggle for every conversation' : 'Cycle inherit / + / -') + '" data-skill-toggle-scope="' + scope + '" data-skill-toggle-source="' + escAttr(s.source) + '" data-skill-toggle-directory="' + escAttr(s.directory) + '" data-skill-toggle-state="' + nextSkillState(s, scope) + '">' + skillCheckbox(s, scope) + '</button>' +
              '<button class="skill-row-btn" data-skill-source="' + escAttr(s.source) + '" data-skill-directory="' + escAttr(s.directory) + '" data-skill-name="' + escAttr(s.name) + '">' +
                '<div class="skill-name">' + escHtml(s.name) + '<span class="skill-source skill-source-' + s.source + '">' + s.source + '</span>' + (suffix ? '<span class="skill-state">' + escHtml(suffix) + '</span>' : '') + '</div>' +
                (s.description ? '<div class="skill-desc">' + escHtml(s.description) + '</div>' : '') +
              '</button>' +
              (s.editable ?
                '<div class="skill-row-actions">' +
                  '<button class="mcp-btn" data-skill-edit-source="' + escAttr(s.source) + '" data-skill-edit-directory="' + escAttr(s.directory) + '">Edit</button>' +
                  '<button class="mcp-btn mcp-btn-danger" data-skill-delete-source="' + escAttr(s.source) + '" data-skill-delete-directory="' + escAttr(s.directory) + '" data-skill-delete-name="' + escAttr(s.name) + '">Delete</button>' +
                '</div>' : '') +
            '</div>';
          }).join('')
        ).join('') + '</div>';
    }

    function renderAllSkills() {
      renderSkillsInto('skills-content', skillsCache, 'conversation');
      renderSkillsInto('global-skills-content', skillsCache, 'global');
    }

    function applySkillsData(data) {
      skillsCache = Array.isArray(data.skills) ? data.skills : [];
      skillsPrompt = data.prompt || null;
      renderAllSkills();
    }

    async function loadSkills() {
      const container = document.getElementById('skills-content');
      const previewEl = document.getElementById('skills-preview');
      container.innerHTML = '<div class="loading-msg">Loading…</div>';
      if (previewEl) previewEl.innerHTML = '<div class="placeholder-msg">Click a skill to preview SKILL.md</div>';
      try {
        applySkillsData(await apiGet('/admin/api/skills?' + scopeQuery()));
      } catch (err) {
        container.innerHTML = '<div class="err-msg">' + escHtml(err.message) + '</div>';
      }
    }

    async function toggleSkill(scope, source, directory, state) {
      try {
        applySkillsData(await apiPost('/admin/api/skills/toggle', { scope: scope, source: source, directory: directory, state: state, ...scopeBody() }));
      } catch (err) {
        alert(err.message);
      }
    }

    const loadGlobalSkills = loadSkills;

    async function previewSkillInto(previewId, source, directory, name) {
      const previewEl = document.getElementById(previewId);
      if (!previewEl) return;
      if (!source || !directory) {
        previewEl.innerHTML = '<div class="err-msg">Missing skill source or directory</div>';
        return;
      }
      previewEl.innerHTML = '<div class="loading-msg">Loading ' + escHtml(name || directory) + '…</div>';
      try {
        const data = await apiGet('/admin/api/skills/file?' + scopeQuery() + '&source=' + encodeURIComponent(source) + '&directory=' + encodeURIComponent(directory));
        renderPreviewFileResult(previewEl, source + '/' + directory + '/SKILL.md', data);
      } catch (err) {
        previewEl.innerHTML = '<div class="err-msg">' + escHtml(err.message) + '</div>';
      }
    }

    async function deleteSkill(source, directory, name) {
      if (!confirm('Delete skill "' + (name || directory) + '" (' + source + ')?')) return;
      try {
        await apiPost('/admin/api/skills/mutate', { action: 'delete', source: source, directory: directory, ...scopeBody() });
        await loadSkills();
      } catch (err) {
        alert(err.message);
      }
    }

    function bindSkillListEvents(containerId, previewId) {
      const el = document.getElementById(containerId);
      if (!el) return;
      el.addEventListener('click', (event) => {
        const toggleBtn = event.target.closest('[data-skill-toggle-scope]');
        if (toggleBtn) {
          void toggleSkill(toggleBtn.dataset.skillToggleScope, toggleBtn.dataset.skillToggleSource, toggleBtn.dataset.skillToggleDirectory, toggleBtn.dataset.skillToggleState);
          return;
        }
        const previewBtn = event.target.closest('[data-skill-source]');
        if (previewBtn) {
          previewSkillInto(previewId, previewBtn.dataset.skillSource, previewBtn.dataset.skillDirectory, previewBtn.dataset.skillName);
          return;
        }
        const editBtn = event.target.closest('[data-skill-edit-source]');
        if (editBtn) {
          const skill = skillsCache.find((s) => s.source === editBtn.dataset.skillEditSource && s.directory === editBtn.dataset.skillEditDirectory);
          if (skill) void openSkillDialog(skill.source, skill);
          return;
        }
        const deleteBtn = event.target.closest('[data-skill-delete-source]');
        if (deleteBtn) {
          void deleteSkill(deleteBtn.dataset.skillDeleteSource, deleteBtn.dataset.skillDeleteDirectory, deleteBtn.dataset.skillDeleteName);
        }
      });
    }
    bindSkillListEvents('skills-content', 'skills-preview');
    bindSkillListEvents('global-skills-content', 'global-skills-preview');

    let editingSkill = null;
    let pendingSkillScope = null;

    async function openSkillDialog(scope, existing) {
      editingSkill = existing ? { source: existing.source, directory: existing.directory } : null;
      document.getElementById('skill-dialog-eyebrow').textContent = scope === 'global' ? 'Global skill' : 'Conversation skill';
      document.getElementById('skill-dialog-title').textContent = existing ? 'Edit skill' : 'New skill';
      const dirInput = document.getElementById('skill-dialog-directory');
      dirInput.value = existing ? existing.directory : '';
      dirInput.disabled = Boolean(existing);
      document.getElementById('skill-dialog-name').value = existing ? existing.name : '';
      document.getElementById('skill-dialog-description').value = existing ? existing.description : '';
      const contentEl = document.getElementById('skill-dialog-content');
      contentEl.value = '';
      const dialogError = document.getElementById('skill-dialog-error');
      dialogError.style.display = 'none';
      dialogError.textContent = '';
      pendingSkillScope = scope;
      if (existing) {
        contentEl.value = 'Loading…';
        try {
          const data = await apiGet('/admin/api/skills/file?' + scopeQuery() + '&source=' + encodeURIComponent(existing.source) + '&directory=' + encodeURIComponent(existing.directory));
          contentEl.value = data.binary ? '' : (data.content || '').replace(/^---[\\s\\S]*?---\\n?/, '').trim();
        } catch (err) {
          contentEl.value = '';
          dialogError.textContent = 'Failed to load current content: ' + err.message;
          dialogError.style.display = 'block';
        }
      }
      document.getElementById('skill-dialog').showModal();
    }

    function closeSkillDialog() {
      editingSkill = null;
      pendingSkillScope = null;
      document.getElementById('skill-dialog').close();
    }

    async function submitSkillDialog(btn) {
      const dialogError = document.getElementById('skill-dialog-error');
      dialogError.style.display = 'none';
      dialogError.textContent = '';
      const directory = document.getElementById('skill-dialog-directory').value.trim();
      const name = document.getElementById('skill-dialog-name').value.trim() || directory;
      const description = document.getElementById('skill-dialog-description').value.trim();
      const content = document.getElementById('skill-dialog-content').value;
      if (!directory) { dialogError.textContent = 'Directory is required'; dialogError.style.display = 'block'; return; }
      if (!description) { dialogError.textContent = 'Description is required'; dialogError.style.display = 'block'; return; }
      const source = editingSkill ? editingSkill.source : pendingSkillScope;
      btn.disabled = true;
      btn.textContent = 'Saving…';
      try {
        await apiPost('/admin/api/skills/mutate', {
          action: 'save', source: source, directory: directory, name: name, description: description, content: content, ...scopeBody(),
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


    const openLogin = (silent) => openPortalLink('vault', 'login', silent);
    const openSessionView = (silent) => openPortalLink('session', 'session', silent);

    async function openPortalLink(resultId, kind, silent) {
      const result = document.getElementById(resultId + '-link-result');
      if (silent) { result.style.display = 'none'; return; }
      result.style.display = 'block'; result.className = 'link-result loading'; result.textContent = 'Generating link…';
      try {
        const data = await apiPost('/admin/api/conversations/' + kind + '-link', scopeBody());
        result.className = 'link-result ok';
        result.innerHTML =
          (kind === 'login' ? '<span class="link-vault">vault: <code>' + escHtml(data.vaultId) + '</code></span>' : '') +
          '<a href="' + escAttr(data.url) + '" target="_blank" rel="noopener">' + escHtml(data.url) + '</a>' +
          '<button class="copy-link-btn" data-admin-action="copy-link" data-copy-text="' + escAttr(data.url) + '">Copy</button>';
        window.open(data.url, '_blank', 'noopener');
      } catch (err) {
        result.className = 'link-result err'; result.textContent = err.message;
      }
    }


    const loadConversationEvents = () => loadEventList(true);
    const loadEvents = () => loadEventList(false);

    async function loadEventList(conversation) {
      const container = document.getElementById(conversation ? 'events-content' : 'global-events-content');
      if (!container) return;
      container.innerHTML = '<div class="loading-msg">Loading…</div>';
      try {
        const data = await apiGet(conversation ? '/admin/api/conversations/events?' + scopeQuery() : '/admin/api/events');
        if (data.events.length === 0) {
          container.innerHTML = '<div class="empty-state">' + (conversation ? '沒有關聯此對話的 event' : 'No events scheduled') + '</div>';
          return;
        }
        container.innerHTML = '<div class="events-list">' +
          data.events.map((e) => renderEventRow(e, conversation)).join('') + '</div>';
      } catch (err) {
        container.innerHTML = '<div class="err-msg">' + escHtml(err.message) + '</div>';
      }
    }

    function renderEventRow(e, allowDelete) {
      const meta = [e.type, e.platform, e.conversationId, e.schedule || e.at]
        .filter(Boolean).map(escHtml).join(' · ');
      const preview = e.text ? '<div class="event-text">' + escHtml(e.text.length > 240 ? e.text.slice(0, 237) + '…' : e.text) + '</div>' : '';
      const deleteBtn = allowDelete
        ? '<button class="event-delete-btn" data-admin-action="delete-event" data-event-name="' + escAttr(e.name) + '">Delete</button>'
        : '';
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
        await apiPost('/admin/api/conversations/events/delete', {
          ...scopeBody(), name,
        });
        await loadConversationEvents();
      } catch (err) {
        btn.disabled = false; btn.textContent = 'Delete';
        alert(err.message);
      }
    }


  `;

export const adminViewStartupScript = `    initRailNav();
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

  .rail-scope {
    display: flex;
    padding: 3px;
    border: 1px solid var(--border);
    border-radius: 11px;
    background: rgba(0,0,0,0.03);
    gap: 2px;
  }
  .rail-scope-btn {
    flex: 1;
    padding: 7px 8px;
    border: none;
    border-radius: 8px;
    background: transparent;
    color: var(--muted);
    font: 600 0.72rem/1.2 'DM Sans', sans-serif;
    letter-spacing: 0.01em;
    cursor: pointer;
    transition: background 140ms, color 140ms;
  }
  .rail-scope-btn:hover { color: var(--text); }
  .rail-scope-btn.active { background: var(--surface); color: var(--text); box-shadow: 0 1px 3px rgba(0,0,0,0.1); }
  .rail-scope-btn:focus-visible { outline: 2px solid var(--text); outline-offset: 2px; }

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
  .link-vault { color: var(--muted); font-size: 0.78rem; flex-shrink: 0; }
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
  .config-row input, .config-row select, .config-row textarea {
    padding: 7px 10px; border: 1px solid var(--border); border-radius: 8px;
    font-family: inherit; font-size: 0.84rem; width: 100%;
  }
  .config-row textarea {
    font-family: 'JetBrains Mono', ui-monospace, monospace;
    resize: vertical;
  }
  .toggle { display: inline-flex; align-items: center; gap: 8px; font-size: 0.84rem; }

  .inline-result {
    padding: 8px 12px; border-radius: 8px; font-size: 0.82rem; margin-top: 4px;
  }
  .inline-result.ok { background: var(--ok-bg); color: var(--ok-text); border: 1px solid var(--ok-border); }
  .inline-result.err { background: var(--err-bg); color: var(--err-text); border: 1px solid var(--err-border); }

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



  .skills-list { display: flex; flex-direction: column; gap: 8px; }
  .skill-row {
    padding: 10px 12px; border: 1px solid var(--border); border-radius: 10px;
    background: rgba(0,0,0,0.02);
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
  .status-msg {
    padding: 8px 12px; border-radius: 8px; margin-bottom: 12px;
    font-size: 0.82rem; line-height: 1.5; word-break: break-word;
  }
  .status-msg-ok { background: rgba(22,163,74,0.1); color: #15803d; }
  .status-msg-err { background: rgba(220,38,38,0.1); color: #b91c1c; }
  .status-msg-busy { background: rgba(0,0,0,0.05); color: var(--muted); }
  .mcp-btn {
    padding: 4px 10px; border: 1px solid var(--border); border-radius: 7px;
    background: var(--card); color: var(--text); font-size: 0.76rem; cursor: pointer;
  }
  .mcp-btn:hover { background: rgba(0,0,0,0.05); }
  .mcp-btn-danger { color: #b91c1c; }
  .mcp-badge {
    padding: 1px 8px; border-radius: 999px; font-size: 0.7rem;
    font-weight: 600; letter-spacing: 0.03em;
  }
  .mcp-badge-ok { background: rgba(22,163,74,0.1); color: #15803d; }
  .mcp-badge-warn { background: rgba(217,119,6,0.12); color: var(--accent); }

  .mcp-market-head {
    display: flex; align-items: end; justify-content: space-between; gap: 16px;
    margin-bottom: 12px;
  }
  .mcp-market-head h3 { margin: 0; font-size: 1rem; }
  .mcp-market-head p { margin: 3px 0 0; color: var(--muted); font-size: 0.8rem; }
  .mcp-market-head > span {
    color: var(--subtle); font: 500 0.72rem/1.2 'JetBrains Mono', ui-monospace, monospace;
  }
  .mcp-preset-grid {
    display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px;
  }
  .mcp-preset {
    min-width: 0; padding: 14px; border: 1px solid var(--border); border-radius: 12px;
    background:
      linear-gradient(145deg, rgba(255,255,255,0.85), rgba(247,245,238,0.72)),
      var(--card);
    display: flex; flex-direction: column; min-height: 190px;
  }
  .mcp-preset-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .mcp-preset-category {
    color: var(--accent); font-size: 0.66rem; font-weight: 700;
    letter-spacing: 0.09em; text-transform: uppercase;
  }
  .mcp-preset h3 { margin: 14px 0 5px; font-size: 1.06rem; letter-spacing: -0.02em; }
  .mcp-preset p { margin: 0; color: var(--muted); font-size: 0.8rem; line-height: 1.5; }
  .mcp-preset-meta {
    margin-top: 12px; color: var(--subtle); font-size: 0.72rem;
  }
  .mcp-preset-meta code { color: var(--text); background: transparent; }
  .mcp-preset-actions {
    margin-top: auto; padding-top: 16px; display: flex; align-items: center;
    justify-content: space-between; gap: 10px;
  }
  .mcp-preset-actions a, .mcp-setup-link {
    color: var(--muted); font-size: 0.76rem; text-decoration: none;
  }
  .mcp-preset-actions a:hover, .mcp-setup-link:hover { color: var(--text); text-decoration: underline; }
  .mcp-preset-actions .primary-action-btn { padding: 6px 12px; }
  .mcp-installed {
    margin-top: 14px; border-top: 1px solid var(--border); padding-top: 12px;
  }
  .mcp-installed > summary {
    cursor: pointer; color: var(--muted); font-size: 0.8rem; font-weight: 600;
    margin-bottom: 10px;
  }
  .mcp-installed-card { min-height: 150px; }
  .mcp-installed-transport {
    font-family: 'JetBrains Mono', ui-monospace, monospace; word-break: break-all;
  }
  .mcp-add-card {
    min-width: 0; min-height: 190px; border: 1.5px dashed var(--border); border-radius: 12px;
    background: transparent; color: var(--muted); font-size: 0.86rem; font-weight: 600;
    display: flex; flex-direction: column; align-items: center; justify-content: center;
    gap: 8px; cursor: pointer;
  }
  .mcp-add-card:hover { background: rgba(0,0,0,0.03); color: var(--text); border-color: var(--text); }
  .mcp-add-card-plus { font-size: 1.8rem; line-height: 1; font-weight: 400; }
  .mcp-manual-hint { color: var(--muted); font-size: 0.8rem; margin: 0 0 10px; line-height: 1.5; }
  .mcp-add-mode { display: flex; gap: 8px; margin: 0 0 12px; }
  .mcp-mode-btn {
    padding: 6px 12px; border: 1px solid var(--border); border-radius: 999px;
    background: var(--card); font-size: 0.8rem; cursor: pointer; color: var(--muted);
  }
  .mcp-mode-btn.active { background: var(--text); color: #fafafa; border-color: var(--text); }
  .mcp-guided-grid { display: grid; gap: 12px; }
  .mcp-field { display: grid; gap: 5px; }
  .mcp-field span { font-size: 0.78rem; font-weight: 650; color: var(--muted); }
  .mcp-transport-toggle { display: flex; gap: 16px; font-size: 0.85rem; align-items: center; }
  .mcp-transport-toggle label { display: flex; align-items: center; gap: 6px; cursor: pointer; }
  .mcp-transport-fields { display: grid; gap: 12px; }
  .mcp-kv-block { display: grid; gap: 8px; }
  .mcp-kv-head { display: flex; align-items: center; justify-content: space-between; }
  .mcp-kv-head span { font-size: 0.78rem; font-weight: 650; color: var(--muted); }
  .mcp-kv-rows { display: grid; gap: 6px; }
  .mcp-kv-row { display: flex; gap: 8px; }
  .mcp-kv-row .form-input { flex: 1 1 auto; }
  .mcp-json {
    width: 100%; box-sizing: border-box; font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 0.8rem; line-height: 1.45; resize: vertical;
  }
  .mcp-verify { margin-top: 10px; display: grid; gap: 6px; }
  .mcp-verify .inline-result { word-break: break-word; }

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
  .mcp-dialog-desc { color: var(--muted); line-height: 1.55; font-size: 0.88rem; }
  .mcp-install-preview {
    display: grid; gap: 6px; padding: 12px; border-radius: 10px;
    background: #1d211f; color: #f5f2e9;
  }
  .mcp-install-preview span {
    color: #aeb8b1; font-size: 0.66rem; font-weight: 700;
    letter-spacing: 0.08em; text-transform: uppercase;
  }
  .mcp-install-preview code {
    color: #f5f2e9; background: transparent; word-break: break-all; font-size: 0.78rem;
  }
  .mcp-security-note, .mcp-replace-note {
    margin-top: 12px; padding: 10px 12px; border-radius: 9px;
    font-size: 0.78rem; line-height: 1.5;
  }
  .mcp-security-note.local {
    background: rgba(220,38,38,0.08); border: 1px solid rgba(185,28,28,0.18); color: #991b1b;
  }
  .mcp-security-note.remote {
    background: rgba(59,130,246,0.08); border: 1px solid rgba(29,78,216,0.16); color: #1e40af;
  }
  .mcp-replace-note { background: rgba(217,119,6,0.1); color: #92400e; }
  .mcp-credential { display: grid; gap: 5px; margin-top: 14px; }
  .mcp-credential span { font-size: 0.78rem; font-weight: 650; }
  .mcp-credential input {
    width: 100%; padding: 9px 10px; border: 1px solid var(--border); border-radius: 8px;
    background: #fff; color: var(--text); font: 0.8rem/1.3 'JetBrains Mono', ui-monospace, monospace;
  }
  .mcp-credential small, .mcp-secret-note, .mcp-no-credentials {
    color: var(--subtle); font-size: 0.72rem; line-height: 1.45;
  }
  .mcp-secret-note { margin: 14px 0 8px; }
  .mcp-no-credentials { margin: 14px 0 0; }
  #mcp-dialog-error, #mcp-custom-dialog-error { margin-top: 14px; }
  .mcp-dialog-actions {
    display: flex; justify-content: flex-end; gap: 8px; margin-top: 20px;
    padding-top: 14px; border-top: 1px solid var(--border);
  }



  .events-list { display: flex; flex-direction: column; gap: 8px; }
  .event-row {
    padding: 10px 12px; border: 1px solid var(--border); border-radius: 10px;
    background: rgba(0,0,0,0.02);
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



  .conv-list { display: flex; flex-direction: column; gap: 6px; }
  .conv-row-btn {
    display: flex; align-items: center; gap: 12px;
    padding: 10px 14px; border: 1px solid var(--border); border-radius: 10px;
    background: rgba(0,0,0,0.02); cursor: pointer; text-align: left;
    transition: background 120ms, border-color 120ms;
  }
  .conv-row-btn:hover { background: rgba(0,0,0,0.05); border-color: rgba(0,0,0,0.14); }
  .conv-id { flex: 1; font-family: 'JetBrains Mono', ui-monospace, monospace; font-size: 0.84rem; }
  .conv-last { color: var(--subtle); font-size: 0.78rem; }

  .usage-table-wrap { overflow-x: auto; }
  .usage-table { width: 100%; border-collapse: collapse; font-size: 0.78rem; }
  .usage-table th, .usage-table td {
    padding: 8px 10px; border-bottom: 1px solid var(--border);
    text-align: left; white-space: nowrap;
  }
  .usage-table th {
    color: var(--subtle); font-size: 0.68rem;
    text-transform: uppercase; letter-spacing: 0.08em;
  }
  .usage-table code { font-size: 0.72rem; }

  .timeline-controls {
    display: flex; flex-wrap: wrap; gap: 18px; align-items: center; margin-bottom: 16px;
  }
  .timeline-controls label {
    display: flex; align-items: center; gap: 8px;
    font-size: 0.76rem; color: var(--muted);
  }
  .timeline-controls select {
    padding: 6px 10px; border: 1px solid var(--border); border-radius: 8px;
    background: #fff; color: var(--text); font-size: 0.8rem; max-width: 240px;
  }
  .tl-note { margin-top: 8px; font-size: 0.72rem; color: var(--subtle); }
  .tl-cards { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; margin-bottom: 16px; }
  .tl-card { background: rgba(0,0,0,0.025); border-radius: 10px; padding: 10px 12px; }
  .tl-card-label { font-size: 0.73rem; color: var(--muted); margin-bottom: 4px; }
  .tl-card-value { font-size: 1.35rem; font-weight: 600; color: var(--text); }
  .tl-legend { display: flex; gap: 16px; font-size: 0.73rem; color: var(--muted); margin-bottom: 10px; }
  .tl-legend span { display: inline-flex; align-items: center; gap: 6px; }
  .tl-legend-item { cursor: pointer; transition: opacity 100ms; }
  .tl-legend-item:hover { text-decoration: underline; }
  .tl-legend-item.active { color: var(--text); font-weight: 600; text-decoration: underline; }
  .tl-legend-item.dim { opacity: 0.4; }
  .sw { width: 10px; height: 10px; border-radius: 2px; display: inline-block; }
  .sw-cache-read { background: rgba(0,0,0,0.18); }
  .sw-cache-write { background: #3b6fb0; }
  .sw-input { background: var(--accent); }
  .sw-output { background: var(--ok-text); }
  .tl-chart {
    position: relative;
    display: flex; align-items: flex-end; gap: 6px;
    height: 216px; border-bottom: 1px solid var(--border);
  }
  .tl-peak {
    position: absolute; left: 0; right: 0; height: 0;
    border-top: 1px dashed var(--accent); pointer-events: none;
  }
  .tl-peak-label {
    position: absolute; left: 0; top: -15px;
    font-size: 0.7rem; color: var(--accent); white-space: nowrap;
  }
  .tl-bar {
    position: relative; flex: 1; min-width: 0; height: 180px;
    display: flex; flex-direction: column; justify-content: flex-end;
    border-radius: 6px 6px 0 0; transition: background 80ms ease;
  }
  .tl-bar:hover { background: rgba(0,0,0,0.06); }
  .tl-bar:hover .tl-seg { opacity: 0.55; }
  .tl-fill {
    display: flex; flex-direction: column; justify-content: flex-end;
    border-radius: 3px 3px 0 0; overflow: hidden;
  }
  .tl-tip {
    position: absolute; bottom: 100%; left: 50%; transform: translateX(-50%);
    margin-bottom: 6px; padding: 5px 9px; border-radius: 6px;
    background: var(--text); color: #fafafa; font-size: 0.7rem; line-height: 1.35;
    white-space: nowrap; opacity: 0; pointer-events: none; z-index: 5;
  }
  .tl-bar:hover .tl-tip { opacity: 1; }
  .tl-seg { display: block; width: 100%; }
  .tl-seg.tl-output { background: var(--ok-text); }
  .tl-seg.tl-input { background: var(--accent); }
  .tl-seg.tl-cache-write { background: #3b6fb0; }
  .tl-seg.tl-cache-read { background: rgba(0,0,0,0.18); }
  .tl-empty { display: block; width: 100%; height: 3px; background: var(--border); }
  .tl-axis { display: flex; justify-content: space-between; margin-top: 6px; font-size: 0.7rem; color: var(--subtle); }

  .status-pill {
    display: inline-flex; padding: 2px 9px; border-radius: 999px;
    font-size: 0.7rem; font-weight: 600; letter-spacing: 0.04em; text-transform: uppercase;
  }
  .status-pill.running { background: var(--ok-bg); color: var(--ok-text); border: 1px solid var(--ok-border); }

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
    .rail-nav[hidden] { display: none; }
    .rail-link { flex: 0 0 auto; padding: 7px 11px; }
    .rail-link span { white-space: nowrap; }
  }

  @media (max-width: 640px) {
    .config-grid { grid-template-columns: 1fr; }
    .config-row { grid-template-columns: 1fr; gap: 4px; }
    .workspace-split { grid-template-columns: 1fr; }
    .workspace-tree, .workspace-preview { max-height: 260px; }
    .mcp-preset-grid { grid-template-columns: 1fr; }
    .mcp-dialog { padding: 18px; }
  }
`;

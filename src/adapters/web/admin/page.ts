import { PRODUCT_NAME } from "../../messages.js";
import {
  escapeHtml as esc,
  portalIcon,
  renderPortalShell,
  renderPortalError,
} from "../portal-shell.js";
import { adminViewFunctionsScript, adminViewStyles } from "./client-assets.js";
import type { AdminToken } from "./types.js";

function railLink(
  id: Parameters<typeof portalIcon>[0],
  label: string,
  { active = false } = {},
): string {
  const svg = portalIcon(id, "rail");
  return `<button class="rail-link${active ? " active" : ""}" type="button" data-pane="${id}" aria-current="${active ? "page" : "false"}" aria-label="${esc(label)}" title="${esc(label)}">${svg}<span>${esc(label)}</span></button>`;
}

function settingsPane(
  id: string,
  title: string,
  description: string,
  actions: string,
  body: string,
): string {
  return `<section class="pane" id="pane-${id}" data-pane="${id}">
    <header class="pane-head">
      <div><h2 class="pane-title">${esc(title)}</h2><p class="pane-desc">${esc(description)}</p></div>
      <div class="pane-actions">${actions}</div>
    </header>
    <div class="pane-body">${body}</div>
  </section>`;
}

function refreshButton(action: string): string {
  return `<button class="refresh-btn" type="button" aria-label="Refresh" title="Refresh" onclick="${action}()">↻</button>`;
}

const workspacePanes = `${settingsPane("workspace", "Workspace", "Read-only browser for this conversation's files on disk.", refreshButton("loadWorkspace"), '<div class="workspace-split"><div id="workspace-tree" class="workspace-tree"><div class="loading-msg">Loading…</div></div><div id="workspace-preview" class="workspace-preview"><div class="placeholder-msg">Click a file to preview</div></div></div>')}

          ${settingsPane("skills", "Skills", "Instructions the agent can load for specific tasks in this conversation.", `<button class="primary-action-btn" onclick="openSkillDialog('conversation')">+ New skill</button>${refreshButton("loadSkills")}`, '<div class="skills-toolbar"><input id="skills-filter" class="skills-filter" type="search" placeholder="Filter skills" oninput="renderAllSkills()"><span id="skills-summary" class="skills-summary"></span></div><div class="workspace-split"><div id="skills-content" class="workspace-tree"><div class="loading-msg">Loading…</div></div><div id="skills-preview" class="workspace-preview"><div class="placeholder-msg">Click a skill to preview SKILL.md</div></div></div>')}`;

function adminViewBody(project: boolean) {
  return `<div class="settings-shell">
      <aside class="settings-rail" aria-label="Admin sections">

        <nav class="rail-nav" id="rail-nav-conversation" data-scope="conversation">
          ${railLink("settings", "Settings", { active: true })}
          ${project ? "" : railLink("workspace", "Workspace") + railLink("skills", "Skills")}
          ${railLink("vault", "Vault")}
          ${railLink("events", "Events")}
          ${railLink("session", "Session view")}
        </nav>

      </aside>

      <div class="settings-panels">
        <div class="tab-panel active" id="panel-conversation">
          ${settingsPane("settings", "Settings", "Model, thinking level, and auto-reply for this conversation.", refreshButton("loadSettings"), '<div id="settings-content"><div class="loading-msg">Loading…</div></div>')}

          ${project ? "" : workspacePanes}

          ${settingsPane(
            "vault",
            "Vault",
            "Personal sign-in is not available from Admin.",
            "",
            project
              ? `<p class="card-desc">This SSH project uses accounts on the remote computer. Never paste credentials into chat.</p>`
              : `<p class="card-desc">If personal sign-in is supported for your service and chat platform, open your own direct message with mikan. On Slack, send <code>/pi-login &lt;service&gt;</code>; on other supported chat platforms, send <code>/login &lt;service&gt;</code>. Never paste credentials into chat.</p>`,
          )}

          ${settingsPane("events", "Events", "Scheduled and one-shot events tied to this conversation.", refreshButton("loadConversationEvents"), '<div id="events-content"><div class="loading-msg">Loading…</div></div>')}

          ${settingsPane("session", "Session view", "The full message and tool-call timeline for this conversation.", '<button class="primary-action-btn" onclick="openSessionView()">Open in new tab ↗</button>', '<div id="session-link-result" class="link-result" style="display:none"></div><p class="card-desc">Opens the session timeline for this conversation in a new tab.</p>')}
        </div>


      </div>
    </div>

    ${project ? "" : skillDialog}`;
}

const skillDialog = `<dialog id="skill-dialog" class="mcp-dialog" aria-labelledby="skill-dialog-title">
      <div class="mcp-dialog-head">
        <div>
          <p class="eyebrow" id="skill-dialog-eyebrow">Skill</p>
          <h2 id="skill-dialog-title" class="card-title">New skill</h2>
        </div>
        <button class="mcp-dialog-close" type="button" aria-label="Close" onclick="closeSkillDialog()">×</button>
      </div>
      <div class="mcp-field">
        <span>Directory</span>
        <input id="skill-dialog-directory" class="form-input mcp-json" placeholder="my-skill" autocomplete="off" />
        <small class="mcp-secret-note">Lowercase letters, digits, hyphens. Cannot be changed after creation.</small>
      </div>
      <div class="mcp-field">
        <span>Name</span>
        <input id="skill-dialog-name" class="form-input mcp-json" placeholder="my-skill" autocomplete="off" />
      </div>
      <div class="mcp-field">
        <span>Description</span>
        <input id="skill-dialog-description" class="form-input mcp-json" placeholder="Use when …" autocomplete="off" />
      </div>
      <div class="mcp-field">
        <span>Instructions (SKILL.md body)</span>
        <textarea id="skill-dialog-content" class="form-input mcp-json" spellcheck="false" rows="12" placeholder="# My skill&#10;&#10;Instructions here."></textarea>
      </div>
      <div id="skill-dialog-error" class="inline-result err" style="display:none"></div>
      <div class="mcp-dialog-actions">
        <button class="mcp-btn" type="button" onclick="closeSkillDialog()">Cancel</button>
        <button id="skill-dialog-submit" class="primary-action-btn" type="button" onclick="submitSkillDialog(this)">Save</button>
      </div>
    </dialog>`;

export function renderAdminPage(token: AdminToken | undefined, project = false): string {
  if (!token)
    return renderPortalError({
      activeView: "admin",
      pageTitle: "Admin",
      eyebrow: `${PRODUCT_NAME} admin`,
      title: "Access Denied",
      message:
        "Admin link is missing, invalid, or expired. Send `/admin` to the bot to get a fresh link.",
    });

  const userLabel = token.platformUserName ?? token.platformUserId;
  const script = `
    const adminToken = ${JSON.stringify(token.token)};
    const defaultConversationKey = ${JSON.stringify(`${token.platform}:${token.conversationId}`)};
${adminViewFunctionsScript}
    initRailNav();`;

  return renderPortalShell({
    activeView: "admin",
    pageTitle: "Admin",
    identity: { primary: token.platform, secondary: userLabel },

    body: adminViewBody(project),
    extraStyles: adminViewStyles,
    inlineScript: script,
  });
}

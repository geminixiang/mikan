import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import {
  formatSkillFrontmatter,
  formatSkillsForPrompt,
  loadMikanSkills,
} from "../harness/skills.js";
import type { Office } from "../office/types.js";
import { applyConversationSettings } from "../settings/apply.js";
import { loadSkillPatterns, slackRoutingSnapshot, updateSkillPatterns } from "../settings/index.js";
import { createWorkspace } from "./workspace-fixture.js";

function installSkill(root: string, name: string, description: string) {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), formatSkillFrontmatter(name, description));
}

function skillPrompt(office: Office) {
  const paths = { runtimeWorkspaceRoot: "/workspace", runtimeSharedRoot: "/shared" };
  return formatSkillsForPrompt(loadMikanSkills(office, paths, loadSkillPatterns(office)).skills);
}

test("a Slack office can customize its skills and replies without changing its neighbor", () => {
  const base = mkdtempSync(join(tmpdir(), "mikan-customization-"));
  onTestFinished(() => rmSync(base, { recursive: true, force: true }));
  const workspace = createWorkspace({ root: join(base, "work"), stateDir: join(base, "state") });
  const a = workspace.office({ platform: "slack", conversationId: "D1" });
  const b = workspace.office({ platform: "slack", conversationId: "D2" });
  a.ensure();
  b.ensure();
  installSkill(workspace.skillsDir, "weekly-report", "Summarize the week");

  const stock = skillPrompt(a);
  expect(stock).toContain("weekly-report: Summarize the week");
  expect(skillPrompt(b)).toBe(stock);
  expect(slackRoutingSnapshot(a).replyMode).toBe("top-level");
  expect(slackRoutingSnapshot(b).replyMode).toBe("top-level");

  installSkill(a.skillsDir, "handoff", "List blockers for the next shift");
  updateSkillPatterns(a, "conversation", ["-weekly-report"]);
  applyConversationSettings(undefined, a, { slack: { replyMode: "thread" } });

  const custom = skillPrompt(a);
  expect(custom).toContain("handoff: List blockers for the next shift");
  expect(custom).not.toContain("weekly-report");
  expect(slackRoutingSnapshot(a).replyMode).toBe("thread");
  expect(skillPrompt(b)).toBe(stock);
  expect(slackRoutingSnapshot(b).replyMode).toBe("top-level");

  updateSkillPatterns(a, "conversation", []);
  const inherited = skillPrompt(a);
  expect(inherited).toContain("weekly-report: Summarize the week");
  expect(inherited).toContain("handoff: List blockers for the next shift");
  expect(slackRoutingSnapshot(a).replyMode).toBe("thread");
  expect(skillPrompt(b)).toBe(stock);
});

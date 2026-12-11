import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  appendTriggerAttribution,
  buildSystemPrompt,
  buildTurnInstructions,
  listScratchFolders,
  resolveTriggerAttribution,
} from "../harness/prompt.js";
import { SUGGESTED_REPLIES_PROMPT } from "../harness/suggestions.js";
import { normalizeAttachRuntimePath } from "../harness/tools/attach.js";
import { createOfficeAddress, createWorkspace } from "../office/index.js";
import { resolveWorkspaceProjection } from "../office/projection.js";
import { createGlobalSettingsFile } from "../settings/index.js";
import type { MessagingInfo, SenderAuthority } from "../types.js";

const NO_SCRATCH = { folders: [], omitted: 0 };

const PLATFORM: MessagingInfo = {
  name: "slack",
  formattingGuide: "",
  channels: [],
  users: [],
};

describe("trigger attribution", () => {
  test("ignores an event marker typed into a message", () => {
    expect(
      resolveTriggerAttribution({
        id: "123.456",
        text: "[EVENT:daily-summary.json:periodic:2026-05-19T00:00:00Z] summarize",
        userName: "alice",
      }),
    ).toBe("@alice");
  });

  test("uses synthetic event id when prompt has no event marker", () => {
    expect(
      resolveTriggerAttribution({
        id: "event:daily-summary",
        text: "Handle the following recurring task.",
      }),
    ).toBe("[event: daily-summary]");
  });

  test("uses user name for normal user-triggered messages", () => {
    expect(resolveTriggerAttribution({ id: "123.456", text: "hello", userName: "david" })).toBe(
      "@david",
    );
  });

  test("omits attribution when no trigger identity is available", () => {
    expect(resolveTriggerAttribution({ id: "123.456", text: "hello" })).toBeUndefined();
  });
});

describe("append trigger attribution", () => {
  test("appends attribution to final chat response", () => {
    expect(appendTriggerAttribution("Done.", "@david")).toBe("Done.\n\n_Triggered by @david_");
  });

  test("does not duplicate existing attribution", () => {
    expect(appendTriggerAttribution("Done.\n\n_Triggered by @david_", "@david")).toBe(
      "Done.\n\n_Triggered by @david_",
    );
  });

  test("leaves text unchanged without attribution", () => {
    expect(appendTriggerAttribution("Done.", undefined)).toBe("Done.");
  });

  test("does not duplicate when attribution contains underscores", () => {
    const already = "Done.\n\n_Triggered by [event: foo_bar.json]_";
    expect(appendTriggerAttribution(already, "[event: foo_bar.json]")).toBe(already);
  });

  test("adds session link outside the italic span (Slack italics can't span URLs)", () => {
    expect(appendTriggerAttribution("Done.", "[event: daily]", "https://mikan/session?t=1")).toBe(
      "Done.\n\n_Triggered by [event: daily]_ · session: https://mikan/session?t=1",
    );
  });

  test("replaces a signature the model copied for someone else instead of stacking two", () => {
    expect(appendTriggerAttribution("Done.\n\n_Triggered by @alice_", "@bob")).toBe(
      "Done.\n\n_Triggered by @bob_",
    );
  });

  test("replaces a garbled, unclosed signature line the model wrote from habit", () => {
    expect(
      appendTriggerAttribution("R5A-OK  \n_Triggered by @U0123456ությանը", "@U0123456789"),
    ).toBe("R5A-OK\n\n_Triggered by @U0123456789_");
  });

  test.each([
    "Done._Triggered by @david_",
    "Done._Triggered by @david",
    "Done. Triggered by @david",
  ])("replaces the signature the model appended to its last line: %s", (text) => {
    expect(appendTriggerAttribution(text, "@david")).toBe("Done.\n\n_Triggered by @david_");
  });

  test("keeps a sentence that merely mentions the phrase mid-line", () => {
    expect(appendTriggerAttribution("The job was Triggered by cron.", "@bob")).toBe(
      "The job was Triggered by cron.\n\n_Triggered by @bob_",
    );
  });

  test("upgrades existing event attribution with session link", () => {
    expect(
      appendTriggerAttribution(
        "Done.\n\n_Triggered by [event: daily]_",
        "[event: daily]",
        "https://mikan/session?t=1",
      ),
    ).toBe("Done.\n\n_Triggered by [event: daily]_ · session: https://mikan/session?t=1");
  });
});

describe("turn instructions", () => {
  test("empty for a plain interactive turn, so the user's message carries no instruction prefix", () => {
    expect(buildTurnInstructions(undefined)).toBe("");
  });

  test("names the event file in event-trigger mode", () => {
    const result = buildTurnInstructions("daily-summary");
    expect(result).toContain("## Event Trigger Mode");
    expect(result).toContain("`daily-summary.json`");
    expect(result).not.toContain("Triggered by");
  });
});

describe("attach path validation", () => {
  test("resolves relative attach paths from the conversation directory", () => {
    expect(normalizeAttachRuntimePath("report.md", "/workspace", "/workspace/C123")).toBe(
      "/workspace/C123/report.md",
    );
  });

  test("keeps absolute attach paths inside the runtime workspace", () => {
    expect(
      normalizeAttachRuntimePath("/workspace/C123/report.txt", "/workspace", "/workspace/C123"),
    ).toBe("/workspace/C123/report.txt");
  });

  test("rejects parent traversal in attach paths", () => {
    expect(() =>
      normalizeAttachRuntimePath("../outside.txt", "/workspace", "/workspace/C123"),
    ).toThrow("parent-directory traversal");
    expect(() =>
      normalizeAttachRuntimePath("/workspace/C123/../outside.txt", "/workspace", "/workspace/C123"),
    ).toThrow("parent-directory traversal");
  });

  test("rejects absolute paths outside the runtime workspace", () => {
    expect(() =>
      normalizeAttachRuntimePath("/etc/passwd", "/workspace", "/workspace/C123"),
    ).toThrow("runtime workspace");
    expect(() =>
      normalizeAttachRuntimePath("/workspace-other/file.txt", "/workspace", "/workspace/C123"),
    ).toThrow("runtime workspace");
  });
});

describe("sandbox environment description", () => {
  let stateDir: string;
  let workspaceDir: string;

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), "mikan-prompt-host-env-"));
    workspaceDir = join(stateDir, "workspace");
    mkdirSync(workspaceDir, { recursive: true });
    createGlobalSettingsFile(stateDir);
  });

  afterEach(() => {
    rmSync(stateDir, { recursive: true, force: true });
  });

  test("adds the suggested replies section only for a platform that shows them", () => {
    const workspace = createWorkspace({ root: workspaceDir, stateDir });
    const office = workspace.office(createOfficeAddress("slack", "C123"));
    const build = (platform: MessagingInfo) =>
      buildSystemPrompt({
        workspacePath: workspaceDir,
        office,
        memory: "(no memory)",
        platform,
        skills: [],
        projection: resolveWorkspaceProjection(office),
        scratch: NO_SCRATCH,
      });
    const without = build(PLATFORM);

    expect(without).not.toContain("Suggested replies");
    expect(build({ ...PLATFORM, showsSuggestedReplies: false })).toBe(without);
    expect(build({ ...PLATFORM, showsSuggestedReplies: true })).toBe(
      `${without}${SUGGESTED_REPLIES_PROMPT}`,
    );
  });

  test("leaves chat signatures and the clock to mikan and asks for signatures only on GitHub writes", () => {
    const workspace = createWorkspace({ root: workspaceDir, stateDir });
    const office = workspace.office(createOfficeAddress("slack", "C123"));
    const prompt = buildSystemPrompt({
      workspacePath: workspaceDir,
      office,
      memory: "(no memory)",
      platform: PLATFORM,
      skills: [],
      projection: resolveWorkspaceProjection(office),
      scratch: NO_SCRATCH,
    });

    expect(prompt).not.toContain("use: date");
    expect(prompt).toContain("send time");
    expect(prompt).toContain("gh pr comment");
    expect(prompt).toContain("_Triggered by @<user>_");
    expect(prompt).toMatch(/mikan (adds|appends) .*signature/i);
    expect(prompt).not.toMatch(/saluting_face/);
  });

  test("says how to find a public channel's log from another conversation", () => {
    const workspace = createWorkspace({ root: workspaceDir, stateDir });
    const office = workspace.office(createOfficeAddress("slack", "D123"));
    const prompt = buildSystemPrompt({
      workspacePath: workspaceDir,
      office,
      memory: "(no memory)",
      platform: PLATFORM,
      skills: [],
      projection: resolveWorkspaceProjection(office),
      scratch: NO_SCRATCH,
    });

    expect(prompt).toContain("office directory name contains its lowercased channel ID");
    expect(prompt).toContain("| grep -i <channel ID>");
    expect(prompt).toContain("its log.jsonl holds that channel's messages and thread replies");
  });

  test("tells the agent whose GitHub account a run has and how a sender links their own", () => {
    const workspace = createWorkspace({ root: workspaceDir, stateDir });
    const office = workspace.office(createOfficeAddress("slack", "C123"));
    const build = (github: {
      identity: "sender" | "shared" | "none";
      authority?: SenderAuthority;
    }) =>
      buildSystemPrompt({
        workspacePath: workspaceDir,
        office,
        memory: "(no memory)",
        platform: PLATFORM,
        skills: [],
        projection: resolveWorkspaceProjection(office),
        scratch: NO_SCRATCH,
        github,
      });

    const own = build({ identity: "sender", authority: "own_message" });
    expect(own).toContain("the token the sender linked through mikan's GitHub login");
    expect(own).not.toContain("direct message");

    const shared = build({ identity: "shared", authority: "own_message" });
    expect(shared).toContain("may be read-only");
    expect(shared).toContain("send `/login` to the bot in a direct message");

    expect(build({ identity: "none", authority: "own_message" })).toContain(
      "no GitHub token is available",
    );
    expect(build({ identity: "shared", authority: "platform_action" })).not.toContain("/login");

    const unattended = build({ identity: "shared", authority: undefined });
    expect(unattended).toContain("not started by the sender's own chat message");
    expect(unattended).not.toContain("/login");
  });

  test("keeps credentials out of files in every run", () => {
    const workspace = createWorkspace({ root: workspaceDir, stateDir });
    const office = workspace.office(createOfficeAddress("slack", "C123"));
    const prompt = buildSystemPrompt({
      workspacePath: workspaceDir,
      office,
      memory: "(no memory)",
      platform: PLATFORM,
      skills: [],
      projection: resolveWorkspaceProjection(office),
      scratch: NO_SCRATCH,
    });

    expect(prompt).toContain("GitHub tokens reach you only as environment variables");
    expect(prompt).toContain("other credentials may also be mounted as files");
    expect(prompt).toContain(
      "Never copy a token, an environment value, or a mounted credential file",
    );
    expect(prompt).toContain(".git-credentials");
  });

  test("offers no way to answer a run without replying", () => {
    const workspace = createWorkspace({ root: workspaceDir, stateDir });
    const office = workspace.office(createOfficeAddress("slack", "C123"));
    const prompt = buildSystemPrompt({
      workspacePath: workspaceDir,
      office,
      memory: "(no memory)",
      platform: PLATFORM,
      skills: [],
      projection: resolveWorkspaceProjection(office),
      scratch: NO_SCRATCH,
    });

    expect(prompt).not.toContain("[SILENT]");
    expect(prompt).not.toContain("[EVENT:");
    expect(prompt).not.toMatch(/nothing to report/i);
  });

  test("points history questions at log.jsonl, never at host-only session files", () => {
    const workspace = createWorkspace({ root: workspaceDir, stateDir });
    const office = workspace.office(createOfficeAddress("slack", "C123"));
    const prompt = buildSystemPrompt({
      workspacePath: "/workspace",
      office,
      memory: "(no memory)",
      platform: PLATFORM,
      skills: [],
      projection: resolveWorkspaceProjection(office),
      scratch: NO_SCRATCH,
    });

    expect(prompt).toContain("log.jsonl");
    expect(prompt).not.toMatch(/sessions\//);
  });

  test("tells the agent bash and relative paths start in the conversation's directory", () => {
    const workspace = createWorkspace({ root: workspaceDir, stateDir });
    const office = workspace.office(createOfficeAddress("slack", "C123"));
    const projection = resolveWorkspaceProjection(office);
    const prompt = buildSystemPrompt({
      workspacePath: workspaceDir,
      office,
      memory: "(no memory)",
      platform: PLATFORM,
      skills: [],
      projection,
      scratch: NO_SCRATCH,
    });

    expect(prompt).toContain(
      `Bash commands start in this conversation's directory, ${workspaceDir}/${office.key}, and relative paths in every tool resolve there`,
    );
  });

  test("tells the agent a managed container keeps only its workspace across image updates", () => {
    const workspace = createWorkspace({ root: workspaceDir, stateDir });
    const office = workspace.office(createOfficeAddress("slack", "C123"));
    const prompt = buildSystemPrompt({
      workspacePath: "/workspace",
      office,
      memory: "(no memory)",
      platform: PLATFORM,
      skills: [],
      projection: resolveWorkspaceProjection(office),
      scratch: NO_SCRATCH,
    });

    expect(prompt).toContain("Only files under /workspace persist");
    expect(prompt).not.toContain("persist for this user's container");
  });
});

describe("system prompt memory guidance", () => {
  let stateDir: string;
  let workspaceDir: string;

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), "mikan-prompt-memory-"));
    workspaceDir = join(stateDir, "workspace");
    mkdirSync(workspaceDir, { recursive: true });
    createGlobalSettingsFile(stateDir);
  });

  afterEach(() => {
    rmSync(stateDir, { recursive: true, force: true });
  });

  function projectionFor(
    visibility: "public" | "private",
  ): ReturnType<typeof resolveWorkspaceProjection> {
    const workspace = createWorkspace({ root: workspaceDir, stateDir });
    const office = workspace.office(createOfficeAddress("slack", "C123"));
    const base = resolveWorkspaceProjection(office);
    const { globalKnowledgeReadOnly: _ignored, ...sources } = base.promptSources;
    return {
      ...base,
      visibility,
      promptSources: {
        ...sources,
        globalMemoryPath: join(workspaceDir, "MEMORY.md"),
        globalSkillsDir: join(workspaceDir, "skills"),
        ...(visibility === "private" ? { globalKnowledgeReadOnly: true } : {}),
      },
    };
  }

  test("lists only the channels this office can read", () => {
    const projection = { ...projectionFor("private"), readableConversationIds: ["C123", "C200"] };
    const office = createWorkspace({ root: workspaceDir, stateDir }).office(
      createOfficeAddress("slack", "C123"),
    );
    const prompt = buildSystemPrompt({
      workspacePath: workspaceDir,
      office,
      memory: "(no memory)",
      platform: {
        ...PLATFORM,
        channels: [
          { id: "C123", name: "here" },
          { id: "C200", name: "general" },
          { id: "G300", name: "secret-plans" },
          { id: "D400", name: "DM:alice" },
        ],
      },
      skills: [],
      projection,
      scratch: NO_SCRATCH,
    });

    expect(prompt).toContain("C123\t#here");
    expect(prompt).toContain("C200\t#general");
    expect(prompt).not.toContain("secret-plans");
    expect(prompt).not.toContain("DM:alice");
  });

  test("public visibility tells the agent it can write shared memory", () => {
    const projection = projectionFor("public");
    const office = createWorkspace({ root: workspaceDir, stateDir }).office(
      createOfficeAddress("slack", "C123"),
    );
    const prompt = buildSystemPrompt({
      workspacePath: workspaceDir,
      office,
      memory: "(no memory)",
      platform: PLATFORM,
      skills: [],
      projection,
      scratch: NO_SCRATCH,
    });

    expect(prompt).toContain("Write important shared knowledge to");
    expect(prompt).not.toContain("mounted read-only");
  });

  test("private visibility tells the agent shared memory is read-only", () => {
    const projection = projectionFor("private");
    const office = createWorkspace({ root: workspaceDir, stateDir }).office(
      createOfficeAddress("slack", "C123"),
    );
    const prompt = buildSystemPrompt({
      workspacePath: workspaceDir,
      office,
      memory: "(no memory)",
      platform: PLATFORM,
      skills: [],
      projection,
      scratch: NO_SCRATCH,
    });

    expect(prompt).toContain("mounted read-only for this private office");
    expect(prompt).toContain("writes to it are rejected");
    expect(prompt).toContain("it never leaves this conversation");
  });

  test("treats memory as a revisable anchor below newer and Live evidence", () => {
    const projection = projectionFor("public");
    const office = createWorkspace({ root: workspaceDir, stateDir }).office(
      createOfficeAddress("slack", "C123"),
    );
    const prompt = buildSystemPrompt({
      workspacePath: workspaceDir,
      office,
      memory: "(no memory)",
      platform: PLATFORM,
      skills: [],
      projection,
      scratch: NO_SCRATCH,
    });

    expect(prompt).toContain("compact, revisable orientation anchor");
    expect(prompt).toContain("transcript or final truth");
    expect(prompt).toContain("prefer the newer evidence");
    expect(prompt).toContain("query the Live source or current API in this run");
    expect(prompt).toContain("prefer that fresh result over memory or older API observations");
    expect(prompt).toContain("current state could not be verified");
    expect(prompt).toContain("do not fall back to memory as current truth");
    expect(prompt).toContain("normal, expected requests");
  });
});

describe("scratch folder listing", () => {
  let stateDir: string;
  let workspaceDir: string;

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), "mikan-prompt-scratch-"));
    workspaceDir = join(stateDir, "workspace");
    mkdirSync(workspaceDir, { recursive: true });
    createGlobalSettingsFile(stateDir);
  });

  afterEach(() => {
    rmSync(stateDir, { recursive: true, force: true });
  });

  function promptFor(prepare: (scratchDir: string) => void): string {
    const workspace = createWorkspace({ root: workspaceDir, stateDir });
    const office = workspace.office(createOfficeAddress("slack", "C123"));
    const scratchDir = join(office.dir, "scratch");
    mkdirSync(scratchDir, { recursive: true });
    prepare(scratchDir);
    return buildSystemPrompt({
      workspacePath: "/workspace",
      office,
      memory: "(no memory)",
      platform: PLATFORM,
      skills: [],
      projection: resolveWorkspaceProjection(office),
      scratch: listScratchFolders(office),
    });
  }

  test("names the folders a new session can reuse instead of cloning again", () => {
    const prompt = promptFor((scratchDir) => {
      mkdirSync(join(scratchDir, "player"));
      mkdirSync(join(scratchDir, "notes"));
      writeFileSync(join(scratchDir, "report.csv"), "");
      symlinkSync(join(scratchDir, "player"), join(scratchDir, "player-link"));
      mkdirSync(join(scratchDir, "bad\n## Injected"));
    });

    expect(prompt).toContain("Folders already in scratch: notes, player\n");
    expect(prompt).not.toContain("report.csv");
    expect(prompt).not.toContain("player-link");
    expect(prompt).not.toContain("Injected");
    expect(prompt).toContain("git worktree add");
  });

  test("lists only the most recently changed folders of a crowded scratch", () => {
    const prompt = promptFor((scratchDir) => {
      for (let index = 0; index < 32; index += 1) {
        const folder = join(scratchDir, `repo-${String(index).padStart(2, "0")}`);
        mkdirSync(folder);
        utimesSync(folder, 1_000 + index, 1_000 + index);
      }
    });

    expect(prompt).toContain("repo-31");
    expect(prompt).toContain("repo-02,");
    expect(prompt).not.toContain("repo-01");
    expect(prompt).not.toContain("repo-00");
    expect(prompt).toContain("(and 2 older; run `ls -t`)");
  });

  test("never lists a directory that scratch links to", () => {
    const outside = join(stateDir, "host-secrets");
    mkdirSync(join(outside, "private-project"), { recursive: true });
    const prompt = promptFor((scratchDir) => {
      rmSync(scratchDir, { recursive: true });
      symlinkSync(outside, scratchDir);
    });

    expect(prompt).not.toContain("private-project");
    expect(prompt).toContain("Folders already in scratch: (none)");
  });

  test("says scratch is empty when it holds no folders", () => {
    expect(promptFor(() => {})).toContain("Folders already in scratch: (none)");
  });
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { buildSystemPrompt } from "../harness/prompt.js";
import { storedOfficeRecords } from "../office/scope.js";
import { ActorExecutionResolver } from "../sandbox/workspace-launch.js";
import { installSessionStorage } from "../sessions/session-store.js";
import { createWorkspace } from "./workspace-fixture.js";

const notice =
  "The host could not establish that this workspace has stayed private. This computer does not provide personal Git/gh authorization for this run. Do not infer account status or remote request outcomes from this restriction.";

test.each([
  ["direct", false, true],
  ["direct", true, false],
  ["shared", false, false],
] as const)(
  "%s, private continuity=%s: scoped Git notice=%s",
  async (kind, permitted, expected) => {
    const dir = mkdtempSync(join(tmpdir(), "mikan-prompt-"));
    try {
      const workspace = createWorkspace({ root: join(dir, "workspace"), stateDir: dir });
      const address = {
        platform: "slack",
        conversationId: kind === "direct" ? "D1" : "C1",
      } as const;
      const withOffice = storedOfficeRecords(dir, installSessionStorage, workspace, {
        permitsPersonalGit: () => permitted,
      })(() => ({ office: address, installation: "acme", kind }));
      await withOffice({}, async (scope) => {
        const decision = await new ActorExecutionResolver(undefined).resolve({
          address,
          userId: "peer",
          projection: scope.workspaceProjection(),
        });
        try {
          const input = {
            paths: decision.pathContext,
            platform: { name: "slack" as const, formattingGuide: "", channels: [], users: [] },
            memory: "",
            skills: [],
            scratch: { folders: [], omitted: 0 },
          };
          expect(decision.projection.readableConversationIds).toEqual([address.conversationId]);
          expect(
            buildSystemPrompt({ ...input, projection: decision.projection }).split(notice),
          ).toHaveLength(expected ? 2 : 1);
          const idsOnly = {
            readableConversationIds: [address.conversationId, "C2"],
            promptSources: {},
          };
          expect(buildSystemPrompt({ ...input, projection: idsOnly })).not.toContain(notice);
        } finally {
          decision.release();
        }
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

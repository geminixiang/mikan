import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { buildSystemPrompt } from "../harness/prompt.js";
import { publicSnapshotMount } from "../office/mount-plan.js";
import { storedOfficeRecords } from "../office/scope.js";
import { ActorExecutionResolver } from "../sandbox/workspace-launch.js";
import { installSessionStorage } from "../sessions/session-store.js";
import { createWorkspace } from "./workspace-fixture.js";

const notice =
  "The host could not establish private workspace continuity or rule out public snapshots. This computer does not provide personal Git/gh authorization for this run. Do not infer account status or remote request outcomes from this restriction.";

test.each([
  ["direct", true, true, true],
  ["direct", false, true, false],
  ["direct", true, false, true],
  ["shared", true, true, false],
] as const)(
  "%s, captured=%s, current=%s: scoped Git notice=%s",
  async (kind, captured, current, expected) => {
    const dir = mkdtempSync(join(tmpdir(), "mikan-prompt-"));
    try {
      const workspace = createWorkspace({ root: join(dir, "workspace"), stateDir: dir });
      const address = {
        platform: "slack",
        conversationId: kind === "direct" ? "D1" : "C1",
      } as const;
      const source = join(dir, "snapshot");
      mkdirSync(source);
      const mounts = captured ? [publicSnapshotMount("shared", source, "C2")] : [];
      const withOffice = storedOfficeRecords(dir, installSessionStorage, workspace, {
        capture: async () => ({
          mounts,
          restrictPersonalGit: captured,
          current: () => current,
          close() {},
        }),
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
          expect(decision.projection.readableConversationIds).toEqual(
            captured && current ? [address.conversationId, "C2"] : [address.conversationId],
          );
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

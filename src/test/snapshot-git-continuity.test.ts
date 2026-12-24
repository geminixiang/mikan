import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test, expect, vi, onTestFinished } from "vitest";
import { slackPublicVisibility } from "../adapters/slack/public-visibility.js";
import { publicOfficeSnapshots } from "../office/public-snapshots.js";
import { materializeWorkspace } from "../office/projection.js";
import { startTurnJournal } from "../runtime/turn-journal.js";
import { verifiedComputerAdmission } from "../runtime/live-receipts.js";
import { GithubComputerProvisioning } from "../sandbox/github-provisioning.js";
import { installSessionStorage } from "../sessions/session-store.js";
import { createWorkspace } from "./workspace-fixture.js";
import { publicOccurrenceFixture } from "./fixtures/public-occurrence.js";
import { withAdmittedProjection } from "./fixtures/admitted-projection.js";

test.each(["same journal", "reopen"] as const)(
  "Git remains restricted after a DM reads a public snapshot: %s",
  async (mode) => {
    const base = mkdtempSync(join(tmpdir(), "dm-history-"));
    onTestFinished(() => rmSync(base, { recursive: true, force: true }));
    const paths = { root: join(base, "work"), stateDir: join(base, "state") };
    let hidden = false;
    async function boot() {
      const workspace = createWorkspace(paths);
      const snapshots = publicOfficeSnapshots(workspace, installSessionStorage);
      const verifier = await slackPublicVisibility({
        auth: { test: async () => ({ ok: true, team_id: "acme", user_id: "bot" }) },
        conversations: {
          info: async ({ channel }) => ({
            ok: true,
            channel: {
              id: channel,
              context_team_id: "acme",
              is_member: true,
              is_channel: true,
              is_private: hidden,
            },
          }),
        },
      });
      snapshots.installSlack(verifier);
      const journal = startTurnJournal(
        join(paths.stateDir, "turns.sqlite"),
        snapshots.officeRecords,
      );
      const owner = {
        signal: new AbortController().signal,
        current: () => true,
        grant: async () => undefined,
      };
      const lookup = vi.fn((p: object) =>
        verifiedComputerAdmission(journal, p) ? owner : undefined,
      );
      const broker = new GithubComputerProvisioning(
        { ownerFor: lookup, listen: async () => {} },
        async () => {
          throw Error("unexpected engine lookup");
        },
      );
      async function turn(id: string, ts: string) {
        const dm = workspace.office({ platform: "slack", conversationId: id });
        return withAdmittedProjection(
          workspace,
          dm.address,
          async (projection) => {
            expect(await verifiedComputerAdmission(journal, projection)?.verify()).toBe(true);
            const plan = materializeWorkspace(projection);
            const marker = join(dm.dir, "marker");
            const published = plan.mounts.find((m) => m.target.startsWith("/shared/public/"));
            if (published) writeFileSync(marker, readFileSync(join(published.source, "sample")));
            const github = broker.owner(plan.key, {
              projection,
              conversationId: id,
              mounts: [...plan.mounts],
            });
            return {
              public: !!published,
              persisted: existsSync(marker) ? readFileSync(marker, "utf8") : undefined,
              github: !!github,
            };
          },
          snapshots,
          "peer",
          { journal, ts },
        );
      }
      return { workspace, snapshots, turn, lookup, verifier, close: () => journal.close() };
    }
    let app = await boot();
    try {
      await publicOccurrenceFixture(() => true, app.snapshots, "acme").receipt("C2", "1")();
      writeFileSync(
        join(app.workspace.office({ platform: "slack", conversationId: "C2" }).dir, "sample"),
        "from channel",
      );
      expect(await app.turn("D1", "101.1")).toEqual({
        public: true,
        persisted: "from channel",
        github: false,
      });
      hidden = true;
      app.verifier.invalidate();
      if (mode === "reopen") {
        app.close();
        app = await boot();
      }
      expect(await app.turn("D1", "102.1")).toEqual({
        public: false,
        persisted: "from channel",
        github: false,
      });
      const address = { platform: "slack", conversationId: "D1" } as const;
      expect(app.snapshots.permitsPersonalGit(address, "acme")).toBe(false);
      expect(app.lookup).not.toHaveBeenCalled();
      expect(await app.turn("D2", "103.1")).toEqual({
        public: false,
        persisted: undefined,
        github: true,
      });
      expect(app.lookup).toHaveBeenCalledOnce();
      const control = { platform: "slack", conversationId: "D2" } as const;
      expect(app.snapshots.permitsPersonalGit(control, "acme")).toBe(true);
      expect(app.snapshots.permitsPersonalGit(control, "other")).toBe(false);
      expect(app.snapshots.permitsPersonalGit({ ...control, conversationId: "D3" }, "acme")).toBe(
        false,
      );
    } finally {
      app.close();
    }
  },
);

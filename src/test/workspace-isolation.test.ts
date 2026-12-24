import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { officeInstallations } from "../office/installations.js";
import { materializeWorkspace } from "../office/projection.js";
import type { Office, WorkspaceProjection } from "../office/types.js";
import { verifiedComputerAdmission } from "../runtime/live-receipts.js";
import { startTurnJournal } from "../runtime/turn-journal.js";
import { GithubComputerProvisioning } from "../sandbox/github-provisioning.js";
import { installSessionStorage } from "../sessions/session-store.js";
import { withAdmittedProjection } from "./fixtures/admitted-projection.js";
import { publicOccurrenceFixture } from "./fixtures/public-occurrence.js";
import { createWorkspace } from "./workspace-fixture.js";

function installation() {
  const base = mkdtempSync(join(tmpdir(), "mikan-isolation-"));
  onTestFinished(() => rmSync(base, { recursive: true, force: true }));
  const paths = { root: join(base, "work"), stateDir: join(base, "state") };
  const boot = () => {
    const workspace = createWorkspace(paths);
    return { workspace, installations: officeInstallations(workspace, installSessionStorage) };
  };
  return { boot, paths };
}

function markLegacyPublic(office: Office) {
  office.ensure();
  mkdirSync(office.stateDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(office.stateDir, "channel-kind"), "public_channel\n", { mode: 0o600 });
  writeFileSync(join(office.dir, "report"), "from another channel");
}

test.each(["direct", "shared"] as const)(
  "%s work mounts its own files and installation knowledge, never another channel",
  async (kind) => {
    const { workspace, installations } = installation().boot();
    const ingress = publicOccurrenceFixture(() => true, installations, "acme");
    for (const id of ["C2", "C3"]) {
      await ingress.receipt(id, "1")();
      markLegacyPublic(workspace.office({ platform: "slack", conversationId: id }));
    }
    const own = workspace.office({
      platform: "slack",
      conversationId: kind === "direct" ? "D1" : "C1",
    });
    const check = vi.fn(async (projection: WorkspaceProjection) => {
      const plan = materializeWorkspace(projection);
      expect(plan.address).toEqual(own.address);
      expect(plan.mounts).toEqual([
        { source: own.dir, target: "/workspace", readOnly: false },
        { source: workspace.memoryPath, target: "/shared/MEMORY.md", readOnly: true },
        { source: workspace.skillsDir, target: "/shared/skills", readOnly: true },
      ]);
      expect(plan.readableConversationIds).toEqual([own.address.conversationId]);
    });
    if (kind === "direct") {
      await withAdmittedProjection(workspace, own.address, check, installations);
    } else {
      await publicOccurrenceFixture(
        () => true,
        installations,
        "acme",
        (turn) => check(turn.context.message.projection!),
      ).receipt("C1", "2")();
    }
    expect(check).toHaveBeenCalledOnce();
  },
);

test.each([
  ["a new DM", undefined, true],
  ["a DM that was once offered another channel's files", "exposed", false],
] as const)(
  "%s in an installation with public channels: personal Git across a restart",
  async (_, history, allowed) => {
    const { boot, paths } = installation();
    const address = { platform: "slack", conversationId: "D1" } as const;
    async function turn(ts: string) {
      const { workspace, installations } = boot();
      await publicOccurrenceFixture(() => true, installations, "acme").receipt("C2", ts)();
      markLegacyPublic(workspace.office({ platform: "slack", conversationId: "C2" }));
      const journal = startTurnJournal(
        join(paths.stateDir, "turns.sqlite"),
        installations.officeRecords,
      );
      const owner = {
        signal: new AbortController().signal,
        current: () => true,
        grant: async () => undefined,
      };
      const ownerFor = vi.fn((projection: object) =>
        verifiedComputerAdmission(journal, projection) ? owner : undefined,
      );
      const broker = new GithubComputerProvisioning(
        { ownerFor, listen: async () => {} },
        async () => {
          throw Error("unexpected engine lookup");
        },
      );
      try {
        return await withAdmittedProjection(
          workspace,
          address,
          async (projection) => {
            const plan = materializeWorkspace(projection);
            const granted = broker.owner(plan.key, {
              projection,
              conversationId: "D1",
              mounts: [...plan.mounts],
            });
            expect(ownerFor).toHaveBeenCalledTimes(granted ? 1 : 0);
            return [granted === owner, installations.permitsPersonalGit(address, "acme")];
          },
          installations,
          "peer",
          { journal, ts },
        );
      } finally {
        journal.close();
      }
    }
    expect(await turn("101.1")).toEqual([true, true]);
    if (history) {
      const key = boot().workspace.office(address).key;
      const binding = join(paths.stateDir, "office-installations", key);
      const record = JSON.parse(readFileSync(binding, "utf8"));
      writeFileSync(binding, JSON.stringify({ ...record, publicSnapshotSeen: true }));
    }
    expect(await turn("102.1")).toEqual([allowed, allowed]);
    const { installations } = boot();
    expect(installations.permitsPersonalGit(address, "other")).toBe(false);
    expect(installations.permitsPersonalGit(address, "")).toBe(false);
    expect(
      installations.permitsPersonalGit({ platform: "slack", conversationId: "D9" }, "acme"),
    ).toBe(false);
  },
);

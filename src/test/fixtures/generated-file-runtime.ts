import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { expect, onTestFinished } from "vitest";
import { readFileSync, truncateSync, writeFileSync } from "node:fs";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { createMikanTools } from "../../harness/tools/index.js";
import { createEventTool } from "../../harness/tools/event.js";
import { OfficeEventStore } from "../../events/index.js";
import { runTestTool } from "../tool-api.js";
import type { ConnectNativeSource, PublicConnection } from "../../adapters/types.js";
import {
  createConversationRuntime,
  publicFileReceipt,
} from "../../runtime/conversation-runtime.js";
import { publicOfficeSnapshots } from "../../office/public-snapshots.js";
import { installSessionStorage } from "../../sessions/session-store.js";
import { startTurnJournal } from "../../runtime/turn-journal.js";
import { createIdentity } from "../../identity/index.js";
import { MikanModels } from "../../harness/models.js";
import type { Workspace } from "../../office/types.js";
import { runtimeServices } from "../runtime-services.js";

export function generatedFileRuntime(
  workspace: Workspace,
  failure?: "path" | "size" | "unknown" | "legacy",
) {
  const snapshots = publicOfficeSnapshots(workspace, installSessionStorage);
  const journal = startTurnJournal(
    join(workspace.stateDir, "files.sqlite"),
    snapshots.officeRecords,
    undefined,
    undefined,
    { publicFileReceipt: (message) => publicFileReceipt(runtime, message) },
  );
  let connectLive!: ConnectNativeSource, connectPublic!: PublicConnection;
  const commits: Promise<void>[] = [];
  const runtime: ReturnType<typeof createConversationRuntime> = createConversationRuntime(
    {
      ...runtimeServices(workspace.stateDir),
      models: MikanModels.create({ modelsJsonPath: join(workspace.stateDir, "models.json") }),
      attachBytes: journal.attachBytes,
      runnerFactory: async () => ({
        compact: async () => {
          throw Error();
        },
        dispose: async () => {},
        syncChatHistory: async () => {},
        run: async (message, responder) => {
          const office = workspace.office(message.address);
          office.ensure();
          const sample = message.attachments?.find(({ name }) => name === "sample.csv");
          const csv = sample
            ? readFileSync(join(office.dir, sample.workspaceFile), "utf8").replaceAll(", ", ",")
            : "id,value\n1,clean\n";
          writeFileSync(join(office.dir, "cleaned.csv"), csv);
          const env = new NodeExecutionEnv({ cwd: workspace.root });
          const pack = createMikanTools(
            { env: () => env },
            createEventTool(new OfficeEventStore(office.eventFiles())),
            {},
          );
          pack.bindRun({
            message,
            responder,
            platformName: message.address.platform,
            runtimeWorkspaceRoot: workspace.root,
          });
          if (failure === "size")
            truncateSync(join(office.dir, "cleaned.csv"), 100 * 1024 * 1024 + 1);
          if (failure === "legacy") {
            const history = new DatabaseSync(join(workspace.stateDir, "files.sqlite"));
            try {
              history
                .prepare("INSERT INTO legacy_file_work VALUES(?,?,1)")
                .run(message.requestId!, "historical-outcome");
            } finally {
              history.close();
            }
          }
          const attempt = runTestTool(
            pack.tools.find((t) => t.name === "attach")!,
            {
              label: "Share cleaned file",
              path: failure === "path" ? "../private-fixture" : "cleaned.csv",
            },
          );
          if (failure) {
            await attempt.catch(() => {});
            if (failure !== "size")
              await responder.replaceResponse(
                "Attached and saved: ../private-fixture Bearer fixture",
              );
          } else {
            expect((await attempt).output).toEqual([
              { type: "text", text: "Attached file: cleaned.csv" },
            ]);
          }
          return { stopReason: "stop" };
        },
      }),
    },
    (install) => {
      connectLive = (native) => {
        const source = { ...native, evidence: snapshots.nativeIngress(native.evidence) };
        const identity = createIdentity({
          evidence: source.evidence,
          hostRecords: journal.facts,
          clock: Date.now,
        });
        return install({
          ...identity,
          source,
          journal,
          queue: (commit) => {
            commits.push(commit());
          },
        });
      };
    },
    (install) => {
      connectPublic = (source) =>
        install(
          snapshots.nativeIngress(source.lookup),
          journal.claimPublic,
          snapshots.officeRecords,
          journal.publicFailure,
        );
    },
  );
  onTestFinished(async () => {
    await runtime.shutdown();
    journal.close();
  });
  return {
    runtime,
    snapshots,
    journal,
    connectPublic,
    connectLive,
    drain: () => Promise.all(commits),
  };
}

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type MutableModels,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { onTestFinished, test } from "vitest";
import { MikanModels } from "../harness/models.js";
import { connectOfficeRecords } from "../office/scope.js";
import { createConversationRuntime } from "../runtime/conversation-runtime.js";
import { createRegistrationSource, noticeTransportRegistry } from "../runtime/registered-notice.js";
import { startTurnJournal } from "../runtime/turn-journal.js";
import type { ConnectNotices } from "../runtime/types.js";
import { localRunnerFactory } from "./local-execution.js";
import { runtimeServices } from "./runtime-services.js";
import { createWorkspace } from "./workspace-fixture.js";

for (const end of ["empty", "answer", "handled"]) {
  test(`a scheduled notice never promotes tool progress to a reply: ${end}`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "notice-progress-"));
    const stateDir = join(dir, "state");
    mkdirSync(stateDir);
    writeFileSync(
      join(stateDir, "settings.json"),
      JSON.stringify({
        llm: { provider: "faux", model: "faux-1", thinkingLevel: "off" },
      }),
    );
    const workspace = createWorkspace({ root: join(dir, "workspace"), stateDir });
    const address = { platform: "slack" as const, conversationId: "C1" };
    workspace.office(address).ensure();
    const models = MikanModels.create({ modelsJsonPath: join(dir, "models.json") });
    const faux = fauxProvider();
    (models.models as MutableModels).setProvider(faux.provider);
    const journal = startTurnJournal(join(dir, "journal.sqlite"), connectOfficeRecords);
    const registry = noticeTransportRegistry(journal, connectOfficeRecords, () => false);
    const queue: (() => Promise<void>)[] = [];
    const replies: string[] = [];
    registry.install("slack", (inspect) => (handle) => {
      if (!inspect(handle)) return;
      return {
        kind: "shared",
        offer(commit) {
          queue.push(commit);
          return "accepted";
        },
        async reply(text) {
          replies.push(text);
        },
      };
    });
    let connect!: ConnectNotices;
    let executions = 0;
    const runtime = createConversationRuntime({
      ...runtimeServices(stateDir),
      models,
      notices: {
        connect: registry.connect,
        install: (fn) => {
          connect = fn;
        },
      },
      runnerFactory: localRunnerFactory(workspace, models, [
        () => ({
          tools: [
            {
              name: "report",
              label: "report",
              description: "Check report",
              parameters: Type.Object({ label: Type.String() }),
              async execute() {
                executions++;
                return {
                  content: [{ type: "text" as const, text: "Checked" }],
                  details: undefined,
                };
              },
            },
          ],
          finalResponseTools: end === "handled" ? ["report"] : [],
          bindRun() {},
        }),
      ]),
    });
    onTestFinished(async () => {
      await runtime.shutdown();
      journal.close();
      rmSync(dir, { recursive: true, force: true });
    });
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("report", { label: "Check report" }), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage(end === "empty" ? "" : "Published result"),
    ]);
    await registry.ready("slack", connect);
    const deliver = createRegistrationSource(connect)({
      address,
      sessionKey: "C1",
      kind: "scheduled",
      occurrence: "event:alarm",
      fireId: "one",
      thread: undefined,
    });
    assert.equal(await deliver({ kind: "scheduled", text: "report" }), "accepted");
    assert.equal(queue.length, 1);
    await queue[0]!();
    assert.equal(executions, 1);
    assert.equal(faux.state.callCount, 2);
    if (end === "answer") {
      assert.equal(replies.length, 1);
      assert.match(replies[0]!, /Published result/);
    } else assert.deepEqual(replies, []);
  });
}

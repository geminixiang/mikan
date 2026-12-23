import { createEventTool } from "../harness/tools/event.js";
import { OfficeEventStore } from "../events/index.js";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { createRunner } from "../harness/runner.js";
import type { CreateRunnerOptions, RunnerExecutionContext } from "../harness/types.js";
import type { Office, Workspace } from "../office/types.js";
import type { RunnerFactory } from "../runtime/types.js";
import { createMountedRuntimePathContext } from "../sandbox/utils.js";

export function localExecution(office: Office, personalWorkspace?: string): RunnerExecutionContext {
  const workspace = office.workspace;
  const pathContext = createMountedRuntimePathContext(workspace.root, workspace.root);
  let env: NodeExecutionEnv | undefined;
  return {
    env: () => env,
    resolveForRun: async () => {
      env = new NodeExecutionEnv({ cwd: personalWorkspace ?? office.dir });
      return {
        pathContext,
        projection: {
          personalWorkspace,
          readableConversationIds: [office.address.conversationId],
          promptSources: { globalKnowledgeReadOnly: true },
        },
        selectedCredentials: [],
      };
    },
    endRun: () => {},
  };
}

export function localRunnerFactory(
  workspace: Workspace,
  models: CreateRunnerOptions["models"],
  platformToolPackFactories?: CreateRunnerOptions["platformToolPackFactories"],
): RunnerFactory {
  return ({ address, ...input }) =>
    createRunner({
      ...input,
      office: workspace.office(address),
      models,
      platformToolPackFactories,
      eventTool: createEventTool(new OfficeEventStore(workspace.office(address).eventFiles())),
      execution: localExecution(workspace.office(address)),
    });
}

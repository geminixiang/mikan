import { createEventTool } from "../harness/tools/event.js";
import { OfficeEventStore } from "../events/index.js";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { createRunner } from "../harness/runner.js";
import type { CreateRunnerOptions, RunnerExecutionContext } from "../harness/types.js";
import type { Office, Workspace } from "../office/types.js";
import type { RunnerFactory } from "../runtime/types.js";

export function localExecution(office: Office): RunnerExecutionContext {
  const workspace = office.workspace;
  const pathContext = { runtimeWorkspaceRoot: office.dir, runtimeSharedRoot: workspace.root };
  let env: NodeExecutionEnv | undefined;
  return {
    env: () => env,
    resolveForRun: async () => {
      env = new NodeExecutionEnv({ cwd: office.dir });
      return {
        pathContext,
        projection: {
          readableConversationIds: [office.address.conversationId],
          promptSources: {},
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
  pendingSchedule?: ConstructorParameters<typeof OfficeEventStore>[2],
): RunnerFactory {
  return ({ address, ...input }) =>
    createRunner({
      ...input,
      office: workspace.office(address),
      models,
      platformToolPackFactories,
      eventTool: createEventTool(
        new OfficeEventStore(workspace.office(address).eventFiles(), undefined, pendingSchedule),
      ),
      execution: localExecution(workspace.office(address)),
    });
}

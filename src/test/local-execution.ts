import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { createRunner } from "../harness/runner.js";
import type { RunnerExecutionContext } from "../harness/types.js";
import type { Workspace } from "../office/types.js";
import type { RunnerFactory } from "../runtime/types.js";
import { createMountedRuntimePathContext } from "../sandbox/utils.js";

export function localExecution(workspace: Workspace): RunnerExecutionContext {
  const pathContext = createMountedRuntimePathContext(workspace.root, workspace.root);
  let env: NodeExecutionEnv | undefined;
  return {
    env: () => env,
    jobEnv: () => env,
    resolveForRun: async (context) => {
      const office = workspace.office(context.address);
      env = new NodeExecutionEnv({ cwd: office.dir });
      return {
        pathContext,
        projection: {
          readableConversationIds: [office.address.conversationId],
          promptSources: { globalKnowledgeReadOnly: true },
        },
        selectedCredentials: [],
      };
    },
    endRun: () => {},
  };
}

export const localRunnerFactory: RunnerFactory = (options) =>
  createRunner({ ...options, execution: localExecution(options.office.workspace) });

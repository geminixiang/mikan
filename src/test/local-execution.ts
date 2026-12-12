import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { createRunner } from "../harness/runner.js";
import type { CreateRunnerOptions, RunnerExecutionContext } from "../harness/types.js";
import { resolveWorkspaceProjection } from "../office/projection.js";
import type { Workspace } from "../office/types.js";
import type { RunnerFactory } from "../runtime/types.js";
import { createMountedRuntimePathContext } from "../sandbox/utils.js";

export function localExecution(workspace: Workspace): RunnerExecutionContext {
  const pathContext = createMountedRuntimePathContext(workspace.root, workspace.root);
  let env: NodeExecutionEnv | undefined;
  return {
    env: () => env,
    resolveForRun: async (context) => {
      const office = workspace.office(context.address);
      env = new NodeExecutionEnv({ cwd: office.dir });
      return {
        pathContext,
        projection: resolveWorkspaceProjection(office),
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
      execution: localExecution(workspace),
    });
}

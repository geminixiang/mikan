import type { WorkspaceProjection } from "./types.js";

import type { pinWorkspaceMounts } from "./mount-plan.js";
const projections = new WeakMap<
  WorkspaceProjection,
  ReturnType<typeof pinWorkspaceMounts>["materialize"]
>();
export function materializeWorkspace(projection: WorkspaceProjection) {
  const materialize = projections.get(projection);
  if (arguments.length !== 1 || !materialize) throw new Error("Unregistered workspace projection");
  return materialize();
}
export function registerWorkspaceProjection(
  handle: WorkspaceProjection,
  open: ReturnType<typeof pinWorkspaceMounts>["materialize"],
) {
  if (projections.has(handle)) throw new Error("Projection already registered");
  projections.set(handle, open);
  return () => projections.delete(handle);
}

import { isInstanceId } from "./oci.js";
import { SandboxBridges } from "./bridges.js";
import type { materializeWorkspace } from "../office/projection.js";
import type { ProvisionOptions } from "./types.js";
export const engineEgressFormat =
  "{{.Id}}\t{{.State.Running}}\t{{.State.StartedAt}}\t{{range $name,$net := .NetworkSettings.Networks}}{{$name}}={{$net.NetworkID}}/{{$net.EndpointID}};{{end}}";
export function checkProjection(
  key: string,
  options: ProvisionOptions,
  plan: ReturnType<typeof materializeWorkspace>,
) {
  const mounts = options.mounts ?? [];
  if (
    plan.address.conversationId !== options.conversationId ||
    plan.key !== key ||
    mounts.length !== plan.mounts.length ||
    plan.mounts.some(
      (m, i) =>
        m.source !== mounts[i]?.source ||
        m.target !== mounts[i]?.target ||
        !!m.readOnly !== !!mounts[i]?.readOnly,
    )
  )
    throw new Error("Foreign computer projection");
}
export function checkStamp(key: string, id: string, stamp: string) {
  const [instance, running, started, endpoint, extra] = stamp.split("\t");
  const prefix = SandboxBridges.networkName(key) + "=";
  if (
    !isInstanceId(id) ||
    instance !== id ||
    running !== "true" ||
    !Date.parse(started ?? "") ||
    extra !== undefined ||
    !endpoint?.startsWith(prefix) ||
    !/^[a-f0-9]{64}\/[a-f0-9]{64};$/.test(endpoint.slice(prefix.length))
  )
    throw new Error("Unverified egress computer");
}

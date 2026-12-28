import type { ContainerMount, ResourceLimits } from "./types.js";

export const managedKey = "mikan.managed";
export const imageKey = "mikan.sandbox";
export const keyLabel = "mikan.vault-id";
export const workspaceLabel = "mikan.workspace";
const managedFlag = "true";
const imageMode = "image";
const managed = [`${managedKey}=${managedFlag}`, `${imageKey}=${imageMode}`];
export const ownershipFields = Object.freeze(
  [managedKey, imageKey, keyLabel, workspaceLabel].map(labelField),
);
export function managedBy(key: string, flag: unknown, mode: unknown, vault: unknown) {
  return flag === managedFlag && mode === imageMode && vault === key;
}

export function managedLabels(key: string, owner: string) {
  return [...managed, `${keyLabel}=${key}`, `${workspaceLabel}=${owner}`];
}

export function labelArgs(labels: readonly string[]) {
  return labels.flatMap((label) => ["--label", label]);
}

export function labelFilters(labels: readonly string[]) {
  return labels.flatMap((label) => ["--filter", `label=${label}`]);
}

export function managedFilters(owner: string) {
  return labelFilters([...managed, `${workspaceLabel}=${owner}`]);
}

export function nameFilter(name: string) {
  return ["--filter", `name=^${name}$`];
}

export function labelField(key: string) {
  return `{{index .Config.Labels "${key}"}}`;
}

export function inspectFields(instance: string, ...fields: string[]) {
  return ["inspect", "-f", fields.join("\t"), instance];
}

export function isInstanceId(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

export function bindSpec(mount: ContainerMount) {
  return `${mount.source}:${mount.target}${mount.readOnly ? ":ro" : ""}`;
}

export function mountArgs(mounts: readonly ContainerMount[]) {
  return mounts.flatMap((mount) => ["-v", bindSpec(mount)]);
}

const CPU_PERIOD_MICROSECONDS = 100_000;

function cpuQuotaArgs(cpus: string): string[] {
  const quota = Math.round(Number(cpus) * CPU_PERIOD_MICROSECONDS);
  if (!Number.isFinite(quota) || quota <= 0) throw new Error(`Invalid CPU limit: ${cpus}`);
  return ["--cpu-period", String(CPU_PERIOD_MICROSECONDS), "--cpu-quota", String(quota)];
}

export function resourceLimitArgs(limits: ResourceLimits | undefined): string[] {
  const args: string[] = [];
  if (limits?.cpus) args.push(...cpuQuotaArgs(limits.cpus));
  if (limits?.memory) {
    args.push("--memory", limits.memory);
    args.push("--memory-swap", limits.memory);
  }
  return args;
}

const isolationArgs = [
  "--cap-drop",
  "ALL",
  "--security-opt",
  "no-new-privileges",
  "--pids-limit",
  "1024",
] as const;
export function isolation(limits?: ResourceLimits) {
  return [...isolationArgs, ...resourceLimitArgs(limits)];
}

export function isolatedRun(name: string, network: string, flags: readonly string[] = []) {
  return ["run", ...flags, "-d", "--name", name, "--network", network, ...isolationArgs];
}

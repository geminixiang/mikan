import { forwardComputerGithub } from "./connector-binding/transport.js";
type Forward = Parameters<typeof forwardComputerGithub>[0];
export interface ComputerAdmission {
  person: { platform: string; installation: string; user: string };
  office: string;
  verify(): Promise<boolean>;
}
interface BindingOptions {
  deployment: Forward["deployment"];
  admission?: (projection: object) => ComputerAdmission | undefined;
  read(
    admission: ComputerAdmission,
  ): { version: string; scope: string; connection: Forward["connection"] } | undefined;
  verifyConnection(connection: Forward["connection"]): Promise<boolean>;
  track(scope: string, lease: { revoke(): Promise<void> }): () => void;
}
function grantLifetime(options: BindingOptions, scope: string, version: string) {
  const controller = new AbortController();
  const pending = new Set<() => Promise<void>>();
  async function revoke() {
    controller.abort();
    await Promise.all([...pending].map((remove) => remove()));
    untrack();
  }
  const untrack = options.track(scope, { revoke });
  return {
    version,
    signal: controller.signal,
    revoke,
    track(remove: () => Promise<void>) {
      pending.add(remove);
      return () => pending.delete(remove);
    },
  };
}
function computer(options: BindingOptions, admission: ComputerAdmission) {
  const life = new AbortController();
  const signal = AbortSignal.any([life.signal, options.deployment.fence]);
  let generation: ReturnType<typeof grantLifetime> | undefined;
  const current = () => !signal.aborted;
  return {
    person: admission.person,
    refresh(next: ComputerAdmission) {
      admission = next;
    },
    close() {
      life.abort();
      return generation?.revoke();
    },
    owner: {
      signal,
      current,
      gitSupported: options.deployment.githubSmartHttp,
      async grant() {
        if (!current() || !(await admission.verify())) {
          life.abort();
          await generation?.revoke();
          return;
        }
        const binding = options.read(admission);
        if (!binding) {
          await generation?.revoke();
          return;
        }
        if (generation?.version !== binding.version) {
          const old = generation;
          generation = grantLifetime(options, binding.scope, binding.version);
          if (old) await old.revoke();
        }
        const mine = generation;
        const grantSignal = mine.signal;
        const valid = () =>
          current() && !grantSignal.aborted && options.read(admission)?.version === binding.version;
        const send = (route: Forward["route"]) => (request: Forward["request"]) =>
          forwardComputerGithub({
            route,
            request: {
              ...request,
              signal: AbortSignal.any([request.signal, grantSignal, signal]),
              trackRevoke(remove) {
                const drop = mine.track(remove),
                  detach = request.trackRevoke?.(remove);
                return () => {
                  drop();
                  detach?.();
                };
              },
            },
            deployment: options.deployment,
            connection: binding.connection,
            current: valid,
            verify: async () =>
              (await admission.verify()) && (await options.verifyConnection(binding.connection)),
          });
        return {
          signal: grantSignal,
          current: valid,
          api: send("api"),
          git: options.deployment.githubSmartHttp ? send("git") : undefined,
        };
      },
    },
  };
}
export function githubComputerBindings(options: BindingOptions) {
  const offices = new Map<string, ReturnType<typeof computer>>();
  return {
    ownerFor(projection: object) {
      const admission = options.admission?.(projection);
      if (!admission || options.deployment.fence.aborted) return;
      const { person, office } = admission;
      const key = JSON.stringify([person.platform, office]);
      let bound = offices.get(key);
      if (
        !bound ||
        bound.owner.signal.aborted ||
        bound.person.user !== person.user ||
        bound.person.installation !== person.installation
      ) {
        void bound?.close()?.catch(() => undefined);
        bound = computer(options, admission);
        offices.set(key, bound);
      } else bound.refresh(admission);
      return bound.owner;
    },
    async close() {
      await Promise.all([...offices.values()].map((entry) => entry.close()));
      offices.clear();
    },
  };
}

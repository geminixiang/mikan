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
  track(scope: string, lease: { revoke(waitForSiblings?: true): Promise<void> }): () => void;
}
function grantLifetime(options: BindingOptions, scope: string, version: string) {
  const controller = new AbortController();
  const pending = new Set<() => Promise<void>>();
  async function revoke(waitForSiblings?: true) {
    controller.abort();
    const removals = [...pending].map((remove) => remove());
    if (waitForSiblings) {
      const results = await Promise.allSettled(removals);
      for (const result of results) if (result.status === "rejected") throw result.reason;
    } else {
      await Promise.all(removals);
    }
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
function computer(
  options: BindingOptions,
  admission: ComputerAdmission,
  isStopping: () => boolean,
) {
  const life = new AbortController();
  const signal = life.signal;
  let generation: ReturnType<typeof grantLifetime> | undefined;
  const current = () => !signal.aborted;
  return {
    person: admission.person,
    refresh(next: ComputerAdmission) {
      admission = next;
    },
    stop: () => life.abort(),
    retire(waitForSiblings?: true) {
      life.abort();
      return generation?.revoke(waitForSiblings);
    },
    owner: {
      signal,
      current,
      gitSupported: options.deployment.githubSmartHttp,
      linked: () => current() && !isStopping() && options.read(admission) !== undefined,
      generation: () => options.read(admission)?.version,
      async grant() {
        if (isStopping()) return;
        const verified = current() && (await admission.verify());
        if (isStopping()) return;
        if (!verified) {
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
  let stopped = false;
  let closing: Promise<void> | undefined;
  function stop() {
    stopped = true;
    for (const entry of offices.values()) entry.stop();
    offices.clear();
  }
  return {
    ownerFor(projection: object) {
      if (stopped) return;
      const admission = options.admission?.(projection);
      if (!admission) return;
      const { person, office } = admission;
      const key = JSON.stringify([person.platform, office]);
      let bound = offices.get(key);
      if (
        !bound ||
        bound.owner.signal.aborted ||
        bound.person.user !== person.user ||
        bound.person.installation !== person.installation
      ) {
        void bound?.retire()?.catch(() => undefined);
        bound = computer(options, admission, () => stopped);
        offices.set(key, bound);
      } else bound.refresh(admission);
      return bound.owner;
    },
    stop,
    close() {
      if (closing) return closing;
      const entries = [...offices.values()];
      closing = Promise.resolve().then(async () => {
        const results = await Promise.allSettled(entries.map(async (entry) => entry.retire(true)));
        for (const result of results) if (result.status === "rejected") throw result.reason;
      });
      stop();
      return closing;
    },
  };
}

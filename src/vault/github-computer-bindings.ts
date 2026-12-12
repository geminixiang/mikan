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
function computer(options: BindingOptions, admission: ComputerAdmission) {
  const life = new AbortController();
  const signal = AbortSignal.any([life.signal, options.deployment.fence]);
  let version: string | undefined;
  let generation: AbortController | undefined;
  let untrack: (() => void) | undefined;
  const current = () => !signal.aborted;
  function clear() {
    generation?.abort();
    generation = undefined;
    version = undefined;
    untrack?.();
    untrack = undefined;
  }
  return {
    person: admission.person,
    refresh(next: ComputerAdmission) {
      admission = next;
    },
    close() {
      life.abort();
      clear();
    },
    owner: {
      signal,
      current,
      gitSupported: options.deployment.githubSmartHttp,
      async grant() {
        if (!current() || !(await admission.verify())) {
          life.abort();
          clear();
          return;
        }
        const binding = options.read(admission);
        if (!binding) {
          clear();
          return;
        }
        if (version !== binding.version) {
          clear();
          version = binding.version;
          generation = new AbortController();
          const mine = generation;
          untrack = options.track(binding.scope, {
            async revoke() {
              if (generation === mine) clear();
            },
          });
        }
        const grantSignal = generation!.signal;
        const valid = () =>
          current() && !grantSignal.aborted && options.read(admission)?.version === binding.version;
        const send = (route: Forward["route"]) => (request: Forward["request"]) =>
          forwardComputerGithub({
            route,
            request,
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
        bound?.close();
        bound = computer(options, admission);
        offices.set(key, bound);
      } else bound.refresh(admission);
      return bound.owner;
    },
    close() {
      for (const entry of offices.values()) entry.close();
      offices.clear();
    },
  };
}

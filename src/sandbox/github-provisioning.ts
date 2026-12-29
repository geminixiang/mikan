import { isInstanceId } from "./oci.js";
import { SandboxBridges } from "./bridges.js";
import { materializeWorkspace } from "../office/projection.js";
import { openGithubComputer, type GithubPrincipal } from "./github-computer.js";
import { githubGuestAccount, githubGuestEnv, githubGuestInstall } from "./github-guest.js";
import { isRecord } from "../unknown-values.js";
import type { ProvisionOptions, GithubEgressInstallation } from "./types.js";
type GithubComputerOwner = NonNullable<ReturnType<GithubEgressInstallation["ownerFor"]>>;
interface Registration {
  owner: GithubComputerOwner;
  stamp: string;
  generation: string | undefined;
  computer: ReturnType<typeof openGithubComputer>;
  path: string;
  account?: Promise<ReturnType<typeof githubGuestAccount>>;
}
export function githubPullTitle(status: number, body: Buffer, repository: string) {
  try {
    const pull: unknown = JSON.parse(body.toString());
    if (status !== 200 || !isRecord(pull) || !isRecord(pull.base) || !isRecord(pull.base.repo))
      return undefined;
    const named = String(pull.base.repo.full_name).toLowerCase() === repository.toLowerCase();
    return named && typeof pull.title === "string" ? pull.title : undefined;
  } catch {
    return undefined;
  }
}
export const engineEgressFormat =
  "{{.Id}}\t{{.State.Running}}\t{{.State.StartedAt}}\t{{range $name,$net := .NetworkSettings.Networks}}{{$name}}={{$net.NetworkID}}/{{$net.EndpointID}};{{end}}";
export class GithubComputerProvisioning {
  private readonly registrations = new Map<string, Registration>();
  constructor(
    private installation: GithubEgressInstallation,
    private inspect: (key: string) => Promise<string>,
    private run: (args: string[]) => Promise<{ stdout: string }>,
  ) {}
  owner(key: string, options: ProvisionOptions) {
    if (!options.projection) return;
    const plan = materializeWorkspace(options.projection);
    if (plan.kind !== "direct") return;
    const owner = this.installation.ownerFor(options.projection);
    if (!owner || owner.gitSupported === false || !owner.linked()) return;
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
    return owner.current() && !owner.signal.aborted ? owner : undefined;
  }
  async ensure(key: string, id: string, owner: GithubComputerOwner | undefined) {
    const prior = this.registrations.get(key);
    if (
      prior &&
      prior.owner === owner &&
      prior.generation === owner.generation?.() &&
      !prior.computer.needsReattachment &&
      (await this.inspect(key)) === prior.stamp
    )
      return;
    await this.retire(key);
    if (owner) await this.attach(key, id, owner);
  }
  private linked(key: string) {
    const entry = this.registrations.get(key);
    if (!entry || entry.computer.signal.aborted || entry.computer.grantRevoked()) return undefined;
    if (!entry.owner.current() || !entry.owner.linked()) return undefined;
    return entry.generation === entry.owner.generation?.() ? entry : undefined;
  }
  private read({ computer }: Registration, path: string, current?: () => boolean) {
    return computer.dispatch(
      {
        connect: "api.github.com:443",
        sni: "api.github.com",
        authority: "api.github.com",
        method: "GET",
        path,
        body: Buffer.alloc(0),
      },
      current,
    );
  }
  async pullTitle(key: string, repository: string, number: string, person: GithubPrincipal) {
    const entry = this.linked(key);
    if (!entry?.generation) return;
    const current = () => entry.owner.matches?.(person) === true && this.linked(key) === entry;
    if (!current()) return;
    const reply = await this.read(entry, `/repos/${repository}/pulls/${number}`, current);
    if (!current()) return;
    return githubPullTitle(reply.status, reply.body, repository);
  }
  bindGuestEnv(key: string) {
    const initial = this.registrations.get(key);
    return async () => {
      if (!initial && !this.registrations.has(key)) return undefined;
      const entry = this.linked(key);
      if (
        !initial ||
        !entry ||
        initial.owner !== entry.owner ||
        initial.generation !== entry.generation ||
        initial.computer.grantRevoked()
      )
        throw new Error("GitHub account changed before command execution");
      entry.account ??= this.read(entry, "/user").then((reply) =>
        githubGuestAccount(reply.status, reply.body),
      );
      const account = await entry.account.catch(() => undefined);
      if (!account) entry.account = undefined;
      if (this.linked(key) !== entry)
        throw new Error("GitHub account changed before command execution");
      return githubGuestEnv(entry.path, account);
    };
  }
  async retire(key: string) {
    await this.registrations.get(key)?.computer.retire();
    this.registrations.delete(key);
  }
  async reset() {
    await Promise.all([...this.registrations.keys()].map((key) => this.retire(key)));
  }
  async attach(key: string, id: string, owner: GithubComputerOwner) {
    const generation = owner.generation?.();
    const stamp = await this.inspect(key);
    const [instance, running, started, endpoint, extra] = stamp.split("\t");
    const prefix = SandboxBridges.networkName(key) + "=";
    if (
      !isInstanceId(id) ||
      instance !== id ||
      running !== "true" ||
      !Date.parse(started ?? "") ||
      extra !== undefined ||
      !endpoint?.startsWith(prefix) ||
      !/^[a-f0-9]{64}\/[a-f0-9]{64};$/.test(endpoint.slice(prefix.length)) ||
      !owner.current() ||
      owner.signal.aborted
    )
      throw new Error("Unverified egress computer");
    const computer = openGithubComputer({
      instance: stamp,
      observe: () => this.inspect(key),
      owner,
    });
    try {
      const { stdout } = await this.run(githubGuestInstall(id, this.installation.cert));
      this.registrations.set(key, { computer, owner, generation, stamp, path: stdout });
      await this.installation.listen(id, computer);
      if (computer.signal.aborted || !owner.current() || (await this.inspect(key)) !== stamp)
        throw new Error("Computer replaced during attachment");
    } catch (error) {
      await computer.retire();
      this.registrations.delete(key);
      throw error;
    }
  }
}

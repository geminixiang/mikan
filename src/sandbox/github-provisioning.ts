import { basename } from "node:path/posix";
import { materializeWorkspace } from "../office/projection.js";
import { openGithubComputer } from "./github-computer.js";
import type { ProvisionOptions, GithubEgressInstallation } from "./types.js";
type GithubComputerOwner = NonNullable<ReturnType<GithubEgressInstallation["ownerFor"]>>;
interface Registration {
  owner: GithubComputerOwner;
  stamp: string;
  computer: ReturnType<typeof openGithubComputer>;
}
export const engineEgressFormat =
  "{{.Id}}\t{{.State.Running}}\t{{.State.StartedAt}}\t{{range $name,$net := .NetworkSettings.Networks}}{{$name}}={{$net.NetworkID}}/{{$net.EndpointID}};{{end}}";
export class GithubComputerProvisioning {
  private readonly registrations = new Map<string, Registration>();
  constructor(
    private installation: GithubEgressInstallation,
    private inspect: (key: string) => Promise<string>,
  ) {}
  owner(key: string, options: ProvisionOptions) {
    if (!options.projection) return;
    const plan = materializeWorkspace(options.projection);
    if (plan.kind !== "direct" || plan.readableConversationIds.length !== 1) return;
    const owner = this.installation.ownerFor(options.projection);
    if (!owner) return;
    const mounts = options.mounts ?? [];
    if (
      plan.address.conversationId !== options.conversationId ||
      basename(plan.mounts[0]!.target) !== key ||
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
  async changed(key: string, owner: GithubComputerOwner | undefined) {
    const prior = this.registrations.get(key);
    if (!prior) return !!owner;
    return (
      prior.owner !== owner ||
      prior.computer.needsReattachment ||
      (await this.inspect(key)) !== prior.stamp
    );
  }
  async retire(key: string) {
    await this.registrations.get(key)?.computer.retire();
    this.registrations.delete(key);
  }
  async reset() {
    await Promise.all([...this.registrations.keys()].map((key) => this.retire(key)));
  }
  async attach(key: string, id: string, owner: GithubComputerOwner) {
    const stamp = await this.inspect(key);
    const [instance, running, started, endpoint] = stamp.split("\t");
    const [network, attachment] = endpoint?.split("=") ?? [];
    if (
      !/^[a-f0-9]{64}$/.test(id) ||
      instance !== id ||
      running !== "true" ||
      !Date.parse(started ?? "") ||
      network !== `mikan-sandbox-net-${key}` ||
      !/^[a-f0-9]{64}\/[a-f0-9]{64};$/.test(attachment ?? "") ||
      !owner.current() ||
      owner.signal.aborted
    )
      throw new Error("Unverified egress computer");
    const generation = new AbortController();
    const computer = openGithubComputer({
      instance: stamp,
      observe: () => this.inspect(key),
      generation: generation.signal,
      owner,
    });
    this.registrations.set(key, { computer, owner, stamp });
    try {
      await this.installation.listen(id, computer);
      if (computer.signal.aborted || !owner.current() || (await this.inspect(key)) !== stamp)
        throw new Error("Computer replaced during attachment");
    } catch (error) {
      await this.retire(key);
      throw error;
    }
  }
}

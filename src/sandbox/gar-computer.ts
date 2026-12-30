import { randomUUID } from "node:crypto";
import { materializeWorkspace } from "../office/projection.js";
import { checkProjection, checkStamp } from "./computer-egress.js";
import { listenRelay } from "./computer-relay.js";
import { garRelay } from "./install-relay.js";
import { selfSigned } from "./relay-leaf.js";
import type { ProvisionOptions } from "./types.js";

import type { GarOwner, GarGrant } from "../vault/types.js";
export type GarOwnerFor = (
  projection: NonNullable<ProvisionOptions["projection"]>,
) => GarOwner | undefined;
interface Binding {
  grant: GarGrant;
  roots: Set<string>;
  hosts: Set<string>;
}
interface Attachment {
  stamp: string;
  life: AbortController;
  binding?: Binding;
}
const trust = {
  NODE_EXTRA_CA_CERTS: "/etc/mikan/gar.crt",
  SSL_CERT_FILE: "/etc/mikan/gar-bundle.crt",
};
const marker = " # mikan-gar";
const guestHosts = `const fs=require('node:fs');
function updateHosts(token,records=''){
 const file='/etc/hosts',before=fs.readFileSync(file,'utf8');
 const managed=/^127\\.0\\.0\\.1 [a-z][a-z0-9-]{0,39}-(?:npm|python)\\.pkg\\.dev${marker}(?: ([a-f0-9-]+))?\\n/gm;
 const after=records+before.replace(managed,(line,id)=>!token||token===id?'':line);
 if(before!==after)fs.writeFileSync(file,after);
}`;
function guestSetup(hosts: string[], cert: Buffer) {
  const token = randomUUID();
  const records = hosts.map((h) => `127.0.0.1 ${h}${marker} ${token}\n`).join("");
  return `${guestHosts}
const leaf=${JSON.stringify(cert.toString())};
fs.mkdirSync('/etc/mikan',{recursive:true});
function publish(name,body){const tmp=name+'.${token}';fs.writeFileSync(tmp,body,{flag:'wx'});fs.renameSync(tmp,name)}
publish('${trust.NODE_EXTRA_CA_CERTS}',leaf);
publish('${trust.SSL_CERT_FILE}',fs.readFileSync('/etc/ssl/certs/ca-certificates.crt','utf8')+leaf);
for(const name of ['SIGTERM','SIGHUP','SIGINT'])process.once(name,()=>process.exit(0));
process.once('exit',()=>updateHosts('${token}'));
updateHosts(null,${JSON.stringify(records)});`;
}
const root =
  /^https:\/\/([a-z][a-z0-9-]{0,39}-(?:npm|python)\.pkg\.dev)\/[a-z][a-z0-9-]{4,28}[a-z0-9]\/[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
function hostname(repository: string) {
  const host = root.exec(repository)?.[1];
  if (!host) throw Error("Invalid GAR root");
  return host;
}
export class GarComputerProvisioning {
  private readonly attached = new Map<string, Attachment>();
  private readonly cleaned = new Map<string, string>();
  constructor(
    private ownerFor: GarOwnerFor,
    private inspect: (key: string) => Promise<string>,
    private engine: () => string,
    private run: (args: string[]) => Promise<unknown>,
  ) {}
  guestEnv(key: string) {
    const entry = this.attached.get(key);
    const grant = entry?.binding?.grant;
    return grant && !entry.life.signal.aborted && !grant.signal.aborted && grant.current()
      ? trust
      : undefined;
  }
  retire(key: string) {
    this.attached.get(key)?.life.abort();
    this.attached.delete(key);
    this.cleaned.delete(key);
  }
  reset() {
    this.cleaned.clear();
    for (const key of this.attached.keys()) this.retire(key);
  }
  private projection(key: string, options: ProvisionOptions) {
    if (!options.projection) return;
    const plan = materializeWorkspace(options.projection);
    if (plan.address.platform !== "slack" || plan.kind !== "direct") return;
    checkProjection(key, options, plan);
    return options.projection;
  }
  private async detach(key: string, id: string, stamp: string, clean: boolean) {
    this.retire(key);
    if (!clean)
      await this.run(["exec", id, "/usr/local/bin/node", "-e", `${guestHosts}\nupdateHosts();`]);
    this.cleaned.set(key, stamp);
  }
  private replace(key: string, stamp: string): Attachment {
    this.retire(key);
    const entry = { stamp, life: new AbortController() };
    this.attached.set(key, entry);
    return entry;
  }
  async ensure(key: string, id: string, options: ProvisionOptions, created = false) {
    try {
      const projection = this.projection(key, options);
      if (!projection) return this.retire(key);
      const stamp = await this.inspect(key);
      checkStamp(key, id, stamp);
      const clean = created || this.cleaned.get(key) === stamp;
      const owner = this.ownerFor(projection);
      if (!owner) return this.detach(key, id, stamp, clean);
      let entry = this.attached.get(key);
      if (entry?.stamp !== stamp || !this.guestEnv(key)) entry = this.replace(key, stamp);
      const grant = await owner.open(entry.life.signal);
      entry.life.signal.throwIfAborted();
      if (!grant?.roots.length || grant.signal.aborted || !grant.current())
        return this.detach(key, id, stamp, clean);
      const roots = new Set(grant.roots);
      const hosts = new Set(grant.roots.map(hostname));
      const prior = entry.binding;
      if (
        prior &&
        prior.grant.signal === grant.signal &&
        prior.hosts.size === hosts.size &&
        [...hosts].every((host) => prior.hosts.has(host))
      ) {
        if ((await this.inspect(key)) !== stamp) throw Error("Computer replaced during refresh");
        prior.grant = grant;
        prior.roots = roots;
        return;
      }
      if (prior) entry = this.replace(key, stamp);
      const binding = { roots, grant, hosts };
      await this.attach(key, id, entry, binding);
      entry.binding = binding;
    } catch (error) {
      this.retire(key);
      throw error;
    }
  }
  private async attach(key: string, id: string, { life, stamp }: Attachment, binding: Binding) {
    const close = () => life.abort();
    const signal = AbortSignal.any([life.signal, binding.grant.signal]);
    const current = () => !signal.aborted && binding.grant.current();
    const beforeSend = async () => {
      if (current() && (await this.inspect(key).catch(() => undefined)) === stamp && current())
        return true;
      close();
      return false;
    };
    const hosts = [...binding.hosts];
    const end = new Date();
    end.setUTCFullYear(end.getUTCFullYear() + 5);
    const leaf = selfSigned(hosts, "mikan GAR egress", new Date(), end);
    if (!(await beforeSend())) throw Error("Computer replaced before attachment");
    await listenRelay({
      engine: this.engine(),
      instance: id,
      listen: 443,
      signal,
      failed: close,
      guestSetup: guestSetup(hosts, leaf.cert),
      accept: garRelay({
        leaf,
        get roots() {
          return binding.roots;
        },
        signal,
        beforeSend,
        download: (request) => binding.grant.download(request),
      }),
    });
    if (!(await beforeSend())) throw Error("Computer replaced during attachment");
  }
}

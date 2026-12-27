import type { VerifiedInteraction } from "../identity/types.js";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { githubComputerBindings, type ComputerAdmission } from "./github-computer-bindings.js";
import {
  bindOwnerMcp,
  forwardCloudDownload,
  googleCloudService,
  prepareOpenConnector,
} from "./connector-binding/transport.js";
import { Type } from "typebox";
import { Value } from "typebox/value";

const intentSchema = Type.Object(
  {
    nonce: Type.String(),
    ownerScope: Type.String({ pattern: "^p2:[a-f0-9]{64}$" }),
    platform: Type.String(),
    installation: Type.String(),
    user: Type.String(),
    office: Type.String(),
    family: Type.String(),
    service: Type.String(),
    expiresAt: Type.Number(),
  },
  { additionalProperties: false },
);
const bindingFields = [Type.String(), Type.String(), Type.String(), Type.String()] as const;
const connectionSchema = Type.Tuple([...bindingFields]);
const cloudBinding = Type.Tuple([...bindingFields, Type.String()]);
const confirmedSchema = Type.Union([connectionSchema, cloudBinding]);
import { enrollmentPages, enrollmentResponse } from "./enrollment-pages.js";
import { openConnectionIntents } from "./connection-intents.js";
import { enrollmentNotices } from "./enrollment-notices.js";
import type { NoticeDestination } from "./types.js";
import { consentJournal } from "./consent-journal.js";
import { githubContinuations } from "./github-continuations.js";
import { ownerScopes } from "./owner-scopes.js";
import { privateDatabase, withImmediateTransaction } from "./private-database.js";

interface Owner {
  platform: string;
  installation: string;
  user: string;
}
interface Scope {
  person: Owner;
  office: string;
  peer: string;
}
interface Receipt extends Scope {
  githubWork?: string;
  thread: string | null;
  kind: string;
  origin: string;
  occurrence: string;
  family: string;
  command: string;
  confirmation?: string;
}
interface Family {
  label?: string;
  family: string;
  service: string;
}
export interface InstallAdmission {
  person: Owner;
  office: string;
  account: string;
  generation: string;
  allows(segments: readonly string[]): boolean;
  current(): boolean;
  onClose(close: () => Promise<void>): () => void;
}
interface OwnerAdmission {
  person: Owner;
  reconnect?: { office: string; send(service: string, valid: () => boolean): Promise<void> };
  githubPrompt?: {
    work: string;
    office: string;
    thread: string | null;
    occurrence: string;
    send(url: string): Promise<void>;
  };
  current(): boolean;
  onClose(close: () => Promise<void>): void | (() => void);
}
interface Options extends ParametersOfJournal {
  issuerIdentity: string;
  ownerAdmission?(work: object): OwnerAdmission | undefined;
  installAdmission?(holder: object): InstallAdmission | undefined;
  computerAdmission?(projection: object): ComputerAdmission | undefined;
  pageOrigin: string;
  issueLinkToken: () => string;
  journalFiles: Parameters<typeof prepareOpenConnector>[0]["journalFiles"];
  publicJournalFiles?: Parameters<typeof prepareOpenConnector>[0]["journalFiles"];
  signingKey: Uint8Array;
  connectNotices(port: ReturnType<typeof enrollmentNotices>["delivery"]): {
    hasRoute(platform: string, installation: string): boolean;
    retry(): Promise<void>;
    close(): void;
  };
  installReceipt(receive: (handle: object) => Promise<string | undefined>): void;
  readReceipt(actual: object): Receipt | undefined;
  readGitHubDecision?(actual: VerifiedInteraction):
    | {
        installation: string;
        user: string;
        office: string;
        thread: string | null;
        occurrence: string;
        message: string;
        version: string;
        decision: "confirm" | "cancel";
      }
    | undefined;
}
type ParametersOfJournal = Parameters<typeof openConnectionIntents>[0];
function officeKey(scope: Scope | undefined) {
  if (
    !scope?.person ||
    !scope.office ||
    !scope.peer ||
    scope.peer !== scope.person.user ||
    !scope.person.platform ||
    !scope.person.installation
  )
    return;
  return JSON.stringify([
    scope.person.platform,
    scope.person.installation,
    scope.person.user,
    scope.office,
  ]);
}
const issuerInterrupted =
  "Login is not ready. Ask the operator to check OpenConnector before trying /login again. Do not retry a write.";
function grantStore(options: Options) {
  const key = Buffer.from(options.signingKey);
  if (key.length < 32) throw new Error("Missing installation signing key");
  const { db, current } = privateDatabase(options.stateDir, "personal-vault.sqlite");

  const scopes = ownerScopes(db, key, options.issuerIdentity);
  db.exec(
    `CREATE TABLE IF NOT EXISTS commands(receipt TEXT PRIMARY KEY); CREATE TABLE IF NOT EXISTS generations(scope TEXT,family TEXT,version TEXT UNIQUE NOT NULL,PRIMARY KEY(scope,family));CREATE TABLE IF NOT EXISTS families(version TEXT PRIMARY KEY,phase TEXT NOT NULL,body TEXT NOT NULL,marker TEXT NOT NULL);`,
  );
  let closed = false;
  function marker(scope: string, family: string, version: string, phase: string, body: string) {
    return (
      "v2." +
      createHmac("sha256", key)
        .update(
          JSON.stringify([
            "v2",
            options.issuerIdentity,
            options.endpoint,
            scope,
            family,
            version,
            phase,
            body,
          ]),
        )
        .digest("base64url")
    );
  }
  function row(scope: string, family: string, phase: string) {
    if (closed || !current()) return;
    const r = db
      .prepare(
        "SELECT g.version,f.phase,f.body,f.marker FROM generations g JOIN families f ON f.version=g.version WHERE scope=? AND family=? AND phase=?",
      )
      .get(scope, family, phase);
    if (
      typeof r?.marker !== "string" ||
      typeof r.version !== "string" ||
      typeof r.body !== "string"
    )
      return;
    const a = Buffer.from(r.marker),
      b = Buffer.from(marker(scope, family, r.version, phase, r.body));
    if (a.length === b.length && timingSafeEqual(a, b)) return { version: r.version, body: r.body };
    return undefined;
  }
  const github = githubContinuations({
    db,
    marker,
    row,
    clock: options.clock,
    current: () => !closed && current(),
  });
  return {
    github,
    consents: consentJournal(db, marker),
    db,
    scopes,
    row,
    marker,
    notices: enrollmentNotices(
      db,
      () => !closed && current(),
      (version, phase) => {
        const g = db.prepare("SELECT scope,family FROM generations WHERE version=?").get(version);
        return (
          typeof g?.scope === "string" &&
          typeof g.family === "string" &&
          row(g.scope, g.family, phase)?.version === version
        );
      },
      github.approval,
    ),
    current: () => !closed && current(),
    close() {
      closed = true;
      db.close();
      key.fill(0);
    },
  };
}
interface VaultLease {
  kind: "computer" | "owner-mcp" | "download";
  revoke(waitForSiblings?: true): Promise<void>;
}
interface Kernel {
  signal: AbortSignal;
  outbox: ReturnType<Options["connectNotices"]>;
  pages: ReturnType<typeof enrollmentPages>;
  notices: Map<string, { destination: NoticeDestination; expiresAt: number; lastStatus?: string }>;
  options: Options;
  intents: ReturnType<typeof openConnectionIntents>;
  store: ReturnType<typeof grantStore>;
  deployment: Awaited<ReturnType<typeof prepareOpenConnector>>;
  leases: Map<string, Set<VaultLease>>;
}
async function invalidate(leases: Kernel["leases"], scope: string, family: string) {
  await Promise.all([
    invalidateKey(leases, JSON.stringify([scope, family])),
    invalidateKey(leases, JSON.stringify(["owner-mcp", ...JSON.parse(scope).slice(0, 3)])),
  ]);
}
async function invalidateKey(leases: Kernel["leases"], id: string) {
  const set = leases.get(id);
  if (!set) return;
  await Promise.all(
    [...set].map(async (lease) => {
      await lease.revoke();
      set.delete(lease);
    }),
  );
  if (!set.size) leases.delete(id);
}
interface GrantCommit {
  scope: string;
  family: Family;
  version: string;
  expiresAt: number;
  connection: {
    id: string;
    alias: string;
    identity?: string;
    ownerScope: string;
    principal: string;
  };
}
async function requestOwnerConfirmation(
  kernel: Kernel,
  { scope, family, version, expiresAt, connection }: GrantCommit,
) {
  const { db, row, marker } = kernel.store;
  const target = kernel.notices.get(version);
  if (kernel.signal.aborted || !target || row(scope, family.family, "pending")?.version !== version)
    return false;
  if (!kernel.outbox.hasRoute(target.destination.platform, target.destination.installation))
    return false;
  const until = Math.min(expiresAt, target.expiresAt);
  const identity = connection.identity;
  const binding = [connection.id, connection.alias, connection.ownerScope, connection.principal];
  const body = JSON.stringify({
    binding,
    until,
    identity,
    destination: target.destination,
  });
  const label = family.label ?? family.service;
  const login = target.destination.platform === "slack" ? "/pi-login" : "/login";
  const message = identity
    ? `Provider-verified account identifier: ${identity}. Confirm this is your ${label} account. In this DM send ${login} confirm ${family.family} ${version}. If it is not yours, send ${login} forget ${family.family}.`
    : `Account connected (identity not reported) for ${label}. If you completed this login, send ${login} confirm ${family.family} ${version} in this DM. Otherwise send ${login} forget ${family.family}.`;
  const updated = withImmediateTransaction(db, () => {
    const committed = db
      .prepare(
        "UPDATE families SET phase='confirmation',body=?,marker=? WHERE version=? AND phase='pending' AND ? < ?",
      )
      .run(
        body,
        marker(scope, family.family, version, "confirmation", body),
        version,
        kernel.options.clock(),
        Math.min(expiresAt, target.expiresAt),
      );
    if (!committed.changes) {
      db.exec("ROLLBACK");
      return false;
    }
    const interactive = target.destination.githubWork && family.family === "github" && identity;
    kernel.store.notices.enqueue(
      interactive ? `github:${version}` : randomUUID(),
      target.destination,
      interactive ? `${message} Confirming will continue the original request if safe.` : message,
    );
    kernel.store.consents.forget(version);
    return true;
  });
  if (!updated) return false;
  kernel.notices.delete(version);
  await kernel.outbox.retry();
  return !kernel.signal.aborted;
}
async function githubDecision(kernel: Kernel, actual: VerifiedInteraction) {
  const d = kernel.options.readGitHubDecision?.(actual);
  const unavailable =
    "This GitHub confirmation is no longer available. Check the latest message in this DM.";
  if (!d || !enrollmentCurrent(kernel)) return unavailable;
  const person = { platform: "slack", installation: d.installation, user: d.user };
  const owner = { person, office: d.office, peer: d.user };
  const scope = officeKey(owner);
  if (!scope) return unavailable;
  const { store } = kernel;
  const prior = store.row(scope, "github", "confirmation");
  if (!prior || prior.version !== d.version) return unavailable;
  const { destination, until, message, identity } = JSON.parse(prior.body);
  if (
    !identity ||
    !message ||
    message !== d.message ||
    !destination.githubWork ||
    destination.thread !== d.thread ||
    destination.office !== d.office ||
    destination.peer !== d.user ||
    destination.installation !== d.installation ||
    kernel.options.clock() >= until
  )
    return unavailable;
  if (d.decision === "cancel") {
    const removed = store.db
      .prepare("DELETE FROM families WHERE version=? AND phase='confirmation'")
      .run(d.version);
    return removed.changes
      ? "Cancelled. GitHub was not activated and the request will not continue."
      : unavailable;
  }
  if (d.decision !== "confirm") return unavailable;
  return confirmAccount(
    kernel,
    scope,
    { family: "github", service: "github" },
    {
      ...owner,
      kind: "direct",
      origin: "owner_action",
      occurrence: d.occurrence,
      thread: d.thread,
      command: "confirm",
      family: "github",
      confirmation: d.version,
    },
  );
}
async function confirmAccount(kernel: Kernel, scope: string, family: Family, receipt: Receipt) {
  const { store } = kernel;
  const prior = store.row(scope, family.family, "confirmation");
  const unavailable = "No matching account confirmation is pending in this DM. Start /login again.";
  if (kernel.signal.aborted || !prior || prior.version !== receipt.confirmation) return unavailable;
  const { binding, until, destination, identity } = JSON.parse(prior.body);
  if (
    !Value.Check(connectionSchema, binding) ||
    destination.peer !== receipt.peer ||
    destination.thread !== receipt.thread ||
    kernel.options.clock() >= until
  )
    return unavailable;
  const [id, alias, ownerScope, principal] = binding;
  if (store.scopes.existing(receipt.person) !== ownerScope) return unavailable;
  const detail = await kernel.intents.connection(id, family.service, ownerScope);
  if (
    !detail ||
    detail.alias !== alias ||
    detail.principal !== principal ||
    detail.identity !== identity ||
    kernel.signal.aborted ||
    store.row(scope, family.family, "confirmation")?.version !== prior.version ||
    kernel.options.clock() >= until
  )
    return unavailable;
  if (family.family === googleCloudService && !detail.identity) return unavailable;
  const body = JSON.stringify(
    family.family === googleCloudService && detail.identity
      ? [
          ...binding,
          store.marker(scope, googleCloudService, prior.version, "verified-email", detail.identity),
        ]
      : binding,
  );
  const confirmed = withImmediateTransaction(store.db, () => {
    if (
      !store.db
        .prepare("INSERT OR IGNORE INTO commands VALUES(?)")
        .run(JSON.stringify([scope, receipt.occurrence])).changes
    ) {
      store.db.exec("ROLLBACK");
      return false;
    }
    const changed = store.db
      .prepare(
        "UPDATE families SET phase='confirmed',body=?,marker=? WHERE version=? AND phase='confirmation'",
      )
      .run(
        body,
        store.marker(scope, family.family, prior.version, "confirmed", body),
        prior.version,
      );
    if (!changed.changes) {
      store.db.exec("ROLLBACK");
      return false;
    }
    if (destination.githubWork && identity && family.family === "github")
      store.github.stage(scope, prior.version, destination);
    store.notices.enqueue(
      `ready:${prior.version}`,
      destination,
      `Connected to ${family.label ?? family.service}${identity ? ` as ${identity}` : ""}.`,
    );
    return true;
  });
  if (!confirmed) return;
  await kernel.outbox.retry();
  return undefined;
}
async function preparePage(
  kernel: Kernel,
  body: string,
  scope: string,
  family: Family,
  destination: NoticeDestination,
) {
  const parsed: unknown = JSON.parse(body);
  if (!Value.Check(intentSchema, parsed)) return;
  const { nonce, expiresAt } = parsed;
  const intent = kernel.intents.bind(parsed);
  const isCurrent = () =>
    !kernel.signal.aborted && kernel.store.row(scope, family.family, "pending")?.version === nonce;
  if (!isCurrent()) return;
  kernel.store.consents.record(scope, { intent: parsed, destination, redeemed: false });
  const link = await intent.start();
  if (!isCurrent())
    return kernel.signal.aborted
      ? issuerInterrupted
      : "This login was replaced or disconnected. Start /login again in your DM.";
  if (!link)
    return `Couldn't start ${family.service} login on this installation. Ask the operator to check its setup.`;
  if (typeof link !== "string") {
    const service =
      family.service === "github"
        ? "GitHub"
        : family.service === "sentry"
          ? "Sentry"
          : (family.label ?? family.service);
    return `${service} sign-in isn't set up on this installation yet (the OAuth app is missing in OpenConnector). Operator guide: https://geminixiang.github.io/sandbox/vault/#configure-a-provider-oauth-app`;
  }
  return {
    expiresAt,
    isCurrent,
    async redeem() {
      if (!isCurrent()) return enrollmentResponse(410);
      for (const [id, target] of kernel.notices)
        if (target.expiresAt <= kernel.options.clock()) kernel.notices.delete(id);
      kernel.notices.set(nonce, { destination, expiresAt });
      kernel.store.consents.record(scope, { intent: parsed, destination, redeemed: true });
      return enrollmentResponse(303, link);
    },
  };
}
async function reconnectHint(
  kernel: Kernel,
  receipt: Receipt,
  scope: string,
  services: string[],
  login: string,
) {
  if (!enrollmentCurrent(kernel)) return "";
  const { store, intents } = kernel;
  const ownerScope = store.scopes.existing(receipt.person);
  if (!ownerScope) return "";
  const signal = AbortSignal.any([kernel.signal, AbortSignal.timeout(5000)]);
  const matches = new Map<string, string>();
  for (const service of new Set(services)) {
    if (signal.aborted || !enrollmentCurrent(kernel)) break;
    const record = store.row(scope, service, "confirmed");
    if (!record) continue;
    const binding: unknown = JSON.parse(record.body);
    if (!Value.Check(confirmedSchema, binding) || binding[2] !== ownerScope) continue;
    const [id, alias, tenant, principal] = binding;
    if (await intents.needsReauth(service, [id, alias, tenant, principal], signal))
      matches.set(service, record.version);
  }
  if (!enrollmentCurrent(kernel) || store.scopes.existing(receipt.person) !== ownerScope) return "";
  const commands = [...matches].flatMap(([service, version]) =>
    store.row(scope, service, "confirmed")?.version === version ? [`\`${login} ${service}\``] : [],
  );
  return commands.length
    ? `\nReconnect in this DM: ${commands.join(", ")}. Confirm your account, then check the previous result before retrying.`
    : "";
}
async function usage(kernel: Kernel, receipt: Receipt, scope: string) {
  const services = await kernel.deployment.localOAuthServices().catch(() => undefined);
  const status = !services
    ? "Could not check local OAuth services. Ask the operator to check OpenConnector."
    : services.length
      ? "Configured local OAuth services: " + services.join(", ")
      : "No local OAuth services are configured.";
  const login = receipt.person.platform === "slack" ? "/pi-login" : "/login";
  const hint = services?.length
    ? await reconnectHint(kernel, receipt, scope, services, login).catch(() => "")
    : "";
  return `${status}${hint}\nSend \`${login} <service>\` here to connect your account. Use \`${login} forget <service>\` to stop Mikan using it for you. The connection stays in your team’s OpenConnector unless you ask the operator to remove it.`;
}
function enrollmentCurrent(kernel: Kernel) {
  return !kernel.signal.aborted && kernel.store.current();
}
async function githubOAuthReady(kernel: Kernel) {
  try {
    const auth = await kernel.deployment.enrollment("github");
    return (
      auth.includes("oauth2") && (await kernel.deployment.localOAuthServices()).includes("github")
    );
  } catch {
    return false;
  }
}
function githubOffer(kernel: Kernel, scope: string, receipt: Receipt) {
  const { store, options } = kernel;
  const generation = () =>
    store.db.prepare("SELECT version FROM generations WHERE scope=? AND family='github'").get(scope)
      ?.version;
  const prior = generation();
  const expiresAt = options.clock() + 600000;
  const isCurrent = () => enrollmentCurrent(kernel) && generation() === prior;
  return {
    expiresAt,
    isCurrent,
    async redeem() {
      if (!(await githubOAuthReady(kernel))) return enrollmentResponse(503);
      if (!isCurrent() || options.clock() >= expiresAt) return enrollmentResponse(410);
      const result = await replaceEnrollment(
        kernel,
        scope,
        { family: "github", service: "github" },
        receipt,
      );
      if (!result || typeof result === "string") return enrollmentResponse(503);
      if (!result.isCurrent() || options.clock() >= result.expiresAt)
        return enrollmentResponse(410);
      return result.redeem();
    },
  };
}
async function requestGitHubLogin(kernel: Kernel, work: object) {
  const admission = kernel.options.ownerAdmission?.(work);
  const prompt = admission?.githubPrompt;
  if (
    !admission ||
    !prompt ||
    admission.person.platform !== "slack" ||
    !admission.current() ||
    !enrollmentCurrent(kernel)
  )
    throw Error("No verified Slack login request");
  const { office, thread, occurrence } = prompt;
  const person = admission.person;
  const owner = { office, person, peer: person.user };
  const scope = officeKey(owner);
  if (!scope || !occurrence) throw Error("Missing GitHub login destination");
  if (kernel.store.row(scope, "github", "confirmed"))
    return "GitHub is already connected. Do not request another login.";
  if (
    kernel.store.db
      .prepare(
        "SELECT 1 FROM generations JOIN families USING(version) WHERE scope=? AND family='github'",
      )
      .get(scope)
  )
    return "A GitHub login is already in progress. Finish it in this DM, or use /pi-login github to start over.";
  const page = githubOffer(kernel, scope, {
    ...owner,
    githubWork: prompt.work,
    thread,
    occurrence,
    kind: "direct",
    origin: "own_message",
    family: "github",
    command: "enroll",
  });
  const configured = await githubOAuthReady(kernel);
  if (!admission.current() || !page.isCurrent())
    throw Error("GitHub login request is no longer current");
  if (!configured)
    return "GitHub OAuth setup could not be verified. Check /pi-login github or ask the operator to check OpenConnector.";
  if (!(await kernel.pages.offer(scope, page, prompt.send)))
    return "GitHub login was already requested in this DM. Do not send another prompt.";
  return "Private GitHub sign-in button sent. Wait for the owner to confirm the account in this DM.";
}
function mountReceipts(kernel: Kernel) {
  const {
    options,
    store: { current },
  } = kernel;
  options.installReceipt(async (actual) => {
    const receipt = options.readReceipt(actual);
    const scope = officeKey(receipt);
    if (
      !receipt ||
      !scope ||
      !current() ||
      !receipt.occurrence ||
      receipt.kind !== "direct" ||
      receipt.origin !== "own_message" ||
      !["enroll", "forget", "confirm", "usage"].includes(receipt.command)
    )
      return;
    if (kernel.signal.aborted) return issuerInterrupted;
    if (receipt.command === "usage") return usage(kernel, receipt, scope);
    const service = receipt.family;
    if (!/^[a-zA-Z0-9_-]{1,256}$/.test(service)) return "Invalid personal service name.";
    const family = { family: service, service };
    if (receipt.command === "confirm") return confirmAccount(kernel, scope, family, receipt);
    try {
      if (receipt.command === "enroll") {
        const auth = await kernel.deployment.enrollment(service);
        if (!auth.includes("oauth2"))
          return auth.includes("api_key") || auth.includes("custom_credential")
            ? `${auth.includes("api_key") ? "API-key" : "Custom credential"} enrollment is disabled in this DM. Do not send your key. Accounts already connected in your owner scope are available through OpenConnector.`
            : "This issuer does not support OAuth login for that service. Check the service name and its setup.";
        if (!enrollmentCurrent(kernel)) return;
      }
      const result = await replaceEnrollment(kernel, scope, family, receipt);
      return typeof result === "object" ? kernel.pages.issue(result) : result;
    } catch {
      return "Account setup or disconnect could not be confirmed. Do not retry a write. Ask the installation operator to reconcile the connection.";
    }
  });
}
function unlinkReply(service: string, pending: boolean) {
  const retained = pending
    ? "If you completed sign-in, the account connection still exists"
    : "The account connection still exists";
  return `Mikan can no longer use ${service} for you. ${retained} in your team’s OpenConnector. Ask the operator if you want it removed.`;
}
async function replaceEnrollment(kernel: Kernel, scope: string, family: Family, receipt: Receipt) {
  const {
    options,
    leases,
    store: { db, row, marker },
  } = kernel;
  const version = randomUUID(),
    expiresAt = options.clock() + 600000;
  const body = JSON.stringify({
    nonce: version,
    ...receipt.person,
    ownerScope:
      receipt.command === "enroll"
        ? kernel.store.scopes.enroll(receipt.person)
        : kernel.store.scopes.existing(receipt.person),
    office: receipt.office,
    family: family.family,
    service: family.service,
    expiresAt,
  });
  const enroll = receipt.command === "enroll";
  const pending = row(scope, family.family, "pending");
  const candidate = row(scope, family.family, "confirmation");
  const linked =
    row(scope, family.family, "confirmed") ??
    (candidate && {
      version: candidate.version,
      body: JSON.stringify(JSON.parse(candidate.body).binding),
    });
  if (
    !linked &&
    !pending &&
    db
      .prepare("SELECT 1 FROM generations JOIN families USING(version) WHERE scope=? AND family=?")
      .get(scope, family.family)
  )
    throw Error("Unverified enrollment");
  const replaced = withImmediateTransaction(db, () => {
    if (
      !db
        .prepare("INSERT OR IGNORE INTO commands VALUES(?)")
        .run(JSON.stringify([scope, receipt.occurrence])).changes
    ) {
      db.exec("ROLLBACK");
      return false;
    }
    db.prepare(
      "DELETE FROM families WHERE version=(SELECT version FROM generations WHERE scope=? AND family=?)",
    ).run(scope, family.family);
    db.prepare("INSERT OR REPLACE INTO generations VALUES(?,?,?)").run(
      scope,
      family.family,
      version,
    );
    if (enroll)
      db.prepare("INSERT INTO families VALUES(?,?,?,?)").run(
        version,
        "pending",
        body,
        marker(scope, family.family, version, "pending", body),
      );
    return true;
  });
  if (!replaced) return;
  await invalidate(leases, scope, family.family);
  if (kernel.signal.aborted) return issuerInterrupted;
  if (!enroll) return unlinkReply(family.service, !!pending);
  if (row(scope, family.family, "pending")?.version !== version) return;
  return preparePage(kernel, body, scope, family, {
    platform: receipt.person.platform,
    installation: receipt.person.installation,
    office: receipt.office,
    peer: receipt.peer,
    thread: receipt.thread,
    githubWork: receipt.githubWork,
    occurrence: receipt.occurrence,
  });
}
function finishConsent(
  kernel: Kernel,
  version: string,
  destination: NoticeDestination,
  text: string,
) {
  const { store } = kernel;
  withImmediateTransaction(store.db, () => {
    store.notices.enqueue(`ended:${version}`, destination, text);
    store.consents.forget(version);
  });
  kernel.notices.delete(version);
}
function expiredLogin(destination: NoticeDestination, family: string) {
  const login = destination.platform === "slack" ? "/pi-login" : "/login";
  return `Login expired. Start ${login} ${family} in this DM for a fresh link.`;
}
async function recoverConsents(kernel: Kernel, reopening: boolean) {
  const { store, intents } = kernel;
  let expired = false;
  for (const { scope, intent, destination, redeemed } of store.consents.entries()) {
    if (!store.current()) return;
    const { nonce, family, expiresAt, service, ownerScope } = intent;
    const currentGeneration = () => store.row(scope, family, "pending")?.version === nonce;
    const pending = () => currentGeneration() && kernel.options.clock() < expiresAt;
    if (!currentGeneration()) {
      store.consents.forget(nonce);
      continue;
    }
    if (kernel.options.clock() >= expiresAt) {
      if (redeemed) {
        finishConsent(kernel, nonce, destination, expiredLogin(destination, family));
        expired = true;
      } else store.consents.forget(nonce);
      continue;
    }
    if (!reopening) continue;
    const app = await intents.bind(intent).completion();
    if (!store.current()) return;
    if (redeemed && pending()) kernel.notices.set(nonce, { destination, expiresAt });
    if (!app) continue;
    if (app.terminal) {
      store.consents.forget(nonce);
      continue;
    }
    const detail = await intents.connection(app.id, service, ownerScope);
    if (!detail || !store.current() || kernel.signal.aborted) continue;
    if (redeemed && pending() && kernel.options.clock() < app.expiresAt) {
      await requestOwnerConfirmation(kernel, {
        scope,
        family: { family, service },
        version: nonce,
        expiresAt: Math.min(expiresAt, app.expiresAt),
        connection: detail,
      });
    } else {
      store.consents.forget(nonce);
    }
  }
  if (expired && !reopening) await kernel.outbox.retry();
}
function pollEnrollments(kernel: Kernel) {
  const {
    store: { db, row },
    intents,
  } = kernel;
  return async function poll() {
    if (!enrollmentCurrent(kernel)) return;
    await recoverConsents(kernel, false);
    if (!enrollmentCurrent(kernel)) return;
    for (const entry of db
      .prepare(
        "SELECT scope,family FROM generations JOIN families USING(version) WHERE phase='pending'",
      )
      .all()) {
      const { scope, family } = entry;
      if (typeof scope !== "string" || typeof family !== "string") continue;
      const expected = row(scope, family, "pending");
      if (!expected || !kernel.notices.has(expected.version)) continue;
      const intent: unknown = JSON.parse(expected.body);
      if (!Value.Check(intentSchema, intent)) continue;
      const progress = async (
        status: "denied" | "expired" | "unavailable" | "waiting" | "unverified",
      ) => {
        const target = kernel.notices.get(expected.version);
        if (
          !target ||
          kernel.signal.aborted ||
          row(scope, family, "pending")?.version !== expected.version ||
          target.lastStatus === status
        )
          return;
        const text = {
          denied: "Login was denied or cancelled. Start /login again if you want to connect.",
          expired: expiredLogin(target.destination, family),
          unavailable:
            "The login provider is temporarily unavailable. I will retry the status check; do not submit your credentials again.",
          waiting: "Waiting for provider consent. Complete the pending login in your browser.",
          unverified:
            "I could not verify the provider account. Nothing was activated; try /login again or contact the operator.",
        }[status];
        if (status === "waiting" || status === "unavailable") {
          kernel.store.notices.enqueue(randomUUID(), target.destination, text);
          target.lastStatus = status;
        } else finishConsent(kernel, expected.version, target.destination, text);
        await kernel.outbox.retry();
      };
      const app = await intents.bind(intent).poll();
      if (!app) continue;
      if (app.status) {
        await progress(app.status);
        continue;
      }
      const connection = await intents.connection(app.id, intent.service, intent.ownerScope);
      if (!connection) {
        await progress("unverified");
        continue;
      }
      await requestOwnerConfirmation(kernel, {
        scope,
        family: { family, service: intent.service },
        version: expected.version,
        expiresAt: Math.min(intent.expiresAt, app.expiresAt),
        connection,
      });
    }
  };
}

const requiresPersonalLogin = new Set([
  "gmail",
  "googlecalendar",
  "googlechat",
  "googledocs",
  "googledrive",
  "googleforms",
  "googlemeet",
  "googlesheets",
  "googleslides",
  "googletasks",
  "sentry",
]);

function actionReconnect(
  kernel: Kernel,
  admission: OwnerAdmission,
  current: () => boolean,
  stop: AbortSignal,
) {
  const { reconnect, person } = admission;
  if (!reconnect || person.platform !== "slack") return;
  const key = officeKey({ person, peer: person.user, office: reconnect.office });
  if (!key) return;
  const { store, intents } = kernel;
  return async (service: string, alias?: string, caller?: AbortSignal) => {
    const signal = AbortSignal.any([stop, AbortSignal.timeout(5000), ...(caller ? [caller] : [])]);
    if (signal.aborted || !current() || !/^[a-zA-Z0-9_-]{1,256}$/.test(service)) return;
    const record = store.row(key, service, "confirmed");
    if (!record) return;
    const binding: unknown = JSON.parse(record.body);
    if (!Value.Check(connectionSchema, binding) || (alias !== undefined && alias !== binding[1]))
      return;
    const valid = () =>
      !signal.aborted &&
      current() &&
      store.scopes.existing(person) === binding[2] &&
      store.row(key, service, "confirmed")?.version === record.version;
    if (!valid() || !(await intents.needsReauth(service, binding, signal)) || !valid()) return;
    if ((await kernel.deployment.localOAuthServices(signal)).includes(service) && valid())
      await reconnect.send(service, valid);
  };
}
function mountOwnerMcp(kernel: Kernel) {
  const { options, intents, store, deployment, leases, signal } = kernel;
  return async (work: object) => {
    const admission = options.ownerAdmission?.(work);
    if (!admission?.current() || signal.aborted) return;
    const owner = admission.person;
    const ownerRows = () =>
      store.db
        .prepare(
          `SELECT scope,family,phase FROM generations LEFT JOIN families USING(version) WHERE json_extract(scope,'$[0]')=? AND json_extract(scope,'$[1]')=? AND json_extract(scope,'$[2]')=?`,
        )
        .all(owner.platform, owner.installation, owner.user);
    const existing = store.scopes.existing(owner);
    if (!existing && ownerRows().length) return;
    const scope = existing ?? store.scopes.enroll(owner);
    const controller = new AbortController();
    const stop = AbortSignal.any([signal, controller.signal]);
    const current = () =>
      !stop.aborted &&
      admission.current() &&
      store.current() &&
      store.scopes.existing(owner) === scope;
    const confirmed = async (
      apps: readonly { id: string; service: string }[],
      checkSignal: AbortSignal,
    ) => {
      if (store.consents.pendingFor(owner)) return;
      const ids = new Map<string, string>();
      const managed = new Set(requiresPersonalLogin);
      const deadline = AbortSignal.any([checkSignal, AbortSignal.timeout(10_000)]);
      for (const r of ownerRows()) {
        if (typeof r.family !== "string") return;
        managed.add(r.family);
        if (r.phase === null) continue;
        if (typeof r.scope !== "string" || typeof r.family !== "string" || r.phase !== "confirmed")
          return;
        const record = store.row(r.scope, r.family, "confirmed");
        const c: unknown = record && JSON.parse(record.body);
        if (!Value.Check(confirmedSchema, c) || c[2] !== scope) return;
        if (r.family === googleCloudService) continue;
        if (c.length !== 4) return;
        if (!apps.some((app) => app.id === c[0] && app.service === r.family)) continue;
        const detail = await intents.connection(c[0], r.family, scope, deadline);
        if (!detail || detail.alias !== c[1] || detail.principal !== c[3]) continue;
        if (store.row(r.scope, r.family, "confirmed")?.version !== record?.version) return;
        ids.set(c[0], r.family);
      }
      return apps
        .filter(
          (app) =>
            app.service !== googleCloudService &&
            (!managed.has(app.service) || ids.get(app.id) === app.service),
        )
        .map((app) => app.id);
    };
    if (!current()) return;
    const key = JSON.stringify(["owner-mcp", owner.platform, owner.installation, owner.user]);
    const set = leases.get(key) ?? new Set();
    leases.set(key, set);
    const mint = bindOwnerMcp(deployment, scope, current, stop, confirmed);
    let closing: Promise<void> | undefined;
    const revoke = () => {
      controller.abort();
      return (closing ??= mint
        .then((h) => h?.revoke())
        .finally(() => {
          set.delete(lease);
          if (!set.size && leases.get(key) === set) leases.delete(key);
        }));
    };
    const lease: VaultLease = { kind: "owner-mcp", revoke };
    set.add(lease);
    admission.onClose(revoke);
    const handle = await mint;
    if (!handle || !current()) {
      await revoke();
      return;
    }
    return {
      reauth: actionReconnect(kernel, admission, current, stop),
      async post(body: string, caller?: AbortSignal) {
        try {
          return await handle.post(body, caller);
        } catch (error) {
          await revoke();
          throw error;
        }
      },
      revoke,
    };
  };
}
type DownloadRequest = Pick<
  Parameters<typeof forwardCloudDownload>[0],
  "segments" | "signal" | "write" | "maxBytes"
>;
function cloudRecord({ store }: Kernel, person: Owner, office: string) {
  const scope = officeKey({ person, peer: person.user, office });
  if (!scope) return;
  const row = store.row(scope, googleCloudService, "confirmed");
  const binding: unknown = row && JSON.parse(row.body);
  if (!row || !Value.Check(cloudBinding, binding) || binding[2] !== store.scopes.existing(person))
    return;
  return { scope, row, binding };
}
function cloudAccount(kernel: Kernel) {
  return (person: Owner, office: string) => {
    if (kernel.signal.aborted || kernel.store.consents.pendingFor(person)) return;
    const found = cloudRecord(kernel, person, office);
    return (
      found && { account: found.binding[0], generation: found.row.version, label: found.binding[1] }
    );
  };
}
function mountCloudDownload(kernel: Kernel) {
  const { options, store, intents, leases, signal, deployment } = kernel;
  return async (holder: object, request: DownloadRequest) => {
    const admission = options.installAdmission?.(holder);
    if (
      !admission ||
      admission.person.platform !== "slack" ||
      !admission.current() ||
      signal.aborted
    )
      throw Error("No install admission");
    const { person, office } = admission;
    const found = cloudRecord(kernel, person, office);
    if (!found) throw Error("Missing Cloud binding");
    const { scope, row: active } = found;
    const [id, alias, ownerScope, principal, proof] = found.binding;
    const artifact = request.segments.at(-1) ?? "";
    if (
      id !== admission.account ||
      active.version !== admission.generation ||
      !(artifact.endsWith(".tgz") || artifact.endsWith(".whl")) ||
      !admission.allows(request.segments)
    )
      throw Error("Unapproved download");
    const record = () => store.row(scope, googleCloudService, "confirmed");
    const key = JSON.stringify([scope, googleCloudService]);
    const controller = new AbortController();
    const lifetime = AbortSignal.any([controller.signal, request.signal, signal]);
    const current = () =>
      !lifetime.aborted &&
      admission.current() &&
      store.current() &&
      !store.consents.pendingFor(person) &&
      store.scopes.existing(person) === ownerScope &&
      record()?.version === active.version;
    let revoke: (() => Promise<void>) | undefined;
    const detach = admission.onClose(async () => {
      controller.abort();
      await revoke?.();
    });
    try {
      await forwardCloudDownload({
        deployment,
        connection: { service: googleCloudService, id, scope: ownerScope },
        segments: request.segments,
        maxBytes: request.maxBytes,
        write: request.write,
        signal: lifetime,
        current,
        async verify() {
          if (!current()) return false;
          const detail = await intents.connection(id, googleCloudService, ownerScope, lifetime);
          return (
            current() &&
            detail?.principal === principal &&
            detail.alias === alias &&
            !!detail.identity &&
            store.marker(
              scope,
              googleCloudService,
              active.version,
              "verified-email",
              detail.identity,
            ) === proof
          );
        },
        trackRevoke(remove) {
          revoke = remove;
          const set = leases.get(key) ?? new Set<VaultLease>();
          const lease: VaultLease = { kind: "download", revoke: remove };
          set.add(lease);
          leases.set(key, set);
          return () => {
            revoke = undefined;
            set.delete(lease);
            if (!set.size && leases.get(key) === set) leases.delete(key);
          };
        },
      });
    } finally {
      detach();
    }
  };
}
function mountComputerBindings({ options, intents, store, deployment, leases }: Kernel) {
  return githubComputerBindings({
    deployment,
    admission: options.computerAdmission,
    async verifyConnection(connection) {
      const detail = await intents.connection(connection.id, "github", connection.scope);
      return (
        !!detail && detail.principal === connection.principal && detail.alias === connection.alias
      );
    },
    read(admission) {
      const scope = officeKey({
        office: admission.office,
        person: admission.person,
        peer: admission.person.user,
      });
      if (!scope) return;
      const row = store.row(scope, "github", "confirmed");
      if (!row) return;
      const c: unknown = JSON.parse(row.body);
      if (!Value.Check(connectionSchema, c) || c[2] !== store.scopes.existing(admission.person))
        return;
      return {
        scope,
        version: row.version,
        connection: { id: c[0], alias: c[1], scope: c[2], principal: c[3], service: "github" },
      };
    },
    track(scope, lease) {
      const id = JSON.stringify([scope, "github"]);
      let set = leases.get(id);
      if (!set) {
        set = new Set();
        leases.set(id, set);
      }
      const tracked: VaultLease = { kind: "computer", revoke: lease.revoke };
      set.add(tracked);
      return () => {
        set.delete(tracked);
        if (!set.size && leases.get(id) === set) leases.delete(id);
      };
    },
  });
}
function teamReads({ deployment, signal }: Kernel) {
  const pending = new Set<Promise<string>>();
  function tracked<R extends { signal: AbortSignal }>(call: (request: R) => Promise<string>) {
    return async (request: R) => {
      signal.throwIfAborted();
      const task = call({ ...request, signal: AbortSignal.any([signal, request.signal]) });
      pending.add(task);
      try {
        return await task;
      } finally {
        pending.delete(task);
      }
    };
  }
  return {
    read: tracked(deployment.readTeamGitHub),
    metabase: tracked(deployment.callTeamMetabase),
    async drain() {
      await Promise.allSettled(pending);
    },
  };
}
function githubLoginHandlers(kernel: Kernel) {
  return {
    githubDecision: (actual: VerifiedInteraction) => githubDecision(kernel, actual),
    pendingGitHub: (installation: string) =>
      kernel.store.github.pending(
        installation,
        (version, d) => {
          kernel.store.notices.enqueue(
            `unsafe:${version}`,
            d,
            "GitHub is connected. I did not repeat the original request because the conversation changed or I could not rule out prior work. Check what happened before asking me to continue.",
          );
        },
        () => void kernel.outbox.retry(),
      ),
    githubCurrent: (installation: string, user: string, office: string, version: string) =>
      kernel.store.github.valid(JSON.stringify(["slack", installation, user, office]), version),
    requestGitHubLogin: (work: object) => requestGitHubLogin(kernel, work),
  };
}
export async function mountPersonalVault(options: Options) {
  const store = grantStore(options);
  const controller = new AbortController();
  const intents = openConnectionIntents(options, controller.signal);
  const deployment = await prepareOpenConnector(options).catch((error: unknown) => {
    intents.close();
    store.close();
    throw error;
  });
  const leases: Kernel["leases"] = new Map();
  const pages = enrollmentPages(options.pageOrigin, options.clock, options.issueLinkToken);
  const outbox = options.connectNotices(store.notices.delivery);
  const kernel: Kernel = {
    options,
    store,
    intents,
    deployment,
    leases,
    pages,
    notices: new Map(),
    outbox,
    signal: controller.signal,
  };
  const computers = mountComputerBindings(kernel);
  const team = teamReads(kernel);
  try {
    await recoverConsents(kernel, true);
    await outbox.retry();
  } catch (error) {
    controller.abort();
    kernel.outbox.close();
    store.close();
    intents.close();
    throw error;
  }
  mountReceipts(kernel);
  return Object.freeze({
    ...githubLoginHandlers(kernel),
    readTeamGitHub: team.read,
    callTeamMetabase: team.metabase,
    openOwnerMcp: mountOwnerMcp(kernel),
    cloudDownloads: deployment.cloudDownloads,
    cloudAccount: cloudAccount(kernel),
    downloadCloud: mountCloudDownload(kernel),
    githubOwnerFor: computers.ownerFor,
    handlePage: pages.handle,
    poll: pollEnrollments(kernel),
    async close() {
      controller.abort();
      pages.clear();
      kernel.notices.clear();
      kernel.outbox.close();
      const batch = [...leases.values()].flatMap((set) =>
        [...set].filter((lease) => lease.kind !== "computer"),
      );
      await team.drain();
      const failedKinds = new Set<VaultLease["kind"]>();
      try {
        await computers.close();
      } catch {
        failedKinds.add("computer");
      }
      for (const set of leases.values()) {
        for (const lease of set) if (lease.kind === "computer") batch.push(lease);
      }
      const results = await Promise.allSettled(batch.map(async (lease) => lease.revoke(true)));
      for (const [index, lease] of batch.entries()) {
        if (results[index]?.status === "rejected") failedKinds.add(lease.kind);
      }
      const failures: Error[] = [];
      for (const kind of ["computer", "owner-mcp", "download"] as const) {
        if (failedKinds.has(kind))
          failures.push(new Error(`Personal vault ${kind} lease revocation failed`));
      }
      leases.clear();
      for (const [name, close] of [
        ["grant", () => store.close()],
        ["connection intent", () => intents.close()],
      ] as const) {
        try {
          close();
        } catch {
          failures.push(new Error(`Personal vault ${name} store close failed`));
        }
      }
      if (failures.length) throw new AggregateError(failures, "Personal vault close failed");
    },
  });
}

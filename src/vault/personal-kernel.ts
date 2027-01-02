import { cloudMcpConsent, cloudMcpService, cloudMcpWarning } from "../cloud-mcp-consent.js";
import type { GarGrant, GarOwner } from "./types.js";
import { AccountPinRefused } from "./startup-diagnostic.js";
import type { VerifiedInteraction } from "../identity/types.js";
import { createHmac, randomUUID } from "node:crypto";
import { githubComputerBindings, type ComputerAdmission } from "./github-computer-bindings.js";
import {
  bindOwnerMcp,
  type OwnerConnection,
  forwardGarDownload,
  forwardCloudRead,
  googleCloudService,
  validConnectorId,
  prepareOpenConnector,
} from "./connector-binding/transport.js";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

import { enrollmentPages, enrollmentResponse } from "./enrollment-pages.js";
import { readIntent, openConnectionIntents, type PollStatus } from "./connection-intents.js";
import { confirmationLabel, enrollmentNotices, readConfirmation } from "./enrollment-notices.js";
import type { Intent, NoticeDestination, Owner, GrantMarker } from "./types.js";
import { consentJournal } from "./consent-journal.js";
import { githubContinuations } from "./github-continuations.js";
import { ownerScopes } from "./owner-scopes.js";
import {
  equalHexDigest,
  signedDatabase,
  withImmediateTransaction,
  failVaultSetup,
} from "./private-database.js";

const bindingFields = [Type.String(), Type.String(), Type.String(), Type.String()] as const;
const connectionSchema = Type.Tuple([...bindingFields]);
const cloudBinding = Type.Tuple([...bindingFields, Type.String()]);
const cloudScope =
  "Artifact Registry only. This does not sign in gcloud or grant Cloud Logging, Cloud Run or IAM access.";
const computerConsent = "gar-computer-v1";
const consentBinding = Type.Tuple([
  ...bindingFields,
  Type.String(),
  Type.Union([Type.Literal(computerConsent), Type.Literal(cloudMcpConsent)]),
]);
const confirmedSchema = Type.Union([connectionSchema, cloudBinding, consentBinding]);

interface OwnerOffice {
  person: Owner;
  office: string;
}
interface Scope extends OwnerOffice {
  peer: string;
}
type LoginTarget = Pick<NoticeDestination, "office" | "thread" | "occurrence">;
interface Enrollment extends Scope, LoginTarget {
  loginWork?: string;
  command: string;
}
interface Receipt extends Enrollment {
  kind: string;
  origin: string;
  family: string;
  confirmation?: string;
}
interface OwnerAdmission {
  person: Owner;
  liveOffice?: string;
  cloudMcpOffice?: string;
  reconnect?: { office: string; send(service: string, valid: () => boolean): Promise<void> };
  loginPrompt?: LoginTarget & {
    work: string;
    send(url: string, service: string): Promise<void>;
  };
  current(): boolean;
  onClose(close: () => Promise<void>): void | (() => void);
}
interface Options extends IntentOptions, ConnectorOptions, VaultHooks, VaultReceipts {
  pageOrigin: string;
}
export interface VaultReceipts {
  installReceipt(receive: (handle: object) => Promise<string | undefined>): void;
  readReceipt(actual: object): Receipt | undefined;
}
export interface VaultHooks {
  ownerAdmission?(work: object): OwnerAdmission | undefined;
  computerAdmission?(projection: object): ComputerAdmission | undefined;
  issueLinkToken: () => string;
  connectNotices(port: ReturnType<typeof enrollmentNotices>["delivery"]): {
    hasRoute(platform: string, installation: string): boolean;
    retry(): Promise<void>;
    close(): void;
  };
  readLoginDecision?(actual: VerifiedInteraction): LoginDecision | undefined;
}
interface LoginDecision extends LoginTarget, Pick<Owner, "installation" | "user"> {
  message: string;
  service?: string;
  version: string;
  decision: "confirm" | "cancel";
}
type ConnectorOptions = Parameters<typeof prepareOpenConnector>[0];
type IntentOptions = Parameters<typeof openConnectionIntents>[0];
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
  const { platform, installation, user } = scope.person;
  return JSON.stringify([platform, installation, user, scope.office]);
}
function loginCommand(platform: string) {
  return platform === "slack" ? "/pi-login" : "/login";
}
const issuerInterrupted =
  "Login is not ready. Ask the operator to check OpenConnector before trying /login again. Do not retry a write.";
function grantStore(options: Options) {
  return signedDatabase(options, "installation", ({ db, key, current: databaseCurrent, close }) => {
    const scopes = ownerScopes(db, key, options.issuerIdentity);
    db.exec(
      `CREATE TABLE IF NOT EXISTS commands(receipt TEXT PRIMARY KEY); CREATE TABLE IF NOT EXISTS generations(scope TEXT,family TEXT,version TEXT UNIQUE NOT NULL,PRIMARY KEY(scope,family));CREATE TABLE IF NOT EXISTS families(version TEXT PRIMARY KEY,phase TEXT NOT NULL,body TEXT NOT NULL,marker TEXT NOT NULL);`,
    );
    let closed = false;
    const current = () => !closed && databaseCurrent();
    const marker: GrantMarker = (...fields) => {
      const payload = ["v2", options.issuerIdentity, options.endpoint, ...fields];
      const digest = createHmac("sha256", key).update(JSON.stringify(payload)).digest("base64url");
      return `v2.${digest}`;
    };
    function row(scope: string, family: string, phase: string) {
      if (!current()) return;
      const r = db
        .prepare(
          "SELECT g.version,f.phase,f.body,f.marker FROM generations g JOIN families f ON f.version=g.version WHERE scope=? AND family=? AND phase=?",
        )
        .get(scope, family, phase);
      if (
        typeof r?.marker !== "string" ||
        typeof r.version !== "string" ||
        typeof r.body !== "string" ||
        !equalHexDigest(r.marker, marker(scope, family, r.version, phase, r.body))
      )
        return;
      return { version: r.version, body: r.body };
    }
    const github = githubContinuations({ db, marker, row, current });
    return {
      github,
      consents: consentJournal(db, marker),
      hasEnrollment(scope: string, family: string) {
        return !!db
          .prepare(
            "SELECT 1 FROM generations JOIN families USING(version) WHERE scope=? AND family=?",
          )
          .get(scope, family);
      },
      applyCommand(scope: string, occurrence: string, apply: () => boolean) {
        return withImmediateTransaction(db, () => {
          const inserted = db
            .prepare("INSERT OR IGNORE INTO commands VALUES(?)")
            .run(JSON.stringify([scope, occurrence]));
          if (inserted.changes && apply()) return true;
          db.exec("ROLLBACK");
          return false;
        });
      },
      confirmed(scope: string, family: string) {
        const signed = row(scope, family, "confirmed");
        if (!signed) return;
        const binding: unknown = JSON.parse(signed.body);
        if (!Value.Check(confirmedSchema, binding)) return;
        const [id, alias, tenant, principal, proof, consent] = binding;
        const account = [id, alias, tenant, principal] as const;
        const approved = family !== cloudMcpService || consent === cloudMcpConsent;
        const matchesEmail = (identity: string | undefined) => {
          if (family !== cloudMcpService && family !== googleCloudService) return true;
          return (
            !!identity &&
            marker(scope, family, signed.version, "verified-email", identity) === proof
          );
        };
        return { version: signed.version, binding, account, approved, matchesEmail };
      },
      db,
      scopes,
      row,
      marker,
      notices: enrollmentNotices({
        db,
        current,
        marker,
        clock: options.clock,
        generation(version, phase) {
          const g = db.prepare("SELECT scope,family FROM generations WHERE version=?").get(version);
          if (typeof g?.scope !== "string" || typeof g.family !== "string") return;
          const signed = row(g.scope, g.family, phase);
          if (signed?.version !== version) return;
          return { scope: g.scope, family: g.family, body: signed.body };
        },
      }),
      current,
      close() {
        closed = true;
        close();
      },
    };
  });
}
interface VaultLease {
  kind: "computer" | "owner-mcp" | "download" | "cloud-read";
  revoke(waitForSiblings?: true): Promise<void>;
}
interface Kernel {
  signal: AbortSignal;
  outbox: ReturnType<Options["connectNotices"]>;
  pages: ReturnType<typeof enrollmentPages>;
  notices: Map<
    string,
    { destination: NoticeDestination; expiresAt: number; lastStatus?: PollStatus }
  >;
  options: Options;
  intents: ReturnType<typeof openConnectionIntents>;
  store: ReturnType<typeof grantStore>;
  deployment: Awaited<ReturnType<typeof prepareOpenConnector>>;
  leases: Map<string, Set<VaultLease>>;
}
function reserveLease(leases: Kernel["leases"], key: string) {
  const set = leases.get(key) ?? new Set<VaultLease>();
  leases.set(key, set);
  return (lease: VaultLease) => {
    set.add(lease);
    return () => {
      set.delete(lease);
      if (!set.size && leases.get(key) === set) leases.delete(key);
    };
  };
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
  if (!set.size && leases.get(id) === set) leases.delete(id);
}
type Connection = NonNullable<Awaited<ReturnType<Kernel["intents"]["connection"]>>>;
async function requestOwnerConfirmation(
  kernel: Kernel,
  scope: string,
  intent: Intent,
  connection: Connection,
  appExpiresAt: number,
) {
  const { nonce: version, family, service } = intent;
  const { db, row, marker } = kernel.store;
  const target = kernel.notices.get(version);
  if (kernel.signal.aborted || !target || row(scope, family, "pending")?.version !== version)
    return;
  const { destination } = target;
  if (!kernel.outbox.hasRoute(destination.platform, destination.installation)) return;
  const until = Math.min(intent.expiresAt, appExpiresAt, target.expiresAt);
  const { id, alias, ownerScope, principal, identity } = connection;
  const binding: Static<typeof connectionSchema> = [id, alias, ownerScope, principal];
  const garComputer =
    destination.platform === "slack" && service === googleCloudService
      ? computerConsent
      : undefined;
  const cloudMcp = intent.cloudMcp;
  if (
    service === cloudMcpService &&
    (destination.platform !== "slack" || cloudMcp !== cloudMcpConsent || !identity)
  )
    return;
  const body = JSON.stringify({ binding, until, identity, destination, garComputer, cloudMcp });
  const access = garComputer
    ? " While linked, every process on this DM computer, including hooks and background jobs, can read private packages from operator-approved repositories using your account. Cached packages may remain after you unlink."
    : cloudMcp
      ? " " + cloudMcpWarning
      : "";
  const login = loginCommand(destination.platform);
  const label = confirmationLabel(service, identity, principal);
  const message = label
    ? `Provider-verified account identifier: ${label}.${access} Confirm this is your ${service} account. In this DM send ${login} confirm ${family} ${version}. If it is not yours, send ${login} forget ${family}.`
    : `Account connected (identity not reported) for ${service}. If you completed this login, send ${login} confirm ${family} ${version} in this DM. Otherwise send ${login} forget ${family}.`;
  const updated = withImmediateTransaction(db, () => {
    const update = db.prepare(
      "UPDATE families SET phase='confirmation',body=?,marker=? WHERE version=? AND phase='pending' AND ? < ?",
    );
    const signature = marker(scope, family, version, "confirmation", body);
    const committed = update.run(body, signature, version, kernel.options.clock(), until);
    if (!committed.changes) {
      db.exec("ROLLBACK");
      return false;
    }
    const interactive = destination.githubWork || destination.proactive;
    kernel.store.notices.enqueue(
      interactive ? `${family === "github" ? "github" : "login"}:${version}` : randomUUID(),
      destination,
      destination.githubWork && identity
        ? `${message} Confirming will continue the original request if safe.`
        : message,
    );
    kernel.store.consents.forget(version);
    return true;
  });
  if (!updated) return;
  kernel.notices.delete(version);
  await kernel.outbox.retry();
}
async function loginDecision(kernel: Kernel, actual: VerifiedInteraction) {
  const d = kernel.options.readLoginDecision?.(actual);
  const unavailable =
    "This account confirmation is no longer available. Check the latest message in this DM.";
  if (!d || !enrollmentCurrent(kernel)) return unavailable;
  const person = { platform: "slack", installation: d.installation, user: d.user };
  const owner = { person, office: d.office, peer: d.user };
  const scope = officeKey(owner);
  if (!scope) return unavailable;
  const { store } = kernel;
  const prior = store.notices.confirmation(d.version);
  if (!prior || prior.scope !== scope) return unavailable;
  const { destination, family: service, data } = prior;
  if (
    d.service !== (service === "github" ? "github" : undefined) ||
    !data.message ||
    data.message !== d.message ||
    destination.thread !== d.thread ||
    destination.office !== d.office ||
    destination.peer !== d.user ||
    destination.installation !== d.installation
  )
    return unavailable;
  if (d.decision === "cancel") {
    const removed = store.db
      .prepare("DELETE FROM families WHERE version=? AND phase='confirmation'")
      .run(d.version);
    if (!removed.changes) return unavailable;
    return service === "github"
      ? "Cancelled. GitHub was not activated and the request will not continue."
      : `Cancelled. ${serviceLabel(service)} was not activated.`;
  }
  if (d.decision !== "confirm") return unavailable;
  return confirmAccount(kernel, scope, service, {
    ...owner,
    occurrence: d.occurrence,
    thread: d.thread,
    confirmation: d.version,
  });
}
type Confirmation = Pick<Receipt, "person" | "peer" | "thread" | "occurrence" | "confirmation">;
async function confirmAccount(
  kernel: Kernel,
  scope: string,
  service: string,
  receipt: Confirmation,
) {
  const { store } = kernel;
  const prior = store.row(scope, service, "confirmation");
  const unavailable = "No matching account confirmation is pending in this DM. Start /login again.";
  if (kernel.signal.aborted || !prior || prior.version !== receipt.confirmation) return unavailable;
  const { version } = prior;
  const approval = readConfirmation(prior.body);
  if (!approval) return unavailable;
  const { binding, until, destination, identity, garComputer } = approval;
  if (
    destination.peer !== receipt.peer ||
    destination.thread !== receipt.thread ||
    kernel.options.clock() >= until
  )
    return unavailable;
  const cloudMcp = service === cloudMcpService;
  if (cloudMcp && (receipt.person.platform !== "slack" || approval.cloudMcp !== cloudMcpConsent))
    return "Run /pi-login google_cloud_mcp in your Slack DM and confirm a fresh request for read and write access.";
  const slackCloud = receipt.person.platform === "slack" && service === googleCloudService;
  if (slackCloud && garComputer !== computerConsent)
    return "This confirmation predates private package access. Run /pi-login google_cloud in this DM and confirm the new request.";
  const [id, alias, ownerScope, principal] = binding;
  if (store.scopes.existing(receipt.person) !== ownerScope) return unavailable;
  if (cloudMcp) {
    const failure = await loginSetup(kernel, service);
    if (failure) return failure;
  }
  const detail = await kernel.intents.connection(id, service, ownerScope);
  if (
    !detail ||
    detail.alias !== alias ||
    detail.principal !== principal ||
    detail.identity !== identity ||
    store.scopes.existing(receipt.person) !== ownerScope ||
    kernel.signal.aborted ||
    store.row(scope, service, "confirmation")?.version !== version ||
    kernel.options.clock() >= until
  )
    return unavailable;
  let confirmedBinding: Static<typeof confirmedSchema> = binding;
  if (service === googleCloudService || cloudMcp) {
    if (!detail.identity) return unavailable;
    const proof = store.marker(scope, service, version, "verified-email", detail.identity);
    confirmedBinding = cloudMcp
      ? [...binding, proof, cloudMcpConsent]
      : slackCloud
        ? [...binding, proof, computerConsent]
        : [...binding, proof];
  }
  const body = JSON.stringify(confirmedBinding);
  const label = confirmationLabel(service, identity, principal);
  const confirmed = store.applyCommand(scope, receipt.occurrence, () => {
    const changed = store.db
      .prepare(
        "UPDATE families SET phase='confirmed',body=?,marker=? WHERE version=? AND phase='confirmation'",
      )
      .run(body, store.marker(scope, service, version, "confirmed", body), version);
    if (!changed.changes) return false;
    if (destination.githubWork && identity && service === "github")
      store.github.stage(scope, version, destination);
    store.notices.enqueue(
      `ready:${version}`,
      destination,
      `Connected to ${service}${label ? ` as ${label}` : ""}.` +
        (slackCloud ? " " + cloudScope : "") +
        (cloudMcp ? " Send a new message in this DM to use Google Cloud MCP." : "") +
        (service === googleCloudService && destination.proactive
          ? " If you were setting up a project, reply here to continue."
          : ""),
    );
    return true;
  });
  if (confirmed) await kernel.outbox.retry();
  return undefined;
}
async function preparePage(
  kernel: Kernel,
  body: string,
  scope: string,
  destination: NoticeDestination,
) {
  const parsed = readIntent(body);
  if (!parsed) return;
  const { nonce, expiresAt, service } = parsed;
  const intent = kernel.intents.bind(parsed);
  const isCurrent = () =>
    !kernel.signal.aborted && kernel.store.row(scope, service, "pending")?.version === nonce;
  if (!isCurrent()) return;
  kernel.store.consents.record(scope, { intent: parsed, destination, redeemed: false });
  const link = await intent.start();
  if (!isCurrent())
    return kernel.signal.aborted
      ? issuerInterrupted
      : "This login was replaced or disconnected. Start /login again in your DM.";
  if (!link)
    return `Couldn't start ${service} login on this installation. Ask the operator to check its setup.`;
  if (typeof link !== "string") {
    const label = serviceLabel(service);
    return `${label} sign-in isn't set up on this installation yet (the OAuth app is missing in OpenConnector). Operator guide: https://geminixiang.github.io/sandbox/vault/#configure-a-provider-oauth-app`;
  }
  return {
    expiresAt,
    cloudMcp: service === cloudMcpService,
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
    const record = store.confirmed(scope, service);
    if (!record?.approved || record.binding[2] !== ownerScope) continue;
    if (await intents.needsReauth(service, record.account, signal))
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
  const services = (await kernel.deployment.localOAuthServices().catch(() => undefined))?.filter(
    (service) => service !== cloudMcpService || receipt.person.platform === "slack",
  );
  const status = !services
    ? "Could not check local OAuth services. Ask the operator to check OpenConnector."
    : services.length
      ? "Configured local OAuth services: " + services.join(", ")
      : "No local OAuth services are configured.";
  const login = loginCommand(receipt.person.platform);
  const hint = services?.length
    ? await reconnectHint(kernel, receipt, scope, services, login).catch(() => "")
    : "";
  const compatibility =
    !kernel.deployment.accountBindings &&
    services?.some((service) => requiresPersonalLogin.has(service))
      ? "\nCannot verify personal account binding for Workspace, Sentry or Google Cloud MCP. Ask the operator to check OpenAPI access and the OpenConnector upgrade before linking them."
      : "";
  return `${status}${compatibility}${hint}\nSend \`${login} <service>\` here to connect your account. Use \`${login} forget <service>\` to stop Mikan using it for you. The connection stays in your team’s OpenConnector unless you ask the operator to remove it.`;
}
function enrollmentCurrent(kernel: Kernel) {
  return !kernel.signal.aborted && kernel.store.current();
}
function serviceLabel(service: string) {
  if (service === "github") return "GitHub";
  if (service === "sentry") return "Sentry";
  if (service === googleCloudService) return "Google Cloud";
  if (service === cloudMcpService) return "Google Cloud MCP";
  return service;
}
async function loginSetup(kernel: Kernel, service: string) {
  const unavailable =
    service === cloudMcpService
      ? "Google Cloud MCP is not configured or could not be verified. Ask the operator to check its dedicated OAuth app, enabled tools and OpenConnector account binding. Artifact Registry sign-in cannot provide this access."
      : "OAuth setup could not be verified. Ask the operator to check OpenConnector.";
  try {
    if (service === cloudMcpService && !kernel.deployment.accountBindings) return unavailable;
    const configured = await kernel.deployment.localOAuthServices(
      undefined,
      service === cloudMcpService ? service : undefined,
    );
    if (
      configured.includes(service) &&
      (await kernel.deployment.enrollment(service)).includes("oauth2")
    )
      return;
    if (service === cloudMcpService) return unavailable;
    const others = configured.filter((id) => id !== service);
    return others.length
      ? `${unavailable} Other configured local OAuth services: ${others.join(", ")}.`
      : unavailable;
  } catch {
    return unavailable;
  }
}
function pendingLogin(kernel: Kernel, scope: string, service: string) {
  const { store, options } = kernel;
  if (!store.hasEnrollment(scope, service)) return;
  const pending = store.row(scope, service, "pending");
  if (pending && !store.consents.has(pending.version)) return;
  const row = store.row(scope, service, "confirmation");
  const confirmation = row && readConfirmation(row.body);
  if (
    service === googleCloudService &&
    confirmation?.destination.platform === "slack" &&
    confirmation.garComputer !== computerConsent
  )
    return;
  const intent = pending && readIntent(pending.body);
  if (service === cloudMcpService && (intent ?? confirmation)?.cloudMcp !== cloudMcpConsent) return;
  const until = pending ? intent?.expiresAt : confirmation?.until;
  if (!until) return "unavailable";
  if (options.clock() >= until) return;
  return pending ? "waiting for browser authorization" : "waiting for account confirmation";
}
function needsComputerConsent(person: Owner, service: string, approved: boolean) {
  return person.platform === "slack" && service === googleCloudService && !approved;
}
function loginState(kernel: Kernel, work: object, service: string) {
  const admission = kernel.options.ownerAdmission?.(work);
  if (
    !admission?.liveOffice ||
    (service === cloudMcpService &&
      (admission.person.platform !== "slack" ||
        admission.cloudMcpOffice !== admission.liveOffice)) ||
    !admission.current() ||
    !enrollmentCurrent(kernel) ||
    !validConnectorId(service)
  )
    return "unavailable";
  const owner = { person: admission.person, office: admission.liveOffice };
  const scope = officeKey({ ...owner, peer: owner.person.user });
  if (!scope) return "unavailable";
  const offer = kernel.pages.offerState(JSON.stringify([scope, service]));
  if (offer) return offer === "ready" ? "sign-in button sent" : "sign-in in progress";
  const record = ownerRecord(kernel.store, owner, service);
  if (record)
    return needsComputerConsent(owner.person, service, record.computerReads)
      ? "computer access needs confirmation"
      : "linked";
  return pendingLogin(kernel, scope, service) ?? "not linked";
}
function loginOffer(kernel: Kernel, scope: string, service: string, receipt: Enrollment) {
  const { store, options } = kernel;
  const generation = () =>
    store.db
      .prepare("SELECT version FROM generations WHERE scope=? AND family=?")
      .get(scope, service)?.version;
  const prior = generation();
  const expiresAt = options.clock() + 600000;
  const isCurrent = () => enrollmentCurrent(kernel) && generation() === prior;
  const linked = store.confirmed(scope, service);
  async function checkBinding() {
    const unavailable =
      "The previous login could not be verified. Ask the operator to check OpenConnector.";
    if (!isCurrent()) return unavailable;
    if (!linked) {
      const state = pendingLogin(kernel, scope, service);
      if (!state) return;
      if (state === "unavailable") return unavailable;
      return `A ${serviceLabel(service)} login is already in progress. Finish it in this DM.`;
    }
    if (!linked.approved) return;
    if (linked.binding[2] !== store.scopes.existing(receipt.person)) return unavailable;
    const detail = await kernel.intents.boundConnection(
      service,
      linked.account,
      AbortSignal.any([kernel.signal, AbortSignal.timeout(5000)]),
    );
    if (!detail || !linked.matchesEmail(detail.identity)) return unavailable;
    if (
      detail.status === "reauth_required" ||
      needsComputerConsent(receipt.person, service, linked.binding[5] === computerConsent)
    )
      return;
    const scopeHint = service === googleCloudService ? " " + cloudScope : "";
    return `${serviceLabel(service)} is already connected.${scopeHint} Do not request another login.`;
  }
  return {
    expiresAt,
    cloudMcp: service === cloudMcpService,
    isCurrent,
    async check() {
      if (service === cloudMcpService) return (await loginSetup(kernel, service)) ?? checkBinding();
      return (await checkBinding()) ?? loginSetup(kernel, service);
    },
    async redeem() {
      if (await loginSetup(kernel, service)) return enrollmentResponse(503);
      if ((await checkBinding()) || !isCurrent() || options.clock() >= expiresAt)
        return enrollmentResponse(410);
      const result = await replaceEnrollment(kernel, scope, service, receipt);
      if (!result || typeof result === "string") return enrollmentResponse(503);
      if (!result.isCurrent() || options.clock() >= result.expiresAt)
        return enrollmentResponse(410);
      return result.redeem();
    },
  };
}
async function requestLogin(kernel: Kernel, work: object, service: string) {
  const admission = kernel.options.ownerAdmission?.(work);
  const prompt = admission?.loginPrompt;
  if (
    !admission ||
    !prompt ||
    (service === cloudMcpService && admission.cloudMcpOffice !== prompt.office) ||
    admission.person.platform !== "slack" ||
    !admission.current() ||
    !enrollmentCurrent(kernel)
  )
    throw Error("No verified Slack login request");
  const { office, thread, occurrence } = prompt;
  const person = admission.person;
  const owner = { office, person, peer: person.user };
  const scope = officeKey(owner);
  if (!scope || !occurrence || !prompt.work) throw Error("Missing login destination");
  if (typeof service !== "string" || !validConnectorId(service))
    return "Invalid personal service name.";
  const page = loginOffer(kernel, scope, service, {
    ...owner,
    loginWork: prompt.work,
    thread,
    occurrence,
    command: "enroll",
  });
  const reason = await page.check();
  if (!admission.current() || !page.isCurrent()) throw Error("Login request is no longer current");
  if (reason) return reason;
  const name = serviceLabel(service);
  if (
    !(await kernel.pages.offer(JSON.stringify([scope, service]), page, (url) =>
      prompt.send(url, service),
    ))
  )
    return `${name} login was already requested in this DM. Do not send another prompt.`;
  return `Private ${name} sign-in button sent. Wait for the owner to confirm the account in this DM.`;
}
function mountReceipts(kernel: Kernel) {
  const { options, store } = kernel;
  options.installReceipt(async (actual) => {
    const receipt = options.readReceipt(actual);
    const scope = officeKey(receipt);
    if (
      !receipt ||
      !scope ||
      !store.current() ||
      !receipt.occurrence ||
      receipt.kind !== "direct" ||
      receipt.origin !== "own_message" ||
      !["enroll", "forget", "confirm", "usage"].includes(receipt.command)
    )
      return;
    if (kernel.signal.aborted) return issuerInterrupted;
    if (receipt.command === "usage") return usage(kernel, receipt, scope);
    const service = receipt.family;
    if (!validConnectorId(service)) return "Invalid personal service name.";
    if (
      service === cloudMcpService &&
      receipt.command !== "forget" &&
      receipt.person.platform !== "slack"
    )
      return "Google Cloud MCP requires a private Slack DM.";
    if (receipt.command === "confirm") return confirmAccount(kernel, scope, service, receipt);
    try {
      if (receipt.command === "enroll" && service === cloudMcpService) {
        const failure = await loginSetup(kernel, service);
        if (failure) return failure;
        if (!enrollmentCurrent(kernel)) return;
      } else if (receipt.command === "enroll") {
        const auth = await kernel.deployment.enrollment(service);
        if (!auth.includes("oauth2"))
          return auth.includes("api_key") || auth.includes("custom_credential")
            ? `${auth.includes("api_key") ? "API-key" : "Custom credential"} enrollment is disabled in this DM. Do not send your key. Accounts already connected in your owner scope are available through OpenConnector.`
            : "This issuer does not support OAuth login for that service. Check the service name and its setup.";
        if (!enrollmentCurrent(kernel)) return;
      }
      const result = await replaceEnrollment(kernel, scope, service, receipt);
      if (typeof result !== "object") return result;
      const url = kernel.pages.issue(result);
      return result.cloudMcp ? `${cloudMcpWarning}\n${url}` : url;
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
async function replaceEnrollment(
  kernel: Kernel,
  scope: string,
  service: string,
  receipt: Enrollment,
) {
  const { options, leases, store } = kernel;
  const { db, row, marker, scopes } = store;
  const version = randomUUID(),
    expiresAt = options.clock() + 600000;
  const enroll = receipt.command === "enroll";
  const body = JSON.stringify({
    nonce: version,
    ...receipt.person,
    ownerScope: enroll ? scopes.enroll(receipt.person) : scopes.existing(receipt.person),
    office: receipt.office,
    family: service,
    service,
    cloudMcp: service === cloudMcpService ? cloudMcpConsent : undefined,
    expiresAt,
  });
  const pending = row(scope, service, "pending");
  const candidate = row(scope, service, "confirmation");
  const linked =
    row(scope, service, "confirmed") ?? (candidate && readConfirmation(candidate.body));
  if (!linked && !pending && store.hasEnrollment(scope, service))
    throw Error("Unverified enrollment");
  const commandId = receipt.loginWork
    ? JSON.stringify(["login", service, receipt.occurrence])
    : receipt.occurrence;
  const replaced = store.applyCommand(scope, commandId, () => {
    db.prepare(
      "DELETE FROM families WHERE version=(SELECT version FROM generations WHERE scope=? AND family=?)",
    ).run(scope, service);
    db.prepare("INSERT OR REPLACE INTO generations VALUES(?,?,?)").run(scope, service, version);
    if (enroll)
      db.prepare("INSERT INTO families VALUES(?,?,?,?)").run(
        version,
        "pending",
        body,
        marker(scope, service, version, "pending", body),
      );
    return true;
  });
  if (!replaced) return;
  await invalidate(leases, scope, service);
  if (kernel.signal.aborted) return issuerInterrupted;
  if (!enroll) return unlinkReply(service, !!pending);
  if (row(scope, service, "pending")?.version !== version) return;
  return preparePage(kernel, body, scope, {
    platform: receipt.person.platform,
    installation: receipt.person.installation,
    office: receipt.office,
    peer: receipt.peer,
    thread: receipt.thread,
    githubWork: service === "github" ? receipt.loginWork : undefined,
    proactive: service !== "github" && receipt.loginWork ? true : undefined,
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
  if (destination.proactive || destination.githubWork)
    return `${serviceLabel(family)} login expired. Ask for a fresh sign-in button in this DM.`;
  const login = loginCommand(destination.platform);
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
    if (
      !currentGeneration() ||
      (service === cloudMcpService && intent.cloudMcp !== cloudMcpConsent)
    ) {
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
      await requestOwnerConfirmation(kernel, scope, intent, detail, app.expiresAt);
    } else {
      store.consents.forget(nonce);
    }
  }
  if (expired && !reopening) await kernel.outbox.retry();
}
function pollEnrollments(kernel: Kernel) {
  const { db, row } = kernel.store;
  const { intents } = kernel;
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
      const intent = readIntent(expected.body);
      if (!intent) continue;
      const progress = async (status: PollStatus) => {
        const target = kernel.notices.get(expected.version);
        if (
          !target ||
          kernel.signal.aborted ||
          row(scope, family, "pending")?.version !== expected.version ||
          target.lastStatus === status
        )
          return;
        const retry =
          target.destination.proactive || target.destination.githubWork
            ? "Ask for a fresh sign-in button in this DM."
            : "Start /login again if you want to connect.";
        const text = {
          denied: `Login was denied or cancelled. ${retry}`,
          expired: expiredLogin(target.destination, family),
          unavailable:
            "The login provider is temporarily unavailable. I will retry the status check; do not submit your credentials again.",
          waiting: "Waiting for provider consent. Complete the pending login in your browser.",
          unverified: `I could not verify the provider account. Nothing was activated. ${retry}`,
        }[status];
        if (status === "waiting" || status === "unavailable") {
          kernel.store.notices.enqueue(randomUUID(), target.destination, text);
          target.lastStatus = status;
        } else finishConsent(kernel, expected.version, target.destination, text);
        await kernel.outbox.retry();
      };
      const app = await intents.bind(intent).poll();
      if (!app) continue;
      const connection =
        !app.status && (await intents.connection(app.id, intent.service, intent.ownerScope));
      if (!connection) {
        await progress(app.status ?? "unverified");
        continue;
      }
      await requestOwnerConfirmation(
        kernel,
        scope,
        { ...intent, family, nonce: expected.version },
        connection,
        app.expiresAt,
      );
    }
  };
}

const requiresPersonalLogin = new Set([
  cloudMcpService,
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
    if (signal.aborted || !current() || !validConnectorId(service)) return;
    const record = store.confirmed(key, service);
    if (
      !record?.approved ||
      (service === cloudMcpService
        ? admission.cloudMcpOffice !== reconnect.office
        : record.binding.length !== 4)
    )
      return;
    const { binding } = record;
    if (alias !== undefined && alias !== binding[1]) return;
    const valid = () =>
      !signal.aborted &&
      current() &&
      store.scopes.existing(person) === binding[2] &&
      store.row(key, service, "confirmed")?.version === record.version;
    if (!valid()) return;
    const detail = await intents.boundConnection(service, record.account, signal);
    if (detail?.status !== "reauth_required" || !record.matchesEmail(detail.identity) || !valid())
      return;
    const filter = service === cloudMcpService ? service : undefined;
    if ((await kernel.deployment.localOAuthServices(signal, filter)).includes(service) && valid())
      await reconnect.send(service, valid);
  };
}
function ownerEnrollments(store: Kernel["store"], owner: Owner) {
  return store.db
    .prepare(
      `SELECT scope,family,phase FROM generations LEFT JOIN families USING(version) WHERE json_extract(scope,'$[0]')=? AND json_extract(scope,'$[1]')=? AND json_extract(scope,'$[2]')=?`,
    )
    .all(owner.platform, owner.installation, owner.user);
}

function endedEnrollment(kernel: Kernel, scope: string, family: string, phase: unknown) {
  if (phase !== "pending" && phase !== "confirmation") return false;
  const signed = kernel.store.row(scope, family, phase);
  if (!signed || kernel.store.consents.has(signed.version)) return false;
  if (phase === "pending") return !!readIntent(signed.body);
  const approval = readConfirmation(signed.body);
  return !!approval && kernel.options.clock() >= approval.until;
}

async function cloudMcpConfigured(kernel: Kernel, signal: AbortSignal) {
  if (!kernel.deployment.accountBindings) return false;
  const enabled = await kernel.deployment
    .localOAuthServices(signal, cloudMcpService)
    .catch(() => undefined);
  return enabled?.includes(cloudMcpService) === true;
}

function confirmedApps(
  kernel: Kernel,
  { person: owner, cloudMcpOffice }: OwnerAdmission,
  scope: string,
): Parameters<typeof bindOwnerMcp>[4] {
  const cloudMcpScope =
    owner.platform === "slack" && cloudMcpOffice
      ? officeKey({ person: owner, peer: owner.user, office: cloudMcpOffice })
      : undefined;
  const { store, intents } = kernel;
  return async (apps, checkSignal, check) => {
    if (store.consents.pendingFor(owner)) return;
    const ids = new Map<
      string,
      { service: string; accountId: string; alias: string } | undefined
    >();
    const managed = new Set(requiresPersonalLogin);
    const ended = new Set<string>();
    const deadline = AbortSignal.any([checkSignal, AbortSignal.timeout(10_000)]);
    for (const r of ownerEnrollments(store, owner)) {
      if (typeof r.family !== "string") return;
      managed.add(r.family);
      if (r.phase === null) continue;
      if (typeof r.scope !== "string") return;
      if (r.phase !== "confirmed") {
        if (!endedEnrollment(kernel, r.scope, r.family, r.phase)) return;
        ended.add(r.family);
        continue;
      }
      const record = store.confirmed(r.scope, r.family);
      if (!record || record.binding[2] !== scope) return;
      const [id, alias, , principal] = record.binding;
      ids.set(id, undefined);
      if (r.family === googleCloudService) continue;
      const cloudMcp = r.family === cloudMcpService;
      if (cloudMcp && (r.scope !== cloudMcpScope || !record.approved)) continue;
      if (!cloudMcp && record.binding.length !== 4) return;
      const app = apps.find((item) => item.id === id && item.service === r.family);
      if (!app) continue;
      if (cloudMcp && !(await cloudMcpConfigured(kernel, deadline))) continue;
      if (app.alias !== undefined && app.alias !== alias) return;
      const expected = check?.(r.family, record.account);
      if (expected === "mismatch") return;
      const detail = await intents.boundConnection(r.family, record.account, deadline);
      if (!detail || (detail.status !== "active" && expected !== "reauth")) continue;
      if (!record.matchesEmail(detail.identity)) continue;
      if (store.row(r.scope, r.family, "confirmed")?.version !== record.version) return;
      ids.set(id, { service: r.family, accountId: principal, alias });
    }
    return apps.flatMap<OwnerConnection>(({ id, service }) => {
      if (service === googleCloudService || ended.has(service)) return [];
      const binding = ids.get(id);
      if ((managed.has(service) || ids.has(id)) && binding?.service !== service) return [];
      return [
        binding && requiresPersonalLogin.has(service)
          ? { connectionId: id, accountId: binding.accountId, alias: binding.alias }
          : binding && service === "github"
            ? { connectionId: id, githubAlias: binding.alias }
            : id,
      ];
    });
  };
}

function mountOwnerMcp(kernel: Kernel) {
  const { options, store, deployment, leases, signal } = kernel;
  return async (work: object) => {
    const admission = options.ownerAdmission?.(work);
    if (!admission?.current() || signal.aborted) return;
    const owner = admission.person;
    const existing = store.scopes.existing(owner);
    if (!existing && ownerEnrollments(store, owner).length) return;
    const scope = existing ?? store.scopes.enroll(owner);
    const controller = new AbortController();
    const stop = AbortSignal.any([signal, controller.signal]);
    const current = () =>
      !stop.aborted &&
      admission.current() &&
      store.current() &&
      store.scopes.existing(owner) === scope;
    const confirmed = confirmedApps(kernel, admission, scope);
    if (!current()) return;
    const key = JSON.stringify(["owner-mcp", owner.platform, owner.installation, owner.user]);
    const track = reserveLease(leases, key);
    let refusal: AccountPinRefused | undefined;
    const mint = bindOwnerMcp(deployment, scope, current, stop, confirmed).catch(
      (error: unknown) => {
        if (!(error instanceof AccountPinRefused)) throw error;
        refusal = error;
        return undefined;
      },
    );
    let closing: Promise<void> | undefined;
    const revoke = () => {
      controller.abort();
      return (closing ??= mint.then((h) => h?.revoke()).finally(untrack));
    };
    const untrack = track({ kind: "owner-mcp", revoke });
    admission.onClose(revoke);
    const handle = await mint;
    if (!handle || !current()) {
      await revoke();
      if (refusal) throw refusal;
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
function ownerRecord(store: Kernel["store"], { person, office }: OwnerOffice, service: string) {
  const scope = officeKey({ person, peer: person.user, office });
  if (!scope) return;
  const record = store.confirmed(scope, service);
  if (
    !record?.approved ||
    (service === googleCloudService
      ? record.binding.length < 5
      : service !== cloudMcpService && record.binding.length !== 4)
  )
    return;
  const [id, alias, ownerScope, principal, proof] = record.binding;
  if (ownerScope !== store.scopes.existing(person)) return;
  return {
    scope,
    version: record.version,
    proof,
    computerReads: record.binding[5] === computerConsent,
    connection: { id, alias, scope: ownerScope, principal, service },
  };
}
type CloudGuard = Omit<Parameters<typeof forwardCloudRead>[0], "name">;
interface CloudLease {
  admission: Pick<OwnerAdmission, "person" | "current"> & Partial<Pick<OwnerAdmission, "onClose">>;
  beforeSend?(): Promise<boolean>;
  found: NonNullable<ReturnType<typeof ownerRecord>>;
  signal: AbortSignal;
}
function currentCloudBinding(store: Kernel["store"], person: Owner, found: CloudLease["found"]) {
  return (
    store.current() &&
    !store.consents.pendingFor(person) &&
    store.scopes.existing(person) === found.connection.scope &&
    store.row(found.scope, googleCloudService, "confirmed")?.version === found.version
  );
}
async function verifyCloudConnection(
  kernel: Kernel,
  found: CloudLease["found"],
  signal: AbortSignal,
) {
  const { scope, version, proof, connection } = found;
  const detail = await kernel.intents.connection(
    connection.id,
    googleCloudService,
    connection.scope,
    signal,
  );
  return (
    detail?.principal === connection.principal &&
    detail.alias === connection.alias &&
    !!detail.identity &&
    kernel.store.marker(scope, googleCloudService, version, "verified-email", detail.identity) ===
      proof
  );
}
async function withCloudLease<T>(
  kernel: Kernel,
  request: CloudLease & ({ kind: "download" } | { kind: "cloud-read"; current(): boolean }),
  forward: (guard: CloudGuard) => Promise<T>,
) {
  const service = googleCloudService;
  const { store, leases, signal, deployment } = kernel;
  const { kind, admission, found } = request;
  const { scope, connection } = found;
  const { id, scope: ownerScope, principal } = connection;
  const key = JSON.stringify([scope, service]);
  const controller = new AbortController();
  const lifetime = AbortSignal.any([controller.signal, request.signal, signal]);
  const current = () =>
    !lifetime.aborted &&
    admission.current() &&
    (request.kind === "download" || request.current()) &&
    currentCloudBinding(store, admission.person, found);
  let revoke: (() => Promise<void>) | undefined;
  const detach = admission.onClose?.(async () => {
    controller.abort();
    await revoke?.();
  });
  try {
    const result = await forward({
      deployment,
      connection: { service, id, scope: ownerScope, principal },
      signal: lifetime,
      current,
      async verify(scopeToCheck, idToCheck) {
        if (scopeToCheck !== ownerScope || idToCheck !== id || !current()) return false;
        if (!(await verifyCloudConnection(kernel, found, lifetime)) || !current()) return false;
        return !request.beforeSend || ((await request.beforeSend()) && current());
      },
      trackRevoke(remove) {
        revoke = remove;
        const untrack = reserveLease(leases, key)({ kind, revoke: remove });
        return () => {
          revoke = undefined;
          untrack();
        };
      },
    });
    if (!current()) throw Error(kind === "cloud-read" ? "Cloud read retired" : "Download retired");
    return result;
  } finally {
    detach?.();
  }
}
function grantPeerCheck(computer: ComputerAdmission) {
  let checking: Promise<boolean> | undefined;
  return () =>
    (checking ??= computer.verify().finally(() => {
      checking = undefined;
    }));
}
function garComputerOwners(kernel: Kernel) {
  const { options, store, deployment, leases } = kernel;
  const generations = new Map<string, Pick<GarGrant, "signal" | "current">>();
  function generation(person: Owner, found: CloudLease["found"]) {
    const { scope, version } = found;
    const previous = generations.get(version);
    if (previous) return previous;
    const controller = new AbortController();
    const signal = AbortSignal.any([kernel.signal, controller.signal]);
    const current = () => !signal.aborted && currentCloudBinding(store, person, found);
    const lifetime = { signal, current };
    generations.set(version, lifetime);
    reserveLease(
      leases,
      JSON.stringify([scope, googleCloudService]),
    )({
      kind: "download",
      async revoke() {
        controller.abort();
        generations.delete(version);
      },
    });
    return lifetime;
  }
  return (projection: object): GarOwner | undefined => {
    if (kernel.signal.aborted || !deployment.cloudDownloads) return;
    const computer = options.computerAdmission?.(projection);
    if (
      !computer ||
      computer.person.platform !== "slack" ||
      store.consents.pendingFor(computer.person)
    )
      return;
    const found = ownerRecord(store, computer, googleCloudService);
    if (!found?.computerReads) return;
    const { person } = computer;
    const { signal, current } = generation(person, found);
    return {
      async open(caller) {
        const verifyPeer = grantPeerCheck(computer);
        const opening = AbortSignal.any([signal, caller]);
        const active = () => !opening.aborted && current();
        if (!active() || !(await verifyPeer()) || !active()) return;
        if (!(await verifyCloudConnection(kernel, found, opening)) || !active()) return;
        const roots = await deployment.garRoots(opening);
        if (!roots.length || !active()) return;
        return {
          signal,
          current,
          roots,
          async download(request) {
            const { method, start, write } = request;
            const segments = [...request.segments];
            if (
              !current() ||
              segments.length < 4 ||
              !roots.includes(`https://${segments.slice(0, 3).join("/")}`)
            )
              throw Error("Unapproved download");
            return withCloudLease(
              kernel,
              {
                kind: "download",
                found,
                admission: { person, current: () => !signal.aborted },
                signal: AbortSignal.any([signal, request.signal]),
                beforeSend: async () =>
                  (await verifyPeer()) &&
                  !request.signal.aborted &&
                  current() &&
                  (await request.beforeSend()),
              },
              (guard) => forwardGarDownload({ ...guard, segments, method, start, write }),
            );
          },
        };
      },
    };
  };
}
function cloudAccess(kernel: Kernel) {
  const { options, store, signal, deployment } = kernel;
  const service = googleCloudService;
  function cloudAccount(person: Owner, office: string) {
    if (signal.aborted || store.consents.pendingFor(person)) return;
    const found = ownerRecord(store, { person, office }, service);
    if (!found) return;
    const { id, alias } = found.connection;
    return {
      account: id,
      generation: found.version,
      label: alias,
      computerReads: found.computerReads,
    };
  }
  async function readCloudRepository(
    work: object,
    name: string,
    caller: AbortSignal,
    current: () => boolean,
  ) {
    const admission = options.ownerAdmission?.(work);
    if (
      !admission?.liveOffice ||
      admission.person.platform !== "slack" ||
      signal.aborted ||
      caller.aborted ||
      !admission.current() ||
      !current()
    )
      throw Error("No Cloud read admission");
    const found = ownerRecord(
      store,
      { person: admission.person, office: admission.liveOffice },
      service,
    );
    if (!found) throw Error("Missing Cloud binding");
    return withCloudLease(
      kernel,
      { kind: "cloud-read", admission, found, signal: caller, current },
      (guard) => forwardCloudRead({ ...guard, name }),
    );
  }
  return {
    garOwnerFor: garComputerOwners(kernel),
    cloudDownloads: deployment.cloudDownloads,
    cloudReads: deployment.cloudReads,
    cloudAccount,
    readCloudRepository,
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
    read: (admission) => ownerRecord(store, admission, "github"),
    track(scope, lease) {
      const id = JSON.stringify([scope, "github"]);
      return reserveLease(leases, id)({ kind: "computer", revoke: lease.revoke });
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
function loginHandlers(kernel: Kernel) {
  return {
    loginDecision: (actual: VerifiedInteraction) => loginDecision(kernel, actual),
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
    loginState: (work: object, service: string) => loginState(kernel, work, service),
    cloudMcpConfigured: () =>
      cloudMcpConfigured(kernel, AbortSignal.any([kernel.signal, AbortSignal.timeout(3000)])),
    requestLogin: (work: object, service: string) => requestLogin(kernel, work, service),
  };
}
export async function mountPersonalVault(options: Options) {
  const store = grantStore(options);
  let cleanup = [store.close];
  try {
    const controller = new AbortController();
    const intents = openConnectionIntents(options, controller.signal);
    cleanup.unshift(intents.close);
    const deployment = await prepareOpenConnector(options);
    const kernel: Kernel = {
      options,
      store,
      intents,
      deployment,
      leases: new Map(),
      pages: enrollmentPages(options.pageOrigin, options.clock, options.issueLinkToken),
      outbox: options.connectNotices(store.notices.delivery),
      notices: new Map(),
      signal: controller.signal,
    };
    const { leases, pages, outbox } = kernel;
    cleanup = [() => controller.abort(), () => outbox.close(), store.close, intents.close];
    const computers = mountComputerBindings(kernel);
    const team = teamReads(kernel);
    await recoverConsents(kernel, true);
    await outbox.retry();
    mountReceipts(kernel);
    return Object.freeze({
      ...loginHandlers(kernel),
      readTeamGitHub: team.read,
      callTeamMetabase: team.metabase,
      openOwnerMcp: mountOwnerMcp(kernel),
      ...cloudAccess(kernel),
      githubOwnerFor: computers.ownerFor,
      handlePage: pages.handle,
      poll: pollEnrollments(kernel),
      async close() {
        controller.abort();
        pages.clear();
        kernel.notices.clear();
        outbox.close();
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
        for (const kind of ["computer", "owner-mcp", "download", "cloud-read"] as const) {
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
  } catch (error) {
    failVaultSetup(error, cleanup);
  }
}

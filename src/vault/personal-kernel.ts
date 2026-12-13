import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { createOpenConnectorSelection } from "./connector-binding.js";
import { githubComputerBindings, type ComputerAdmission } from "./github-computer-bindings.js";
import type { PublicWorkAdmission } from "./types.js";
import { bindPublicWork } from "./public-work.js";
import {
  bindPublicTopStories,
  bindOpenConnector,
  bindOwnerMcp,
  prepareOpenConnector,
  readGithubEnrollmentActor,
} from "./connector-binding/transport.js";
import { Type } from "typebox";
import { Value } from "typebox/value";

const intentSchema = Type.Object(
  {
    nonce: Type.String(),
    actorProof: Type.Optional(Type.Literal("github-user-v1")),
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
const connectionFields = [Type.String(), Type.String(), Type.String(), Type.String()] as const;
const connectionSchema = Type.Union([
  Type.Tuple([...connectionFields]),
  Type.Tuple([...connectionFields, Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })]),
]);
import { enrollmentPages, enrollmentResponse } from "./enrollment-pages.js";
import { enrollmentAuth, personalCatalog } from "./personal-catalog.js";
import { openConnectionIntents } from "./connection-intents.js";
import { enrollmentNotices } from "./enrollment-notices.js";
import type { NoticeDestination } from "./types.js";
import { consentJournal } from "./consent-journal.js";
import { ownerScopes } from "./owner-scopes.js";
import { privateDatabase } from "./private-database.js";

type Selection = ReturnType<typeof createOpenConnectorSelection<object, object>>;
type BrokerSelection = Awaited<ReturnType<Selection["port"]["select"]>>;
interface Selected {
  readonly absent?: Readonly<{ action: string; loginAvailable: boolean }>;
  readonly labels: readonly string[];
  readonly boundActions: readonly (BrokerSelection["boundActions"][number] & {
    readonly grantGeneration: string;
  })[];
}
type BrokerOptions = Parameters<typeof createOpenConnectorSelection<object, object>>[0];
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
  actions: readonly Readonly<{
    id: string;
    output?: Readonly<Record<string, "boolean" | "number" | readonly string[]>>;
  }>[];
}
interface Options extends ParametersOfJournal {
  issuerIdentity: string;
  ownerAdmission?(work: object):
    | {
        person: Owner;
        current(): boolean;
        onClose(close: () => Promise<void>): void;
      }
    | undefined;
  computerAdmission?(projection: object): ComputerAdmission | undefined;
  pageOrigin: string;
  issueLinkToken: () => string;
  journalFiles: Parameters<typeof prepareOpenConnector>[0]["journalFiles"];
  connectPublicReads?(
    install: (
      lookup: (work: object) => PublicWorkAdmission | undefined,
    ) => (work: object) => ReturnType<typeof bindPublicWork> | undefined,
  ): void;
  publicJournalFiles?: Parameters<typeof prepareOpenConnector>[0]["journalFiles"];
  signingKey: Uint8Array;
  installPrivateSelection?(
    receive: (binding: {
      action?: string;
      work: object;
      owner: Owner;
      office: string;
      current(): boolean;
      signal?: AbortSignal;
      ownsInvocation(): Promise<boolean>;
      onClose(cleanup: () => Promise<void>): void;
    }) => Promise<Selected>,
  ): void;
  connectNotices(port: ReturnType<typeof enrollmentNotices>["delivery"]): {
    hasRoute(platform: string, installation: string): boolean;
    retry(): Promise<void>;
    close(): void;
  };
  installReceipt(receive: (handle: object) => Promise<string | undefined>): void;
  readReceipt(actual: object): Receipt | undefined;
  readEffectGeneration?(effect: object): string | undefined;
  claimEffect?(
    effect: object,
    work: object,
    action: string,
    version: string,
  ): ReturnType<BrokerOptions["claimEffect"]>;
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
const empty = Object.freeze({ labels: Object.freeze([]), boundActions: Object.freeze([]) });
type ConnectorRetire = Awaited<ReturnType<typeof prepareOpenConnector>>["retire"];
interface FamilyLookup {
  db: ReturnType<typeof privateDatabase>["db"];
  catalog: Map<string, Family>;
  scopes: ReturnType<typeof ownerScopes>;
  row(scope: string, family: string, phase: string): { version: string; body: string } | undefined;
}
function ownsFamilyConnection(
  { db, catalog, scopes, row }: FamilyLookup,
  actual: Parameters<ConnectorRetire>[0],
) {
  return db
    .prepare(
      "SELECT scope,family,phase FROM generations JOIN families USING(version) WHERE phase IN ('confirmed','linked','retiring','confirmation')",
    )
    .all()
    .some((g) => {
      if (
        typeof g.scope !== "string" ||
        typeof g.family !== "string" ||
        catalog.get(g.family)?.service !== actual.service
      )
        return false;
      const linked = row(g.scope, g.family, String(g.phase));
      if (!linked) return false;
      const c: unknown =
        g.phase === "confirmation" ? JSON.parse(linked.body).binding : JSON.parse(linked.body);
      if (
        !Value.Check(connectionSchema, c) ||
        c[0] !== actual.id ||
        c[1] !== actual.alias ||
        c[2] !== actual.scope ||
        c[3] !== actual.principal
      )
        return false;
      const [platform, installation, user] = JSON.parse(g.scope);
      return scopes.existing({ platform, installation, user }) === actual.scope;
    });
}
function grantStore(options: Options) {
  const key = Buffer.from(options.signingKey);
  if (key.length < 32) throw new Error("Missing installation signing key");
  const { db, current } = privateDatabase(options.stateDir, "personal-vault.sqlite");

  const scopes = ownerScopes(db, key, options.issuerIdentity);
  const catalog = new Map<string, Family>(personalCatalog().map((f) => [f.family, f]));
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
            catalog.get(family),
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
  return {
    consents: consentJournal(db, marker),
    ownsStoredConnection: (actual: Parameters<ConnectorRetire>[0]) =>
      ownsFamilyConnection({ db, catalog, scopes, row }, actual),
    db,
    scopes,
    row,
    catalog,
    marker,
    notices: enrollmentNotices(
      db,
      () => !closed && current(),
      (version) => {
        const g = db.prepare("SELECT scope,family FROM generations WHERE version=?").get(version);
        return (
          typeof g?.scope === "string" &&
          typeof g.family === "string" &&
          row(g.scope, g.family, "confirmed")?.version === version
        );
      },
    ),
    current: () => !closed && current(),
    close() {
      closed = true;
      db.close();
      key.fill(0);
    },
  };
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
  leases: Map<string, Set<Pick<Selection, "revoke">>>;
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
async function enrollmentActor(
  kernel: Kernel,
  scope: string,
  connection: GrantCommit["connection"],
  current: () => boolean,
) {
  const id = JSON.stringify([scope, "github"]);
  const set = kernel.leases.get(id) ?? new Set<Pick<Selection, "revoke">>();
  kernel.leases.set(id, set);
  const controller = new AbortController();
  const result = readGithubEnrollmentActor(
    kernel.deployment,
    connection,
    current,
    AbortSignal.any([controller.signal, kernel.signal]),
  );
  const lease = {
    revoke: async () => {
      controller.abort();
      await result.catch(() => undefined);
    },
  };
  set.add(lease);
  try {
    return await result;
  } finally {
    set.delete(lease);
    if (!set.size && kernel.leases.get(id) === set) kernel.leases.delete(id);
  }
}
async function requestOwnerConfirmation(
  kernel: Kernel,
  { scope, family, version, expiresAt, connection }: GrantCommit,
) {
  const { db, row, marker } = kernel.store;
  const target = kernel.notices.get(version);
  if (
    kernel.deployment.fence.aborted ||
    !target ||
    row(scope, family.family, "pending")?.version !== version
  )
    return false;
  if (!kernel.outbox.hasRoute(target.destination.platform, target.destination.installation))
    return false;
  const until = Math.min(expiresAt, target.expiresAt);
  let identity = connection.identity;
  const binding: (number | string)[] = [
    connection.id,
    connection.alias,
    connection.ownerScope,
    connection.principal,
  ];
  if (family.service === "github") {
    const pending = row(scope, family.family, "pending");
    if (!pending) return false;
    const current = () =>
      row(scope, family.family, "pending")?.version === version &&
      kernel.options.clock() < until &&
      !kernel.signal.aborted;
    const actor =
      JSON.parse(pending.body).actorProof === "github-user-v1"
        ? await enrollmentActor(kernel, scope, connection, current).catch(() => undefined)
        : undefined;
    if (!current()) return false;
    if (actor) binding.push(actor);
    identity = actor ? `GitHub user ID ${actor}` : undefined;
  }
  const body = JSON.stringify({
    binding,
    until,
    identity,
    destination: target.destination,
  });
  const label = family.label ?? family.service;
  const message = identity
    ? `Provider-verified account identifier: ${identity}. Confirm this is your ${label} account. In this DM send /login confirm ${family.family} ${version}. If it is not yours, send /login forget ${family.family}.`
    : family.service === "github"
      ? "I could not verify the GitHub user ID. Nothing was activated. Send /login forget github and start a fresh login."
      : `Account connected (identity not reported) for ${label}. Personal access is not active; send /login forget ${family.family} and reconnect with a verifiable account.`;
  db.exec("BEGIN IMMEDIATE");
  try {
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
    kernel.store.notices.enqueue(randomUUID(), target.destination, message);
    kernel.store.consents.forget(version);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  kernel.notices.delete(version);
  await kernel.outbox.retry();
  return !kernel.deployment.fence.aborted;
}
const serviceUnavailable =
  "Account connected, but this service is not usable here yet. Ask the operator to check the approved action before confirming again.";
async function confirmAccount(kernel: Kernel, scope: string, family: Family, receipt: Receipt) {
  const { store, deployment } = kernel;
  const prior = store.row(scope, family.family, "confirmation");
  const unavailable = "No matching account confirmation is pending in this DM. Start /login again.";
  if (deployment.fence.aborted || !prior || prior.version !== receipt.confirmation)
    return unavailable;
  const { binding, until, destination, identity } = JSON.parse(prior.body);
  if (
    !Value.Check(connectionSchema, binding) ||
    typeof identity !== "string" ||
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
    (family.service === "github"
      ? binding.length !== 5 || identity !== `GitHub user ID ${binding[4]}`
      : detail.identity !== identity) ||
    deployment.fence.aborted ||
    store.row(scope, family.family, "confirmation")?.version !== prior.version ||
    kernel.options.clock() >= until
  )
    return unavailable;
  const action = family.actions[0];
  if (!action) return unavailable;
  const currentGrant = () =>
    store.row(scope, family.family, "confirmation")?.version === prior.version &&
    !deployment.fence.aborted &&
    kernel.options.clock() < until
      ? {
          version: prior.version,
          ownerScope,
          connectionIds: [id],
          actions: [{ id: action.id, connectionId: id, connectionName: alias }],
        }
      : undefined;
  try {
    if (
      family.service === "github" &&
      (await enrollmentActor(kernel, scope, detail, () => !!currentGrant())) !== binding[4]
    )
      return unavailable;
    const probe = await bindOpenConnector({ deployment, currentGrant });
    if (!probe) return unavailable;
    try {
      if (!(await probe.available(action.id))) return serviceUnavailable;
    } finally {
      await probe.revoke();
    }
  } catch {
    return deployment.fence.aborted ? issuerInterrupted : serviceUnavailable;
  }
  if (!currentGrant()) return unavailable;
  const body = JSON.stringify(binding);
  store.db.exec("BEGIN IMMEDIATE");
  try {
    if (
      !store.db
        .prepare("INSERT OR IGNORE INTO commands VALUES(?)")
        .run(JSON.stringify([scope, receipt.occurrence])).changes
    ) {
      store.db.exec("ROLLBACK");
      return;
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
      return;
    }
    store.notices.enqueue(
      `ready:${prior.version}`,
      destination,
      `Connected to ${family.label ?? family.service} as ${identity}.`,
    );
    store.db.exec("COMMIT");
  } catch (error) {
    store.db.exec("ROLLBACK");
    throw error;
  }
  await kernel.outbox.retry();
  return undefined;
}
async function issuePage(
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
  if (enrollmentAuth(family.service) !== "oauth2") return;
  const isCurrent = () =>
    !kernel.deployment.fence.aborted &&
    kernel.store.row(scope, family.family, "pending")?.version === nonce;
  if (!isCurrent()) return;
  kernel.store.consents.record(scope, { intent: parsed, destination, redeemed: false });
  const link = await intent.start();
  if (!isCurrent())
    return kernel.deployment.fence.aborted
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
  return kernel.pages.issue({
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
  });
}
async function retireFamily(
  store: Kernel["store"],
  deployment: Kernel["deployment"],
  scope: string,
  family: string,
) {
  const record = store.row(scope, family, "retiring"),
    service = store.catalog.get(family)?.service;
  if (!record || !service) throw Error("Unverified connection retirement");
  const c: unknown = JSON.parse(record.body);
  if (!Value.Check(connectionSchema, c)) throw Error("Invalid connection retirement");
  await deployment.retire({ id: c[0], alias: c[1], scope: c[2], principal: c[3], service });
  store.db.prepare("DELETE FROM families WHERE version=? AND phase='retiring'").run(record.version);
}
function mountReceipts(kernel: Kernel) {
  const {
    options,
    store: { current, catalog },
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
      !["enroll", "forget", "confirm"].includes(receipt.command)
    )
      return;
    if (kernel.deployment.fence.aborted) return issuerInterrupted;
    const family = catalog.get(receipt.family);
    if (!family)
      return `Unsupported personal service. In this DM use /login with one of: ${[...catalog.keys()].join(", ")}.`;
    if (receipt.command === "enroll" && enrollmentAuth(family.service) === "api_key")
      return "API-key enrollment is disabled because a lost issuer acknowledgement cannot be recovered. Do not send your key. Ask the operator about supported OAuth services.";
    if (receipt.command === "confirm") return confirmAccount(kernel, scope, family, receipt);
    try {
      return await replaceEnrollment(kernel, scope, family, receipt);
    } catch {
      return "Account setup or disconnect could not be confirmed. Do not retry a write. Ask the installation operator to reconcile the connection.";
    }
  });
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
    actorProof: family.service === "github" ? "github-user-v1" : undefined,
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
  if (row(scope, family.family, "retiring"))
    return "Disconnect is pending. Do not retry a write; ask the installation operator to verify retirement.";
  const pending = row(scope, family.family, "pending");
  const candidate = row(scope, family.family, "confirmation");
  const linked =
    row(scope, family.family, "confirmed") ??
    row(scope, family.family, "linked") ??
    (candidate && {
      version: candidate.version,
      body: JSON.stringify(JSON.parse(candidate.body).binding),
    });
  db.exec("BEGIN IMMEDIATE");
  try {
    if (
      !db
        .prepare("INSERT OR IGNORE INTO commands VALUES(?)")
        .run(JSON.stringify([scope, receipt.occurrence])).changes
    ) {
      db.exec("ROLLBACK");
      return;
    }
    if (linked) {
      db.prepare("UPDATE families SET phase='retiring',body=?,marker=? WHERE version=?").run(
        linked.body,
        marker(scope, family.family, linked.version, "retiring", linked.body),
        linked.version,
      );
      db.exec("COMMIT");
      await invalidate(leases, scope, family.family);
      await retireFamily(kernel.store, kernel.deployment, scope, family.family);
      db.exec("BEGIN IMMEDIATE");
      const g = db
        .prepare("SELECT version FROM generations WHERE scope=? AND family=?")
        .get(scope, family.family);
      if (g?.version !== linked.version) {
        db.exec("ROLLBACK");
        return;
      }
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
    db.exec("COMMIT");
  } catch (e) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw e;
  }
  await invalidate(leases, scope, family.family);
  if (!enroll && !linked && !pending)
    return `No personal connection is enrolled for ${family.family} in this DM. Use /login ${family.family} to connect.`;
  if (!enroll)
    return `Personal ${family.family} access is disconnected in this DM. Use /login ${family.family} to reconnect.`;
  if (row(scope, family.family, "pending")?.version !== version) return;
  return issuePage(kernel, body, scope, family, {
    platform: receipt.person.platform,
    installation: receipt.person.installation,
    office: receipt.office,
    peer: receipt.peer,
    thread: receipt.thread,
    occurrence: receipt.occurrence,
  });
}
async function recoverConsents(kernel: Kernel, reopening: boolean) {
  const { store, intents, deployment } = kernel;
  for (const { scope, intent, destination, redeemed } of store.consents.entries()) {
    if (!store.current() || deployment.fence.aborted) return;
    const { nonce, family, expiresAt, service, ownerScope } = intent;
    const pending = () =>
      store.row(scope, family, "pending")?.version === nonce && kernel.options.clock() < expiresAt;
    if (!reopening && pending()) continue;
    const app = await intents.bind(intent).completion();
    if (!store.current() || deployment.fence.aborted) return;
    if (redeemed && pending()) kernel.notices.set(nonce, { destination, expiresAt });
    if (!app) continue;
    if (app.terminal) {
      store.consents.forget(nonce);
      continue;
    }
    const detail = await intents.connection(app.id, service, ownerScope);
    if (!detail || !store.current() || deployment.fence.aborted) continue;
    if (redeemed && pending() && kernel.options.clock() < app.expiresAt) {
      const policy = store.catalog.get(family);
      if (policy)
        await requestOwnerConfirmation(kernel, {
          scope,
          family: policy,
          version: nonce,
          expiresAt: Math.min(expiresAt, app.expiresAt),
          connection: detail,
        });
    } else {
      await deployment.retire({
        scope: ownerScope,
        id: app.id,
        alias: detail.alias,
        principal: detail.principal,
        service,
      });
      store.consents.forget(nonce);
    }
  }
}
function pollEnrollments(kernel: Kernel) {
  const {
    store: { db, row, current, catalog },
    intents,
  } = kernel;
  return async function poll() {
    if (kernel.deployment.fence.aborted || !current()) return;
    await recoverConsents(kernel, false);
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
          kernel.deployment.fence.aborted ||
          row(scope, family, "pending")?.version !== expected.version ||
          target.lastStatus === status
        )
          return;
        const text = {
          denied: "Login was denied or cancelled. Start /login again if you want to connect.",
          expired: "Login expired. Start /login again for a fresh link.",
          unavailable:
            "The login provider is temporarily unavailable. I will retry the status check; do not submit your credentials again.",
          waiting: "Waiting for provider consent. Complete the pending login in your browser.",
          unverified:
            "I could not verify the provider account. Nothing was activated; try /login again or contact the operator.",
        }[status];
        kernel.store.notices.enqueue(randomUUID(), target.destination, text);
        target.lastStatus = status;
        if (status !== "waiting" && status !== "unavailable")
          kernel.notices.delete(expected.version);
        await kernel.outbox.retry();
      };
      const app = await intents.bind(intent).poll();
      if (!app) continue;
      if (app.status) {
        await progress(app.status);
        continue;
      }
      const connection = await intents.connection(app.id, intent.service, intent.ownerScope);
      const policy = catalog.get(family);
      if (!connection || !policy) {
        await progress("unverified");
        continue;
      }
      await requestOwnerConfirmation(kernel, {
        scope,
        family: policy,
        version: expected.version,
        expiresAt: Math.min(intent.expiresAt, app.expiresAt),
        connection,
      });
    }
  };
}
function selectionFamilies(store: Kernel["store"], scope: string, action?: string) {
  const families = [...store.catalog.values()].filter(
    (f) => !action || f.actions.some((a) => a.id === action),
  );
  const family = families.length === 1 ? families[0] : undefined;
  const absent =
    action &&
    family &&
    !store.db
      .prepare("SELECT 1 FROM generations JOIN families USING(version) WHERE scope=? AND family=?")
      .get(scope, family.family)
      ? Object.freeze({ action, loginAvailable: enrollmentAuth(family.service) === "oauth2" })
      : undefined;
  return { families, absent };
}
function mountInvocations({ options, store, intents, deployment, leases }: Kernel) {
  const { row, current, scopes } = store;
  options.installPrivateSelection?.(async (binding) => {
    const { work, owner, office } = binding;
    const scope = officeKey({ person: owner, office, peer: owner.user });
    const live = () => current() && binding.current() && !deployment.fence.aborted;
    if (!scope || !live() || !(await binding.ownsInvocation()) || !live()) return empty;
    const { families, absent } = selectionFamilies(store, scope, binding.action);
    if (absent) return Object.freeze({ ...empty, absent });
    const ownerScope = scopes.existing(owner);
    const actions = [];
    for (const family of families) {
      const record = row(scope, family.family, "confirmed");
      if (!record || !ownerScope) continue;
      const connection: unknown = JSON.parse(record.body);
      if (!Value.Check(connectionSchema, connection)) continue;
      const [connectionId, connectionName, pinnedScope, principal] = connection;
      if (pinnedScope !== ownerScope) continue;
      const detail = await intents.connection(
        connectionId,
        family.service,
        ownerScope,
        binding.signal,
      );
      if (!detail || detail.alias !== connectionName || detail.principal !== principal || !live())
        continue;
      const grant = {
        ownerScope,
        version: record.version,
        connectionIds: [connectionId],
        actions: family.actions.map((a) => ({ ...a, connectionId, connectionName })),
      };
      const lease = createOpenConnectorSelection({
        signal: binding.signal,
        deployment,
        work,
        currentGrant: () =>
          live() && row(scope, family.family, "confirmed")?.version === grant.version
            ? grant
            : undefined,
        claimEffect: (effect, action, version) => {
          const pinned = options.readEffectGeneration?.(effect);
          if (
            !pinned ||
            !live() ||
            pinned !== version ||
            pinned !== record.version ||
            pinned !== row(scope, family.family, "confirmed")?.version
          )
            return;
          return options.claimEffect?.(effect, work, action, version);
        },
      });
      const id = JSON.stringify([scope, family.family]);
      let set = leases.get(id);
      if (!set) {
        set = new Set();
        leases.set(id, set);
      }
      set.add(lease);
      binding.onClose(async () => {
        await lease.revoke();
        set.delete(lease);
        if (!set.size && leases.get(id) === set) leases.delete(id);
      });
      try {
        const selected = await lease.port.select(work);
        for (const action of selected.boundActions)
          actions.push(
            Object.freeze(
              Object.defineProperty(
                {
                  grantGeneration: record.version,
                  label: action.label,
                  invoke: async (effect: object, signal?: AbortSignal) =>
                    (await binding.ownsInvocation()) && live()
                      ? action.invoke(effect, signal)
                      : {
                          outcome: "denied" as const,
                          reason: "stale" as const,
                          text: "Work no longer authorized",
                        },
                },
                "grantGeneration",
                { enumerable: false },
              ),
            ),
          );
      } catch {
        await lease.revoke();
        set.delete(lease);
      }
    }
    if (!live()) return empty;
    return Object.freeze({
      labels: Object.freeze(actions.map((a) => a.label)),
      boundActions: Object.freeze(actions),
    });
  });
}
function mountOwnerMcp({ options, store, deployment, leases, signal }: Kernel) {
  return async (work: object) => {
    const admission = options.ownerAdmission?.(work);
    if (!admission?.current() || signal.aborted || deployment.fence.aborted) return;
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
    const stop = AbortSignal.any([signal, controller.signal, deployment.fence]);
    // The issuer-wide inventory may legitimately include a connection awaiting
    // DM confirmation. An unrestricted scope token must never include that row.
    const current = () =>
      !stop.aborted &&
      admission.current() &&
      store.current() &&
      store.scopes.existing(owner) === scope;
    const confirmed = (storedIds: readonly string[]) => {
      if (store.consents.entries().some(({ intent }) => intent.ownerScope === scope)) return false;
      const ids = new Set<string>();
      for (const r of ownerRows()) {
        if (r.phase === null) continue; // a completed forget leaves a generation tombstone
        if (typeof r.scope !== "string" || typeof r.family !== "string" || r.phase !== "confirmed")
          return false;
        const record = store.row(r.scope, r.family, "confirmed");
        const c: unknown = record && JSON.parse(record.body);
        if (!Value.Check(connectionSchema, c) || c[2] !== scope) return false;
        ids.add(c[0]);
      }
      return storedIds.length === ids.size && storedIds.every((id) => ids.has(id));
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
    const lease = { revoke };
    set.add(lease);
    admission.onClose(revoke);
    const handle = await mint;
    if (!handle || !current()) {
      await revoke();
      return;
    }
    return {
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
      set.add(lease);
      return () => {
        set.delete(lease);
        if (!set.size && leases.get(id) === set) leases.delete(id);
      };
    },
  });
}
function mountPublicReads(
  deployment: Kernel["deployment"],
  closed: AbortSignal,
  connect: Options["connectPublicReads"],
) {
  const pending = new Set<Promise<readonly number[]>>();
  connect?.((lookup) => (actual) => {
    const admitted = lookup(actual);
    if (!admitted || !admitted.current() || closed.aborted) return;
    const signal = admitted.signal ? AbortSignal.any([closed, admitted.signal]) : closed;
    const work = {
      signal,
      current: () => !signal.aborted && !deployment.fence.aborted && admitted.current(),
      verify: admitted.verify,
    };
    const bound = bindPublicWork(work.current, () => bindPublicTopStories(deployment, work));
    return {
      publicActions: () => ({
        async topStoryIds() {
          if (arguments.length || !work.current()) throw Error("Public read unavailable");
          const operation = Promise.resolve().then(() => bound.publicActions().topStoryIds());
          pending.add(operation);
          try {
            return await operation;
          } finally {
            pending.delete(operation);
          }
        },
      }),
    };
  });
  return async () => {
    await Promise.allSettled(pending);
    deployment.assertPublicRetired();
  };
}
async function resumeRetirements(store: Kernel["store"], deployment: Kernel["deployment"]) {
  for (const r of store.db
    .prepare(
      "SELECT scope,family FROM generations JOIN families USING(version) WHERE phase='retiring'",
    )
    .all()) {
    await retireFamily(store, deployment, String(r.scope), String(r.family));
  }
}
function interruptEnrollment(kernel: Kernel) {
  kernel.pages.clear();
  kernel.outbox.close();
  try {
    kernel.store.notices.interrupt(kernel.notices.values(), issuerInterrupted);
    kernel.outbox = kernel.options.connectNotices(kernel.store.notices.delivery);
    void kernel.outbox.retry().catch(() => {});
  } finally {
    kernel.notices.clear();
  }
}
export async function mountPersonalVault(options: Options) {
  const store = grantStore(options);
  const controller = new AbortController();
  const intents = openConnectionIntents(options, controller.signal);
  const deployment = await prepareOpenConnector({
    ...options,
    async ownsStoredConnection(record) {
      if (store.ownsStoredConnection(record)) return true;
      for (const { intent } of store.consents.entries()) {
        if (
          intent.ownerScope !== record.scope ||
          intent.service !== record.service ||
          store.scopes.existing(intent) !== record.scope
        )
          continue;
        const app = await intents.bind(intent).completion();
        if (app?.id !== record.id) continue;
        const detail = await intents.connection(record.id, record.service, record.scope);
        if (detail?.alias === record.alias && detail.principal === record.principal) return true;
      }
      return false;
    },
  }).catch((error: unknown) => {
    intents.close();
    store.close();
    if (error instanceof Error && error.message === "OpenConnector has unknown stored connections")
      throw Error(
        "OpenConnector has unknown stored connections. Keep intake stopped; follow docs/testing/unattributed-connection.md.",
      );
    throw error;
  });
  try {
    await resumeRetirements(store, deployment);
  } catch (error) {
    controller.abort();
    intents.close();
    store.close();
    throw error;
  }

  const leases: Kernel["leases"] = new Map();
  const pages = enrollmentPages(options.pageOrigin, options.clock, options.issueLinkToken);
  const notices: Kernel["notices"] = new Map();
  const outbox = options.connectNotices(store.notices.delivery);
  const kernel = {
    options,
    store,
    intents,
    deployment,
    leases,
    pages,
    notices,
    outbox,
    signal: controller.signal,
  };
  const computers = mountComputerBindings(kernel);
  function onFence() {
    controller.abort();
    interruptEnrollment(kernel);
  }
  deployment.fence.addEventListener("abort", onFence, { once: true });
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
  mountInvocations(kernel);
  const drainPublic = mountPublicReads(deployment, controller.signal, options.connectPublicReads);
  return Object.freeze({
    openOwnerMcp: mountOwnerMcp(kernel),
    githubOwnerFor: computers.ownerFor,
    fence: deployment.fence,
    handlePage: pages.handle,
    poll: pollEnrollments(kernel),
    async close() {
      controller.abort();
      deployment.fence.removeEventListener("abort", onFence);
      pages.clear();
      notices.clear();
      kernel.outbox.close();
      try {
        await drainPublic();
      } finally {
        await computers.close();
        store.close();
        await Promise.all(
          [...leases.values()].flatMap((set) => [...set].map((lease) => lease.revoke())),
        );
        leases.clear();
        intents.close();
      }
    },
  });
}

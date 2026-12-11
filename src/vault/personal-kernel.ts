import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { createOpenConnectorSelection } from "./connector-binding.js";
import { prepareOpenConnector } from "./connector-binding/transport.js";
import { Type } from "typebox";
import { Value } from "typebox/value";

const intentSchema = Type.Object(
  {
    nonce: Type.String(),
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
const connectionSchema = Type.Tuple([Type.String(), Type.String()]);
import { openConnectionIntents } from "./connection-intents.js";
import { privateDatabase } from "./private-database.js";

type Selection = ReturnType<typeof createOpenConnectorSelection<object, object>>;
type Selected = Awaited<ReturnType<Selection["port"]["select"]>>;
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
  kind: string;
  origin: string;
  occurrence: string;
  family: string;
  command: string;
}
interface Family {
  family: string;
  service: string;
  actions: readonly Readonly<{
    id: string;
    output?: Readonly<Record<string, "boolean" | "number" | readonly string[]>>;
  }>[];
}
interface Options extends ParametersOfJournal {
  journalFiles: Parameters<typeof prepareOpenConnector>[0]["journalFiles"];
  signingKey: Uint8Array;
  catalog: readonly Family[];
  onWorkClose(work: object, cleanup: () => Promise<void>): void;
  installReceipt(receive: (handle: object) => Promise<string | undefined>): void;
  readReceipt(actual: object): Receipt | undefined;
  installInvocation(receive: (actual: object) => Promise<Selected>): void;
  invocationWork(actual: object): object | undefined;
  registeredWork(work: object): Scope | undefined;
  ownsTask(actual: object, work: object): Promise<boolean>;
  claimEffect(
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
const empty = Object.freeze({ labels: Object.freeze([]), boundActions: Object.freeze([]) });
function grantStore(options: Options) {
  const key = Buffer.from(options.signingKey);
  if (key.length < 32) throw new Error("Missing installation signing key");
  const { db, current } = privateDatabase(options.stateDir, "personal-vault.sqlite");

  const catalog = new Map(structuredClone(options.catalog).map((f) => [f.family, f]));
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
    db,
    row,
    catalog,
    marker,
    current: () => !closed && current(),
    close() {
      closed = true;
      db.close();
      key.fill(0);
    },
  };
}
interface Kernel {
  options: Options;
  intents: ReturnType<typeof openConnectionIntents>;
  store: ReturnType<typeof grantStore>;
  deployment: Awaited<ReturnType<typeof prepareOpenConnector>>;
  leases: Map<string, Set<Selection>>;
}
async function invalidate(leases: Kernel["leases"], scope: string, family: string) {
  const id = JSON.stringify([scope, family]);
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
function mountReceipts({
  options,
  store: { db, catalog, marker, row, current },
  leases,
  intents,
}: Kernel) {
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
      !["enroll", "forget"].includes(receipt.command)
    )
      return;
    const family = catalog.get(receipt.family);
    if (!family) return;
    const version = randomUUID(),
      expiresAt = options.clock() + 600000;
    const body = JSON.stringify({
      nonce: version,
      ...receipt.person,
      office: receipt.office,
      family: family.family,
      service: family.service,
      expiresAt,
    });
    const enroll = receipt.command === "enroll";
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
      db.exec("ROLLBACK");
      throw e;
    }
    await invalidate(leases, scope, family.family);
    if (!enroll || row(scope, family.family, "pending")?.version !== version) return;
    const link = await intents.bind(JSON.parse(body)).start();
    return row(scope, family.family, "pending")?.version === version ? link : undefined;
  });
}
function pollEnrollments({ store: { db, row, marker, current }, intents, options }: Kernel) {
  return async function poll() {
    if (!current()) return;
    for (const entry of db
      .prepare(
        "SELECT scope,family FROM generations JOIN families USING(version) WHERE phase='pending'",
      )
      .all()) {
      const { scope, family } = entry;
      if (typeof scope !== "string" || typeof family !== "string") continue;
      const expected = row(scope, family, "pending");
      if (!expected) continue;
      const intent: unknown = JSON.parse(expected.body);
      if (!Value.Check(intentSchema, intent)) continue;
      const app = await intents.bind(intent).poll();
      if (!app) continue;
      const alias = await intents.connection(app.id, intent.service);
      if (!alias || row(scope, family, "pending")?.version !== expected.version) continue;
      const body = JSON.stringify([app.id, alias]);
      db.prepare(
        "UPDATE families SET phase='linked',body=?,marker=? WHERE version=? AND phase='pending' AND ? < ?",
      ).run(
        body,
        marker(scope, family, expected.version, "linked", body),
        expected.version,
        options.clock(),
        Math.min(intent.expiresAt, app.expiresAt),
      );
    }
  };
}
function mountInvocations({
  options,
  store: { row, catalog, current },
  intents,
  deployment,
  leases,
}: Kernel) {
  options.installInvocation(async (actual) => {
    const work = options.invocationWork(actual);
    if (!work) return empty;
    const scope = officeKey(options.registeredWork(work));
    if (!scope || !(await options.ownsTask(actual, work))) return empty;
    function live() {
      return (
        current() &&
        options.invocationWork(actual) === work &&
        officeKey(options.registeredWork(work!)) === scope
      );
    }
    if (!live()) return empty;
    const actions = [];
    for (const family of catalog.values()) {
      const record = row(scope, family.family, "linked");
      if (!record) continue;
      const connection: unknown = JSON.parse(record.body);
      if (!Value.Check(connectionSchema, connection)) continue;
      const [connectionId, connectionName] = connection;
      if ((await intents.connection(connectionId, family.service)) !== connectionName || !live())
        continue;
      const grant = {
        version: record.version,
        connectionIds: [connectionId],
        actions: family.actions.map((a) => ({ ...a, connectionId, connectionName })),
      };
      const lease = createOpenConnectorSelection({
        deployment,
        work,
        currentGrant: () =>
          live() && row(scope, family.family, "linked")?.version === grant.version
            ? grant
            : undefined,
        claimEffect: (effect, action, version) =>
          options.claimEffect(effect, work, action, version),
      });
      const id = JSON.stringify([scope, family.family]);
      let set = leases.get(id);
      if (!set) {
        set = new Set();
        leases.set(id, set);
      }
      set.add(lease);
      options.onWorkClose(work, async () => {
        await lease.revoke();
        set.delete(lease);
        if (!set.size && leases.get(id) === set) leases.delete(id);
      });
      try {
        const selected = await lease.port.select(work);
        for (const action of selected.boundActions)
          actions.push(
            Object.freeze({
              label: action.label,
              invoke: async (effect: object) =>
                live() && (await options.ownsTask(actual, work))
                  ? action.invoke(effect)
                  : { outcome: "denied" as const, text: "Work no longer authorized" },
            }),
          );
      } catch {
        await lease.revoke();
        set.delete(lease);
      }
    }
    return Object.freeze({
      labels: Object.freeze(actions.map((a) => a.label)),
      boundActions: Object.freeze(actions),
    });
  });
}
export async function mountPersonalVault(options: Options) {
  const deployment = await prepareOpenConnector(options);
  const store = grantStore(options);
  const intents = openConnectionIntents(options);
  const leases: Kernel["leases"] = new Map();
  const kernel = { options, store, intents, deployment, leases };
  mountReceipts(kernel);
  mountInvocations(kernel);
  return Object.freeze({
    poll: pollEnrollments(kernel),
    async close() {
      store.close();
      await Promise.all(
        [...leases.values()].flatMap((set) => [...set].map((lease) => lease.revoke())),
      );
      leases.clear();
      intents.close();
    },
  });
}

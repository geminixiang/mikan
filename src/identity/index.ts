import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import type {
  Person,
  VerifiedInteraction,
  Cause,
  StoredCause,
  EdgeFacts,
  HostFacts,
  IdentityDeps,
  Identity,
} from "./types.js";

type Platform = EdgeFacts["office"]["platform"];
type Origin = Pick<EdgeFacts, "office" | "installation" | "occurrence">;
interface CauseState extends Origin {
  owner?: Person;
  interaction?: VerifiedInteraction;
}

const STORED_VERSION = 2;

const nonempty = Type.String({ minLength: 1 });
const StoredShapeSchema = Type.Object({
  version: Type.Literal(STORED_VERSION),
  personal: Type.Boolean(),
  platform: nonempty,
  conversationId: nonempty,
  installation: nonempty,
  user: Type.Union([nonempty, Type.Null()]),
  occurrence: nonempty,
});

type StoredShape = Static<typeof StoredShapeSchema>;

function decodeStored(stored: StoredCause): StoredShape | undefined {
  let value: unknown;
  try {
    value = JSON.parse(stored);
  } catch {
    return undefined;
  }
  return Value.Check(StoredShapeSchema, value) ? value : undefined;
}

function isOwnDM(found: EdgeFacts): boolean {
  return (
    found.kind === "direct" &&
    (found.origin === "own_message" ||
      (found.origin === "human_file" && found.office.platform === "slack")) &&
    found.peer !== null &&
    found.peer === found.user
  );
}

function encodeStored(bound: CauseState): string {
  return JSON.stringify({
    version: STORED_VERSION,
    personal: bound.owner !== undefined,
    ...bound.office,
    installation: bound.installation,
    user: bound.owner?.user ?? null,
    occurrence: bound.occurrence,
  } satisfies StoredShape);
}

function matchesHost(stored: StoredShape, host: HostFacts): boolean {
  return (
    stored.platform === host.office.platform &&
    stored.conversationId === host.office.conversationId &&
    stored.installation === host.installation &&
    stored.occurrence === host.occurrence &&
    stored.user === host.owner &&
    host.peer === host.owner
  );
}

export function createIdentity(deps: IdentityDeps): Identity {
  const persons = new WeakSet<Person>();
  const causes = new WeakMap<Cause, CauseState>();

  const facts = (interaction: VerifiedInteraction): EdgeFacts => {
    const found = deps.evidence(interaction);
    if (!found) throw new Error("identity: not a verified interaction");
    return found;
  };
  const person = (platform: Platform, installation: string, user: string): Person => {
    const value = Object.freeze({ platform, installation, user }) as Person;
    persons.add(value);
    return value;
  };
  const state = (cause: Cause): CauseState => {
    const found = causes.get(cause);
    if (!found) throw new Error("identity: unknown cause");
    return found;
  };
  const edgePerson = (found: EdgeFacts) =>
    person(found.office.platform, found.installation, found.user);
  function issue(source: Origin, owner?: () => Person, interaction?: VerifiedInteraction): Cause {
    const { platform, conversationId } = source.office;
    const office = Object.freeze({ platform, conversationId });
    const { installation, occurrence } = source;
    const cause = Object.freeze({}) as Cause;
    causes.set(
      cause,
      Object.freeze({ office, installation, occurrence, owner: owner?.(), interaction }),
    );
    return cause;
  }

  return Object.freeze({
    personOf: (interaction) => edgePerson(facts(interaction)),
    attestDM(interaction) {
      const found = facts(interaction);
      return issue(found, isOwnDM(found) ? () => edgePerson(found) : undefined, interaction);
    },
    samePerson(a, b) {
      if (!persons.has(a) || !persons.has(b)) throw new Error("identity: unknown person");
      return a.platform === b.platform && a.installation === b.installation && a.user === b.user;
    },
    isPersonal: (cause) => state(cause).owner !== undefined,
    causeOwner: (cause) => state(cause).owner,
    causeOffice: (cause) => state(cause).office,
    persistenceFor(cause) {
      const bound = state(cause);
      return Object.freeze({ encodeCause: () => encodeStored(bound) });
    },
    recoveryFor(record) {
      const initial = deps.hostRecords(record);
      if (!initial) throw new Error("identity: not a bound host record");
      const { office, installation, occurrence } = initial;
      return Object.freeze({
        restoreCause() {
          const host = deps.hostRecords(record);
          if (!host) return issue({ office, installation, occurrence });
          const stored = decodeStored(host.stored);
          if (!stored?.personal || stored.user === null) return issue(host);
          if (!matchesHost(stored, host))
            throw new Error("identity: host record does not match its stored cause");
          return issue(host, () => person(host.office.platform, host.installation, host.owner));
        },
      });
    },
    bindAdmission(actual) {
      const found = facts(actual);
      return Object.freeze({
        admits(cause: Cause) {
          const bound = causes.get(cause);
          return (
            bound !== undefined &&
            bound.interaction === actual &&
            bound.occurrence === found.occurrence &&
            bound.installation === found.installation &&
            bound.office.platform === found.office.platform &&
            bound.office.conversationId === found.office.conversationId
          );
        },
      });
    },
  } satisfies Identity);
}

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

type OfficeAddress = EdgeFacts["office"];
type PlatformName = OfficeAddress["platform"];

interface CauseState {
  personal: boolean;
  office: Readonly<OfficeAddress>;
  installation: string;
  occurrence: string;
  owner?: Person;
  interaction?: VerifiedInteraction;
}

const STORED_VERSION = 2;

function sameAddress(left: Readonly<OfficeAddress>, right: Readonly<OfficeAddress>): boolean {
  return left.platform === right.platform && left.conversationId === right.conversationId;
}

function freezeAddress(address: Readonly<OfficeAddress>): Readonly<OfficeAddress> {
  return Object.freeze({ platform: address.platform, conversationId: address.conversationId });
}

const StoredShapeSchema = Type.Object({
  version: Type.Literal(STORED_VERSION),
  personal: Type.Boolean(),
  platform: Type.String({ minLength: 1 }),
  conversationId: Type.String({ minLength: 1 }),
  installation: Type.String({ minLength: 1 }),
  user: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
  occurrence: Type.String({ minLength: 1 }),
});

type StoredShape = Static<typeof StoredShapeSchema>;

function decodeStored(stored: StoredCause): StoredShape | undefined {
  let value: unknown;
  try {
    value = JSON.parse(stored);
  } catch {
    return undefined;
  }
  if (!Value.Check(StoredShapeSchema, value)) return undefined;
  return {
    version: STORED_VERSION,
    personal: value.personal,
    platform: value.platform,
    conversationId: value.conversationId,
    installation: value.installation,
    user: value.user,
    occurrence: value.occurrence,
  };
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
    personal: bound.personal,
    platform: bound.office.platform,
    conversationId: bound.office.conversationId,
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
  const person = (platform: PlatformName, installation: string, user: string): Person => {
    const value = Object.freeze({ platform, installation, user }) as Person;
    persons.add(value);
    return value;
  };
  const known = (value: Person): Person => {
    if (!persons.has(value)) throw new Error("identity: unknown person");
    return value;
  };
  const state = (cause: Cause): CauseState => {
    const found = causes.get(cause);
    if (!found) throw new Error("identity: unknown cause");
    return found;
  };
  const issue = (next: CauseState): Cause => {
    const cause = Object.freeze({}) as Cause;
    causes.set(cause, Object.freeze(next));
    return cause;
  };
  const nonpersonal = (office: Readonly<OfficeAddress>, installation: string, occurrence: string) =>
    issue({ personal: false, office: freezeAddress(office), installation, occurrence });

  return Object.freeze({
    personOf(interaction) {
      const found = facts(interaction);
      return person(found.office.platform, found.installation, found.user);
    },
    attestDM(interaction) {
      const found = facts(interaction);
      const personal = isOwnDM(found);
      return issue({
        personal,
        office: freezeAddress(found.office),
        installation: found.installation,
        occurrence: found.occurrence,
        owner: personal ? person(found.office.platform, found.installation, found.user) : undefined,
        interaction,
      });
    },
    samePerson(a, b) {
      known(a);
      known(b);
      return a.platform === b.platform && a.installation === b.installation && a.user === b.user;
    },
    isPersonal: (cause) => state(cause).personal,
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
          if (!host) return nonpersonal(office, installation, occurrence);
          const stored = decodeStored(host.stored);
          if (!stored || !stored.personal || stored.user === null) {
            return nonpersonal(host.office, host.installation, host.occurrence);
          }
          if (!matchesHost(stored, host))
            throw new Error("identity: host record does not match its stored cause");
          return issue({
            personal: true,
            office: freezeAddress(host.office),
            installation: host.installation,
            occurrence: host.occurrence,
            owner: person(host.office.platform, host.installation, host.owner),
          });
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
            sameAddress(bound.office, found.office)
          );
        },
      });
    },
  } satisfies Identity);
}
